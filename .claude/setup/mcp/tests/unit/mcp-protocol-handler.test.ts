import { beforeAll, describe, expect, it } from "vitest";
import { createMcpProtocolHandler } from "@/lib/mcp/endpoint";
import { MCP_SCOPE } from "@/lib/mcp/resource";
import type { McpCaller } from "@/lib/mcp/server";
import { MCP_PROTOCOL_VERSION, readToolResult, toolCallRequest } from "../helpers/mcp-request";

/**
 * The protocol handler the endpoint wraps, exercised directly.
 *
 * Unit tier on purpose: neither property below needs a database. The
 * authorization guard in front of the handler is covered against a real
 * database in tests/integration/mcp.test.ts and end to end in
 * tests/e2e/mcp-oauth.spec.ts.
 */

const RESOURCE = "http://localhost:3000/api/mcp";

beforeAll(() => {
  // A tool call writes an audit line, and the logger resolves its level through
  // the app's environment schema, which requires these two. Nothing connects.
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused";
  process.env.BETTER_AUTH_SECRET ??= "unit-test-secret-that-is-long-enough-to-pass";
});

describe("the endpoint's own protocol handler", () => {
  /**
   * The cross-client leak the SDK fixed in 2.3.0: shared transport or server
   * instances delivered one HTTP client's messages to another. The endpoint
   * builds ONE handler for its whole life, so the property that matters is
   * that concurrent requests through that one handler never see each other's
   * caller. Many callers at once, through the real handler the route uses.
   */
  it("keeps concurrent callers apart: each sees only its own identity", async () => {
    const handler = createMcpProtocolHandler();
    const callers: McpCaller[] = Array.from({ length: 12 }, (_, i) => ({
      userId: `user-${i}`,
      clientId: `client-${i}`,
      scopes: [MCP_SCOPE],
    }));

    const responses = await Promise.all(
      callers.map((caller) =>
        handler.fetch(toolCallRequest(RESOURCE, "whoami"), {
          authInfo: { token: "", clientId: caller.clientId ?? "", scopes: caller.scopes, extra: { caller } },
        }),
      ),
    );

    const seen = await Promise.all(responses.map((response) => readToolResult(response)));
    seen.forEach((result, i) => {
      expect(responses[i]?.status).toBe(200);
      expect(result.structuredContent).toMatchObject({
        userId: callers[i]?.userId,
        clientId: callers[i]?.clientId,
      });
    });
  });

  it("refuses a 2025-era initialize handshake and names the revision it serves", async () => {
    const response = await createMcpProtocolHandler().fetch(
      new Request(RESOURCE, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "legacy-client", version: "1.0.0" },
          },
        }),
      }),
      { authInfo: { token: "", clientId: "c", scopes: [MCP_SCOPE] } },
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { data?: { supported?: string[] } } };
    expect(body.error?.data?.supported).toEqual([MCP_PROTOCOL_VERSION]);
  });
});
