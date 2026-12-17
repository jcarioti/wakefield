import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverOrphanedCodexWriter, inspectWriter } from '../src/codex-orphan-recovery.mjs';
const threadId = '019f5d2a-aebd-79a3-8dce-ff4c273b7363';
const codexHome = '/tmp/codex';
const rollout = `${codexHome}/sessions/rollout-${threadId}.jsonl`;
const identity = { pid: 123, started: 'Thu Oct 15 20:04:59 2026', replacementPid: 456, rollouts: [rollout] };
const logger = { info() {}, warn() {} };
const old = '123 1 Thu Oct 15 20:04:59 2026 /Applications/ChatGPT.app/Contents/Resources/codex app-server --remote-control --listen unix:// --managed-daemon';
const app = '400 1 Sun Nov 1 09:31:50 2026 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
const replacement = '456 400 Sun Nov 1 09:31:51 2026 /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.code_mode_host=true app-server';
async function inspect({ processes = [old, app, replacement], files = [rollout, `${codexHome}/thread-writer-locks/${threadId}.lock`], started = identity.started } = {}) {
  return inspectWriter({ threadId, codexHome, readFile: async () => JSON.stringify({ pid: 123, processStartTime: started }),
    run: async (file) => file.endsWith('/ps') ? processes.join('\n') : files.map(f => `n${f}`).join('\n') });
}
test('identifies only orphaned legacy writer with a desktop-owned replacement', async () => {
  assert.deepEqual(await inspect(), identity);
  assert.equal(await inspect({ processes: [old, replacement] }), null);
  assert.equal(await inspect({ processes: [old.replace('123 1 ', '123 400 '), app, replacement] }), null);
  assert.equal(await inspect({ started: 'Fri Oct 16 20:04:59 2026' }), null);
  assert.equal(await inspect({ files: [rollout] }), null);
  assert.equal(await inspect({ files: [rollout, `${codexHome}/thread-writer-locks/${threadId}.lock`, `${codexHome}/thread-writer-locks/another.lock`] }), null);
});
test('gracefully releases verified idle writer and waits for ownership release', async () => {
  let stopped = false;
  assert.equal(await recoverOrphanedCodexWriter({ threadId, platform: 'darwin', logger,
    inspect: async () => stopped ? null : identity, readStatus: async () => ({ active: false, reason: 'task_complete' }),
    signal: (pid, sig) => { assert.equal(pid, 123); assert.equal(sig, 'SIGTERM'); stopped = true; }, wait: async () => {} }), true);
});
for (const status of [{ active: true, reason: 'task_started' }, { active: false, reason: 'read-failed' }, { active: false, reason: 'no-turn' }]) {
  test(`leaves writer alone when state is ${status.reason}`, async () => {
    assert.equal(await recoverOrphanedCodexWriter({ threadId, platform: 'darwin', logger, inspect: async () => identity,
      readStatus: async () => status, signal: () => assert.fail('must not stop writer') }), false);
  });
}
test('checks every open rollout, not just target thread', async () => {
  assert.equal(await recoverOrphanedCodexWriter({ threadId, platform: 'darwin', logger,
    inspect: async () => ({ ...identity, rollouts: [rollout, 'busy'] }),
    readStatus: async ({ rolloutPath }) => ({ active: rolloutPath === 'busy', reason: 'task_complete' }),
    signal: () => assert.fail('must not stop writer') }), false);
});
test('does not signal a reused PID or escalate a hung process to SIGKILL', async () => {
  let reads = 0;
  assert.equal(await recoverOrphanedCodexWriter({ threadId, platform: 'darwin', logger,
    inspect: async () => ++reads === 1 ? identity : { ...identity, started: 'different' },
    readStatus: async () => ({ active: false, reason: 'task_complete' }), signal: () => assert.fail('PID changed') }), false);
  const signals = [];
  assert.equal(await recoverOrphanedCodexWriter({ threadId, platform: 'darwin', logger,
    inspect: async () => identity, readStatus: async () => ({ active: false, reason: 'task_complete' }),
    signal: (...args) => signals.push(args), wait: async () => {}, timeoutMs: 0 }), false);
  assert.deepEqual(signals, [[123, 'SIGTERM']]);
});
