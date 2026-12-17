import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const TAIL_BYTES = 4 * 1024 * 1024;

// Read a bounded suffix first. Only use it when it includes the history the
// caller needs; otherwise stream the snapshot without allocating one huge string.
async function withRolloutEntries(rolloutPath, tailIsEnough, consume) {
  const file = await fs.open(rolloutPath, "r");
  try {
    const { size } = await file.stat();
    if (!size) return await consume([]);
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const suffix = buffer.subarray(0, bytesRead);
    // Discard the partial first record before decoding (including split UTF-8).
    const boundary = start ? suffix.indexOf(10) : -1;
    const text = start ? (boundary < 0 ? "" : suffix.subarray(boundary + 1).toString("utf8")) : suffix.toString("utf8");
    const entries = text.split("\n").flatMap(parseEntry);
    if (!start || tailIsEnough(entries)) return await consume(entries);
    const stream = file.createReadStream({ start: 0, end: size - 1, autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    async function* entriesFromLines() {
      for await (const line of lines) yield* parseEntry(line);
    }
    try {
      return await consume(entriesFromLines());
    } finally {
      lines.close();
      stream.destroy();
    }
  } finally {
    await file.close();
  }
}

function parseEntry(line) {
  try { return [JSON.parse(line)]; } catch { return []; }
}

export async function findThreadRolloutPath(threadId, {
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
} = {}) {
  const sessionsDir = path.join(codexHome, "sessions");
  const matches = [];
  await walkRecentSessionFiles(sessionsDir, matches, threadId);
  matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return matches[0]?.path || null;
}

export async function findTurnForPrompt({
  rolloutPath,
  prompt,
  afterTimestamp = null
} = {}) {
  if (!rolloutPath || !prompt) return null;
  const after = afterTimestamp ? Date.parse(afterTimestamp) : null;
  try {
    return await withRolloutEntries(rolloutPath,
      (entries) => Number.isFinite(after) && entries.some((entry) => Date.parse(entry.timestamp) < after),
      async (entries) => {
        return await findPromptInEntries(entries, prompt, after);
      });
  } catch {
    return null;
  }
}

async function findPromptInEntries(entries, prompt, after) {
  let acceptedAt = null;
  let turnId = null;
  for await (const entry of entries) {
    const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(after) && Number.isFinite(timestamp) && timestamp < after) continue;
    if (!containsPrompt(entry, prompt)) continue;
    acceptedAt = entry.timestamp || acceptedAt;
    turnId = findTurnId(entry) || turnId;
    if (turnId) break;
  }
  return acceptedAt || turnId
    ? { acceptedAt, turnId }
    : null;
}

export async function waitForTurnForPrompt({
  rolloutPath = null,
  threadId = null,
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  prompt,
  afterTimestamp = null,
  timeoutMs = 30000,
  pollMs = 500
} = {}) {
  const startedAt = Date.now();
  do {
    const resolvedRolloutPath = rolloutPath || (threadId
      ? await findThreadRolloutPath(threadId, { codexHome })
      : null);
    const match = await findTurnForPrompt({
      rolloutPath: resolvedRolloutPath,
      prompt,
      afterTimestamp
    });
    if (match) return { ...match, rolloutPath: resolvedRolloutPath };
    if (Date.now() - startedAt >= timeoutMs) break;
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - (Date.now() - startedAt))));
  } while (Date.now() - startedAt < timeoutMs);
  return null;
}

export async function waitForTurnCompletion({
  rolloutPath,
  turnId,
  timeoutMs = 300000,
  pollMs = 1500,
  stopOnToolCallEnd = []
}) {
  if (!rolloutPath || !turnId) {
    return { completed: false, reason: "missing-rollout-or-turn" };
  }

  const startedAt = Date.now();
  const toolCallMatchers = normalizeToolCallMatchers(stopOnToolCallEnd);
  while (Date.now() - startedAt < timeoutMs) {
    const status = await readTurnStatus({ rolloutPath, turnId, stopOnToolCallEnd: toolCallMatchers });
    if (status.completed || status.aborted) {
      return status;
    }
    if (status.outboundToolCallEnded) {
      return status;
    }
    await sleep(pollMs);
  }
  return { completed: false, reason: "timeout" };
}

export async function readTurnStatus({ rolloutPath, turnId, stopOnToolCallEnd = [] }) {
  try {
    return await withRolloutEntries(rolloutPath,
      (entries) => entries.some((entry) => entry.type === "event_msg" && entry.payload?.type === "task_started" && entry.payload.turn_id === turnId),
      (entries) => turnStatusFromEntries(entries, turnId, stopOnToolCallEnd));
  } catch (error) {
    return { completed: false, reason: error?.code || "read-failed" };
  }
}

async function turnStatusFromEntries(entries, turnId, stopOnToolCallEnd) {
  let lastAgentMessage = null;
  let contextCompacted = false;
  let inTargetTurn = false;
  const toolCallMatchers = normalizeToolCallMatchers(stopOnToolCallEnd);
  for await (const entry of entries) {
    const payload = entry.payload || {};
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      lastAgentMessage = payload.message;
    }
    if (entry.type === "event_msg" && payload.type === "task_started" && payload.turn_id === turnId) {
      inTargetTurn = true;
      contextCompacted = false;
    }
    if (inTargetTurn && entry.type === "event_msg" && payload.type === "mcp_tool_call_end") {
      const match = matchingToolCall(payload.invocation, toolCallMatchers);
      if (match) {
        return {
          completed: false,
          reason: "outbound_tool_call_end",
          turnId,
          outboundToolCallEnded: true,
          toolCall: match,
          contextCompacted
        };
      }
    }
    if (inTargetTurn && (entry.type === "compacted" || payload.type === "context_compacted")) {
      contextCompacted = true;
    }
    if (entry.type === "event_msg" && payload.type === "task_complete" && payload.turn_id === turnId) {
      return {
        completed: true,
        reason: "task_complete",
        turnId,
        lastAgentMessage: payload.last_agent_message || lastAgentMessage,
        durationMs: payload.duration_ms ?? null,
        contextCompacted
      };
    }
    if (entry.type === "event_msg" && payload.type === "turn_aborted" && payload.turn_id === turnId) {
      return {
        completed: false,
        reason: "turn_aborted",
        turnId,
        aborted: true,
        abortReason: payload.reason || null,
        durationMs: payload.duration_ms ?? null,
        contextCompacted
      };
    }
  }

  return { completed: false, reason: "not-complete", turnId, contextCompacted };
}

export async function readLatestThreadStatus({ rolloutPath, includeCompactionHistory = true }) {
  try {
    return await withRolloutEntries(rolloutPath, (entries) => {
      if (!includeCompactionHistory) return entries.some(entry =>
        entry.type === "event_msg" && entry.payload?.type === "task_started");
      // Preserve the historical lastContextCompactedAt field too. A start,
      // compaction, then another start makes earlier history irrelevant.
      let started = false;
      let compacted = false;
      return entries.some((entry) => {
        if (entry.type === "event_msg" && entry.payload?.type === "task_started") {
          if (compacted) return true;
          started = true;
        }
        if (started && (entry.type === "compacted" || entry.payload?.type === "context_compacted")) compacted = true;
        return false;
      });
    }, (entries) => latestStatusFromEntries(entries, rolloutPath));
  } catch (error) {
    return { active: false, reason: error?.code || "read-failed", rolloutPath };
  }
}

async function latestStatusFromEntries(entries, rolloutPath) {
  let status = {
    active: false,
    reason: "no-turn",
    rolloutPath,
    turnId: null,
    contextCompacted: false,
    lastContextCompactedAt: null,
    startedAt: null,
    turnContextSeen: false,
    lastEventAt: null
  };

  for await (const entry of entries) {
    const payload = entry.payload || {};
    if (entry.type === "event_msg" && payload.type === "task_started" && payload.turn_id) {
      status = {
        active: true,
        reason: "task_started",
        rolloutPath,
        turnId: payload.turn_id,
        contextCompacted: false,
        lastContextCompactedAt: status.lastContextCompactedAt,
        startedAt: payload.started_at ? new Date(payload.started_at * 1000).toISOString() : entry.timestamp || null,
        turnContextSeen: false,
        lastEventAt: entry.timestamp || null
      };
      continue;
    }

    if (status.active && entry.type === "turn_context" && payload.turn_id === status.turnId) {
      status = {
        ...status,
        turnContextSeen: true,
        lastEventAt: entry.timestamp || status.lastEventAt
      };
      continue;
    }

    if (status.active && (entry.type === "compacted" || payload.type === "context_compacted")) {
      status = {
        ...status,
        reason: "context_compacted",
        contextCompacted: true,
        lastContextCompactedAt: entry.timestamp || status.lastContextCompactedAt,
        lastEventAt: entry.timestamp || status.lastEventAt
      };
      continue;
    }

    if (
      status.active &&
      entry.type === "event_msg" &&
      (payload.type === "task_complete" || payload.type === "turn_aborted") &&
      payload.turn_id === status.turnId
    ) {
      status = {
        active: false,
        reason: payload.type,
        rolloutPath,
        turnId: status.turnId,
        contextCompacted: false,
        lastContextCompactedAt: status.lastContextCompactedAt,
        startedAt: status.startedAt,
        turnContextSeen: status.turnContextSeen,
        lastEventAt: entry.timestamp || status.lastEventAt
      };
      continue;
    }

    if (status.active && entry.type === "event_msg" && payload.type === "thread_rolled_back") {
      status = {
        active: false,
        reason: "thread_rolled_back",
        rolloutPath,
        turnId: status.turnId,
        contextCompacted: false,
        lastContextCompactedAt: status.lastContextCompactedAt,
        startedAt: status.startedAt,
        turnContextSeen: status.turnContextSeen,
        lastEventAt: entry.timestamp || status.lastEventAt
      };
    }
  }

  return status;
}

async function walkRecentSessionFiles(directory, matches, threadId, depth = 0) {
  if (depth > 5) {
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkRecentSessionFiles(entryPath, matches, threadId, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(threadId)) {
      const stat = await fs.stat(entryPath).catch(() => null);
      matches.push({ path: entryPath, mtimeMs: stat?.mtimeMs ?? 0 });
    }
  }
}

function findTurnId(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = findTurnId(item);
      if (match) return match;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  for (const key of ["turn_id", "turnId"]) {
    if (typeof value[key] === "string") return value[key];
  }
  for (const child of Object.values(value)) {
    const match = findTurnId(child);
    if (match) return match;
  }
  return null;
}

function containsPrompt(value, prompt) {
  if (typeof value === "string") return value.includes(prompt);
  if (Array.isArray(value)) return value.some((item) => containsPrompt(item, prompt));
  if (!value || typeof value !== "object") return false;
  return Object.values(value).some((child) => containsPrompt(child, prompt));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeToolCallMatchers(matchers) {
  return (matchers || [])
    .map((matcher) => ({
      server: matcher.server || null,
      tools: new Set(matcher.tools || (matcher.tool ? [matcher.tool] : []))
    }))
    .filter((matcher) => matcher.server || matcher.tools.size > 0);
}

function matchingToolCall(invocation, matchers) {
  if (!invocation || matchers.length === 0) {
    return null;
  }
  const server = invocation.server || null;
  const tool = invocation.tool || null;
  for (const matcher of matchers) {
    if (matcher.server && matcher.server !== server) {
      continue;
    }
    if (matcher.tools.size > 0 && !matcher.tools.has(tool)) {
      continue;
    }
    return { server, tool };
  }
  return null;
}
