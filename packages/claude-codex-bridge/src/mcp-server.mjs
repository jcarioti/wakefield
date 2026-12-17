#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexFollower } from "./codex-follower.mjs";
import { listThreads, readThread } from "./threads.mjs";
import { ensureAttached } from "./attachment.mjs";

const server = new McpServer({ name: "claude-codex-bridge", version: "0.2.1" });
const threadId = z.string().uuid();
const limit = z.number().int().min(1).max(100).default(20);

function tool(name, description, inputSchema, operation, readOnly = false) {
  server.registerTool(name, {
    description, inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: !readOnly }
  }, async (params) => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await operation(params)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: JSON.stringify({
        error: error.message, code: error.code || "bridge-error", method: error.method || null
      }) }] };
    }
  });
}

async function withApp(operation) {
  const app = new CodexFollower();
  try { return await operation(app); } finally { app.disconnect(); }
}

tool("codex_list_threads", "List locally saved Codex Desktop tasks, newest transcript first. Excludes CLI-created sessions. Saved state, not a live attachment check.", { limit }, listThreads, true);
tool("codex_read_thread", "Read recent user/assistant text and recorded turn status from a Codex Desktop task's saved transcript. May lag the app; excludes tool outputs and hidden reasoning.", {
  threadId, limit, maxChars: z.number().int().min(100).max(50000).default(12000)
}, readThread, true);
tool("codex_bridge_status", "Check the running app IPC connection; optionally check whether an existing task has a live owner. This does not start or steer work.", {
  threadId: threadId.optional()
}, ({ threadId }) => withApp(async (app) => {
  await app.connect();
  if (!threadId) return { connected: true, scope: "app-ipc-only", startProtocolVersion: 2 };
  const owner = await app.owner(threadId);
  return { connected: true, threadId, attached: true, owner };
}), true);
tool("codex_start_turn", "Start a turn in an existing idle Codex Desktop task. Automatically reopens the task if its app attachment was lost. Never starts a CLI or daemon. On timeout, read the task before retrying to avoid duplicate work.", {
  threadId, text: z.string().trim().min(1)
}, ({ threadId, text }) => withApp(async (app) => {
  const thread = await readThread({ threadId, limit: 1, maxChars: 100 });
  if (thread.status === "active") throw new Error("Task has an active turn; use codex_steer_active_turn.");
  await ensureAttached(app, threadId);
  return app.startTurn({ threadId, cwd: thread.cwd, text });
}));
tool("codex_steer_active_turn", "Send guidance to the active turn of a Codex Desktop task, reopening it if its attachment was lost. Errors if no turn is active; never falls back to starting a turn.", {
  threadId, text: z.string().trim().min(1)
}, ({ threadId, text }) => withApp(async (app) => {
  const thread = await readThread({ threadId, limit: 1, maxChars: 100 });
  await ensureAttached(app, threadId);
  return app.steerTurn({ threadId, cwd: thread.cwd, text });
}));

await server.connect(new StdioServerTransport());
