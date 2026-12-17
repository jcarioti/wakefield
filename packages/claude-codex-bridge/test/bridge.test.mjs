import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexFollower } from "../src/codex-follower.mjs";
import { readThread, listThreads } from "../src/threads.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const cliId = "22222222-2222-4222-8222-222222222222";
const row = (type, payload) => JSON.stringify({ type, payload, timestamp: "2026-09-04T23:00:00Z" }) + "\n";

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ccb-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, "sessions"));
  await fs.mkdir(path.join(home, "ipc"));
  const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
  await fs.writeFile(file,
    row("session_meta", { id, cwd: "/tmp", originator: "codex_work_desktop" }) +
    row("event_msg", { type: "task_complete", turn_id: "old" }) +
    row("response_item", { type: "message", role: "assistant", channel: "analysis", content: [{ type: "output_text", text: "hidden" }] }) +
    row("response_item", { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: "visible answer" }] }));
  await fs.writeFile(path.join(home, "sessions", `rollout-${cliId}.jsonl`), row("session_meta", { id: cliId, cwd: "/tmp", originator: "codex_cli_rs" }));
  return { home, file };
}

test("reads only Desktop transcripts and bounded visible conversation text", async (t) => {
  const { home, file } = await fixture(t);
  assert.deepEqual((await listThreads({ home })).threads.map((x) => x.threadId), [id]);
  const read = await readThread({ home, threadId: id, maxChars: 6 });
  assert.equal(read.messages[0].text, "answer");
  assert.equal(read.messages[0].truncated, true);
  assert.equal(read.status, "idle");
  await assert.rejects(readThread({ home, threadId: cliId }), /not a Codex Desktop/);
  await assert.rejects(readThread({ home, threadId: "../escape" }), /Invalid/);
  await fs.appendFile(file, row("event_msg", { type: "task_started", turn_id: "new" }) + "{partial");
  assert.equal((await readThread({ home, threadId: id })).status, "active");
});

test("MCP exposes only app tools and uses v2 start / v1 steer without CLI startup", async (t) => {
  const { home, file } = await fixture(t);
  const requests = [];
  let missingOwner = false;
  const sockets = new Set();
  const socketPath = path.join(home, "ipc", "ipc.sock");
  const app = net.createServer((socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const size = buffer.readUInt32LE(0);
        const message = JSON.parse(buffer.subarray(4, size + 4));
        buffer = buffer.subarray(size + 4);
        requests.push(message);
        const result = message.method === "initialize" ? { clientId: "test" } : message.method === "thread-owner-discovery" ? { supportsUntrustedAppInput: true } : { result: { turn: { id: "turn-1", status: "inProgress" } } };
        const response = { type: "response", requestId: message.requestId, resultType: "success", result };
        if (missingOwner && message.method === "thread-owner-discovery") Object.assign(response, { resultType: "error", error: "no-client-found" });
        const bytes = Buffer.from(JSON.stringify(response));
        const header = Buffer.alloc(4); header.writeUInt32LE(bytes.length);
        socket.write(Buffer.concat([header, bytes]));
      }
    });
  });
  await new Promise((resolve) => app.listen(socketPath, resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => app.close(resolve)); });
  const client = new Client({ name: "bridge-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url))], env: { ...process.env, CODEX_HOME: home } });
  await client.connect(transport);
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), ["codex_list_threads", "codex_read_thread", "codex_start_turn", "codex_steer_active_turn", "codex_bridge_status"].sort());
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  assert.equal((await call("codex_read_thread", { threadId: id })).isError, undefined);
  assert.equal((await call("codex_list_threads")).isError, undefined);
  const start = await call("codex_start_turn", { threadId: id, text: "hello" });
  assert.equal(JSON.parse(start.content[0].text).turnId, "turn-1");
  const request = requests.find((x) => x.method === "thread-follower-start-turn");
  assert.equal(request.version, 2);
  assert.equal(request.params.turnStart.request.threadId, id);
  assert.equal(request.params.turnStart.request.cwd, "/tmp");
  assert.equal(request.params.turnStart.request.input[0].text, "hello");
  assert.equal(request.params.turnStart.request.approvalPolicy, undefined);
  await fs.appendFile(file, row("event_msg", { type: "task_started", turn_id: "turn-1" }));
  assert.equal((await call("codex_start_turn", { threadId: id, text: "duplicate" })).isError, true);
  assert.equal(requests.filter((x) => x.method === "thread-follower-start-turn").length, 1);
  assert.equal((await call("codex_steer_active_turn", { threadId: id, text: "guidance" })).isError, undefined);
  assert.equal(requests.find((x) => x.method === "thread-follower-steer-turn").version, 1);
  missingOwner = true;
  assert.equal((await call("codex_bridge_status", { threadId: id })).isError, true);
});

test("missing app fails without launching a process", async (t) => {
  const { home } = await fixture(t);
  const app = new CodexFollower({ socketPath: path.join(home, "missing.sock") });
  await assert.rejects(app.connect(), /Failed to connect/);
  app.disconnect();
});
