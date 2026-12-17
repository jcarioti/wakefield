import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";

const defaultHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const validId = (id) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

async function* records(file) {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try { yield JSON.parse(line); } catch { /* Ignore an incomplete append. */ }
    }
  } finally { lines.close(); stream.destroy(); }
}

async function files(root) {
  const result = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...await files(file));
    else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) result.push(file);
  }
  return result;
}

async function metadata(file) {
  for await (const record of records(file)) {
    if (record.type !== "session_meta") return null;
    const meta = record.payload;
    return /desktop/i.test(meta?.originator || "") ? meta : null;
  }
  return null;
}

export async function listThreads({ limit = 20, home = defaultHome() } = {}) {
  const candidates = await Promise.all((await files(path.join(home, "sessions"))).map(async (file) => ({ file, updatedAt: (await fs.stat(file)).mtime.toISOString() })));
  candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const names = new Map();
  try {
    for await (const row of records(path.join(home, "session_index.jsonl"))) names.set(row.id, row.thread_name);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const threads = [];
  for (const candidate of candidates) {
    const meta = await metadata(candidate.file);
    if (!meta) continue;
    threads.push({ threadId: meta.id, title: names.get(meta.id) || null, cwd: meta.cwd, updatedAt: candidate.updatedAt });
    if (threads.length >= limit) break;
  }
  return { source: "saved-app-transcripts", threads };
}

export async function readThread({ threadId, limit = 20, maxChars = 12000, home = defaultHome() }) {
  if (!validId(threadId)) throw new Error("Invalid threadId.");
  const file = (await files(path.join(home, "sessions"))).find((file) => file.endsWith(`-${threadId}.jsonl`));
  if (!file) throw new Error("Task transcript not found in local Codex sessions.");
  const meta = await metadata(file);
  if (!meta || meta.id !== threadId) throw new Error("This is not a Codex Desktop task.");
  const messages = [];
  let status = "unknown", turnId = null, updatedAt = null;
  for await (const record of records(file)) {
    updatedAt = record.timestamp || updatedAt;
    const p = record.payload;
    if (record.type === "event_msg") {
      if (p?.type === "task_started") { status = "active"; turnId = p.turn_id; }
      if (["task_complete", "task_aborted", "turn_aborted"].includes(p?.type)) status = "idle";
    }
    if (record.type !== "response_item" || p?.type !== "message" || !["user", "assistant"].includes(p.role) || p.channel === "analysis") continue;
    const text = (p.content || []).filter((part) => ["input_text", "output_text", "text"].includes(part.type)).map((part) => part.text || "").join("\n");
    if (!text) continue;
    messages.push({ role: p.role, channel: p.channel || null, timestamp: record.timestamp, text: text.slice(-maxChars), truncated: text.length > maxChars });
    if (messages.length > limit) messages.shift();
  }
  let remaining = maxChars;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!remaining) { messages.splice(0, i + 1); break; }
    if (message.text.length > remaining) { message.text = message.text.slice(-remaining); message.truncated = true; }
    remaining -= message.text.length;
  }
  return { threadId, cwd: meta.cwd, source: "saved-app-transcript", status, turnId, updatedAt, messages };
}
