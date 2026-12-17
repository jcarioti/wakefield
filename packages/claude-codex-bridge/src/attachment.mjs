import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

const exec = promisify(execFile);
const missingAttachment = (error) => /no-client-found|follower-missing|connect-failed|connection-closed/.test(`${error?.code} ${error?.message}`)
  || (error?.code === "request-timeout" && error?.method === "thread-owner-discovery");

// Retry only discovery, never a possibly accepted start or steer request.
export async function ensureAttached(app, threadId, {
  timeoutMs = 15000,
  pollMs = 500,
  openTask = async (id) => {
    await exec("/usr/bin/open", [`codex://threads/${encodeURIComponent(id)}`], { timeout: 10000 });
  }
} = {}) {
  try { return await app.owner(threadId); }
  catch (error) { if (!missingAttachment(error)) throw error; }
  app.disconnect();
  await openTask(threadId);
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    try { return await app.owner(threadId); }
    catch (error) {
      if (!missingAttachment(error)) throw error;
      lastError = error;
      app.disconnect();
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, deadline - Date.now()));
  } while (Date.now() <= deadline);
  const error = new Error(`Codex did not attach task ${threadId} after reopening it. No start or steer request was sent. ${lastError?.message || ""}`);
  error.code = "attachment-timeout";
  throw error;
}
