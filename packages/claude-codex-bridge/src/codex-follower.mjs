import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export class CodexFollowerError extends Error {
  constructor(message, { code = "codex-follower-error", method = null, details = null } = {}) {
    super(message);
    this.name = "CodexFollowerError";
    this.code = code;
    this.method = method;
    this.details = details;
  }
}

// This is the compact app-owned follower client used by Wakefield's current
// Discord/iMessage routing path. It intentionally does not use app-server.
export class CodexFollower {
  constructor({ socketPath = null, connectTimeoutMs = 10_000, requestTimeoutMs = 30_000 } = {}) {
    this.explicitSocketPath = socketPath;
    this.connectTimeoutMs = connectTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.clientId = randomUUID();
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
  }

  async startTurn({ threadId, cwd, text }) {
    return turnResult(await this.request("thread-follower-start-turn", {
      conversationId: threadId,
      turnStart: { request: { threadId, cwd, input: createTextInput(text) } }
    }, { version: 2 }));
  }

  async owner(threadId) {
    return this.request("thread-owner-discovery", { hostId: "local", conversationId: threadId }, { version: 1, timeoutMs: 2000 });
  }

  async steerTurn({ threadId, cwd, text }) {
    return turnResult(await this.request("thread-follower-steer-turn", {
      conversationId: threadId,
      input: createTextInput(text),
      attachments: [],
      restoreMessage: createRestoreMessage({ text, cwd })
    }, { version: 1 }));
  }

  async request(method, params, { version = 0, timeoutMs = this.requestTimeoutMs } = {}) {
    await this.connect();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new CodexFollowerError(`Timed out waiting for Codex follower method ${method}.`, {
          code: "request-timeout", method
        }));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timeout, method });
      this.socket.write(encodeFrame({
        type: "request",
        requestId,
        sourceClientId: this.clientId,
        version,
        method,
        params
      }));
    });
  }

  async connect() {
    if (this.socket != null && !this.socket.destroyed) return;
    const candidates = await followerSocketCandidates(this.explicitSocketPath);
    let lastError = null;
    for (const socketPath of candidates) {
      try {
        await this.connectSocket(socketPath);
        const initialized = await this.request("initialize", { clientType: "claude-codex-bridge" });
        if (initialized?.clientId) this.clientId = initialized.clientId;
        return;
      } catch (error) {
        lastError = error;
        this.disconnect();
      }
    }
    throw lastError || new CodexFollowerError("No responsive Codex app follower socket found.", {
      code: "follower-missing"
    });
  }

  async connectSocket(socketPath) {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new CodexFollowerError(`Timed out connecting to Codex follower at ${socketPath}.`, {
          code: "connect-timeout"
        }));
      }, this.connectTimeoutMs);
      socket.once("connect", () => {
        clearTimeout(timeout);
        this.socket = socket;
        socket.on("data", (chunk) => this.handleData(chunk));
        socket.on("close", () => { if (this.socket === socket) this.disconnect(); });
        socket.on("error", () => {});
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(new CodexFollowerError(`Failed to connect to Codex follower at ${socketPath}: ${error.message}`, {
          code: "connect-failed", details: error
        }));
      });
    });
  }

  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > 16 * 1024 * 1024) { this.disconnect(); return; }
      if (this.buffer.length < length + 4) return;
      let message;
      try { message = JSON.parse(this.buffer.subarray(4, length + 4).toString("utf8")); }
      catch { this.disconnect(); return; }
      this.buffer = this.buffer.subarray(length + 4);
      if (message.type === "client-discovery-request") {
        this.socket?.write(encodeFrame({
          type: "client-discovery-response",
          requestId: message.requestId,
          response: { canHandle: false }
        }));
        continue;
      }
      const pending = this.pending.get(message.requestId);
      if (!pending) continue;
      clearTimeout(pending.timeout);
      this.pending.delete(message.requestId);
      if (message.resultType === "error" || message.error) {
        const detail = message.error || message;
        pending.reject(new CodexFollowerError(detail?.message || String(detail), {
          code: detail?.code || "request-failed", method: pending.method, details: detail
        }));
      } else {
        pending.resolve(message.result ?? message.response ?? message);
      }
    }
  }

  disconnect() {
    const socket = this.socket;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    if (socket != null && !socket.destroyed) socket.destroy();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new CodexFollowerError("Codex follower connection closed.", { code: "connection-closed" }));
    }
    this.pending.clear();
  }
}

async function followerSocketCandidates(explicitSocketPath) {
  if (explicitSocketPath) return [explicitSocketPath];
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const candidates = [path.join(codexHome, "ipc", "ipc.sock")];
  const existing = [];
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate)).isSocket()) existing.push(candidate);
    } catch {}
  }
  if (existing.length === 0) {
    throw new CodexFollowerError("No Codex app follower socket is available. Opening the target Codex thread should register it.", {
      code: "follower-missing"
    });
  }
  return existing;
}

function turnResult(value) {
  const result = value?.result?.result ?? value?.result ?? value;
  const turnId = result?.turnId || result?.turn?.id;
  if (!turnId) throw new CodexFollowerError("App returned no turn ID. Read the task before retrying; delivery is unconfirmed.", { code: "delivery-unconfirmed" });
  return { turnId, status: result.turn?.status || "accepted" };
}

function encodeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function createTextInput(text) {
  return [{ type: "text", text, text_elements: [] }];
}

function createRestoreMessage({ text, cwd }) {
  return {
    id: randomUUID(), text, cwd, createdAt: Date.now(), responsesapiClientMetadata: null,
    context: { prompt: text, addedFiles: [], fileAttachments: [], imageAttachments: [], commentAttachments: [], ideContext: null, workspaceRoots: [cwd], collaborationMode: null }
  };
}
