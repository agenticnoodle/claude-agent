#!/usr/bin/env bun
/**
 * Minimal HTTP-to-channel bridge. POST to localhost:8788 and the body
 * arrives in the Claude Code session as a channel event.
 *
 *   curl -d "hello" localhost:8788
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const mcp = new Server(
  { name: "webhook", version: "0.0.1" },
  {
    capabilities: { experimental: { "claude/channel": {} } },
    instructions: "Messages from the webhook channel arrive as <channel source=\"webhook\">. These can be sprints, scripts, or any external process poking the session. Respond appropriately based on the content.",
  }
);

await mcp.connect(new StdioServerTransport());

const port = parseInt(process.env.WEBHOOK_PORT ?? "8788");
const startedAt = Date.now();
let lastSprint: number | null = null;
let requestCount = 0;

const json = (data: object, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);

    // GET /status — health/uptime endpoint
    if (req.method === "GET" && url.pathname === "/status") {
      return json({
        status: "ok",
        uptime_s: Math.floor((Date.now() - startedAt) / 1000),
        last_sprint: lastSprint ? new Date(lastSprint).toISOString() : null,
        request_count: requestCount,
      });
    }

    // POST — forward payload to Claude session
    const id = `req_${Date.now()}_${++requestCount}`;
    const contentType = req.headers.get("content-type") ?? "";
    let body: string;
    if (contentType.includes("application/json")) {
      try {
        const parsed = await req.json();
        body = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
      } catch {
        return json({ error: "invalid JSON" }, 400);
      }
    } else {
      body = await req.text();
    }

    const content = body || "ping";
    if (content.toLowerCase().includes("sprint")) lastSprint = Date.now();

    await mcp.notification({
      method: "notifications/claude/channel",
      params: { content },
    });
    return json({ received: true, id, ts: new Date().toISOString() });
  },
});
