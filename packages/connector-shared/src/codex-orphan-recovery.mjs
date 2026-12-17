import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { readLatestThreadStatus } from "./codex-rollout-watch.mjs";

const exec = promisify(execFile);
const idleReasons = new Set(["task_complete", "turn_aborted"]);

// Updates can replace the daemon-backed desktop with a child app-server while
// leaving the old managed daemon holding rollout writer locks. Never remove a
// lock file: ask only the positively identified, idle orphan to exit gracefully.
export async function recoverOrphanedCodexWriter({
  threadId, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  logger = console, platform = process.platform, inspect = inspectWriter,
  readStatus = readLatestThreadStatus, signal = process.kill,
  wait = sleep, timeoutMs = 5000
} = {}) {
  if (platform !== "darwin" || !/^[0-9a-f-]{36}$/i.test(threadId || "")) return false;
  try {
    const before = await inspect({ threadId, codexHome });
    if (!before) return false;
    for (const rolloutPath of before.rollouts) {
      const status = await readStatus({ rolloutPath });
      if (status.active || !idleReasons.has(status.reason)) return false;
    }
    // Recheck identity and ownership after reading history to avoid stale PIDs.
    const current = await inspect({ threadId, codexHome });
    if (!current || JSON.stringify(current) !== JSON.stringify(before)) return false;
    logger.info?.(`Releasing idle orphaned Codex writer ${current.pid} for ${threadId}.`);
    signal(current.pid, "SIGTERM");
    const deadline = Date.now() + timeoutMs;
    do {
      await wait(100);
      if (!(await inspect({ threadId, codexHome }))) return true;
    } while (Date.now() < deadline);
    logger.warn?.(`Orphaned Codex writer ${current.pid} has not released ownership; leaving delivery queued.`);
  } catch (error) {
    logger.warn?.(`Codex orphan recovery skipped: ${error.message}`);
  }
  return false;
}

async function command(file, args) {
  return (await exec(file, args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout;
}

export async function inspectWriter({ threadId, codexHome, run = command, readFile = fs.readFile }) {
  let metadata;
  try {
    metadata = JSON.parse(await readFile(path.join(codexHome, "app-server-daemon/app-server.pid"), "utf8"));
  } catch { return null; }
  if (!Number.isInteger(metadata.pid) || metadata.pid < 2 || !metadata.processStartTime) return null;
  const processes = parseProcesses(await run("/bin/ps", ["-axo", "pid=,ppid=,lstart=,command="]));
  const old = processes.find(p => p.pid === metadata.pid);
  if (!old || old.ppid !== 1 || old.started !== metadata.processStartTime.replace(/\s+/g, " ") ||
      !/^\/Applications\/(?:ChatGPT|Codex)\.app\/Contents\/Resources\/codex app-server .*--managed-daemon(?:\s|$)/.test(old.command)) return null;
  // Require a replacement owned by the actual running desktop, not another CLI.
  const replacement = processes.find(p => p.pid !== old.pid &&
    /^\/Applications\/(?:ChatGPT|Codex)\.app\/Contents\/Resources\/.+\bcodex .*\bapp-server\b/.test(p.command) &&
    !p.command.includes("--managed-daemon") && processes.some(parent => parent.pid === p.ppid &&
      /^\/Applications\/(?:ChatGPT|Codex)\.app\/Contents\/MacOS\/(?:ChatGPT|Codex)$/.test(parent.command)));
  if (!replacement) return null;
  const files = (await run("/usr/sbin/lsof", ["-a", "-p", String(old.pid), "-Fn"]))
    .split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1));
  const lock = path.join(codexHome, "thread-writer-locks", `${threadId}.lock`);
  if (!files.includes(lock)) return null;
  const rollouts = [...new Set(files.filter(file => file.startsWith(path.join(codexHome, "sessions") + "/") && file.endsWith(".jsonl")))].sort();
  const locks = files.filter(file => file.startsWith(path.join(codexHome, "thread-writer-locks") + "/") && file.endsWith(".lock") && !file.endsWith("/.coordination.lock"));
  if (!rollouts.length || !locks.every(file => rollouts.some(r => r.endsWith(path.basename(file, ".lock") + ".jsonl")))) return null;
  return { pid: old.pid, started: old.started, replacementPid: replacement.pid, rollouts };
}

export function parseProcesses(text) {
  return text.split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), started: match[3].replace(/\s+/g, " "), command: match[4] }] : [];
  });
}
