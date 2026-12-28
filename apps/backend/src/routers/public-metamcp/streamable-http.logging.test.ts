import type { AddressInfo } from "node:net";

import express from "express";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// INFRA-50: every request used to log the ids of all open sessions, several
// times over. The log grew by about 300 MB a day and filled the server's disk.

const { logged, passThrough } = vi.hoisted(() => ({
  logged: [] as unknown[][],
  passThrough: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("@/utils/logger", () => {
  const record = (...args: unknown[]) => void logged.push(args);
  return {
    default: { debug: record, info: record, warn: record, error: record },
  };
});
vi.mock("@/middleware/lookup-endpoint-middleware", () => ({
  lookupEndpoint: passThrough,
}));
vi.mock("@/middleware/api-key-oauth.middleware", () => ({
  authenticateApiKey: passThrough,
}));
vi.mock("@/middleware/rate-limit.middleware", () => ({
  rateLimitMiddleware: passThrough,
}));
vi.mock("../../lib/admin-mcp/build-admin-tools-options", () => ({
  buildAdminToolsOptions: async () => undefined,
}));
vi.mock("../../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    getServer: async () => ({ server: { connect: async () => undefined } }),
    cleanupSession: async () => undefined,
    getPoolStatus: () => ({ idle: 0, active: 0 }),
  },
}));
vi.mock("../../lib/session-lifetime-manager", () => ({
  SessionLifetimeManagerImpl: class {
    private sessions = new Map<string, unknown>();
    addSession = (id: string, transport: unknown) =>
      void this.sessions.set(id, transport);
    getSession = (id: string) => this.sessions.get(id);
    removeSession = (id: string) => void this.sessions.delete(id);
    getSessionIds = () => [...this.sessions.keys()];
    getSessionCount = () => this.sessions.size;
    startCleanupTimer = async () => undefined;
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: class {
    constructor(private options: { sessionIdGenerator: () => string }) {}
    close = async () => undefined;
    handleRequest = async (_req: unknown, res: express.Response) => {
      res.setHeader("mcp-session-id", this.options.sessionIdGenerator());
      res.status(200).end("{}");
    };
  },
}));

let url: string;
let close: () => void;

const send = (method: string, sessionId?: string) =>
  fetch(url, {
    method,
    headers: sessionId ? { "mcp-session-id": sessionId } : {},
  });

const openSession = async () => {
  const res = await send("POST");
  expect(res.status).toBe(200);
  return res.headers.get("mcp-session-id") as string;
};

const logText = () => JSON.stringify(logged);

describe("streamable-http request logging", () => {
  let others: string[];

  beforeAll(async () => {
    const { default: router } = await import("./streamable-http");
    const server = express().use(router).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/test/mcp`;
    close = () => server.close();
    others = [await openSession(), await openSession(), await openSession()];
  });

  afterAll(() => close());

  beforeEach(() => {
    logged.length = 0;
  });

  const expectNoOtherSessions = () => {
    for (const id of others) expect(logText()).not.toContain(id);
  };

  it("logs a new session and the number open, not the other ids", async () => {
    const id = await openSession();
    expectNoOtherSessions();
    expect(logText()).toContain(id);
    expect(logText()).toContain("Total active sessions: 4");
  });

  it.each(["GET", "POST"])(
    "logs only its own session id on %s",
    async (method) => {
      const own = await openSession();
      logged.length = 0;
      expect((await send(method, own)).status).toBe(200);
      expectNoOtherSessions();
      expect(logText()).toContain(own);
    },
  );

  it("reports an unknown session with a count, not a list", async () => {
    expect((await send("POST", "gone")).status).toBe(404);
    expectNoOtherSessions();
    expect(logText()).toMatch(
      /Transport not found for sessionId gone\. Open sessions: \d+/,
    );
  });

  it("logs only the number left open on DELETE", async () => {
    const own = await openSession();
    logged.length = 0;
    expect((await send("DELETE", own)).status).toBe(200);
    expectNoOtherSessions();
    expect(logText()).toMatch(/Open sessions after cleanup: \d+/);
  });
});
