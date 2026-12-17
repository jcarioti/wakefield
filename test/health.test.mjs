import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runHealthCheck } from "../src/health.mjs";
import { inspectImessageDispatch } from "../src/managed-connectors.mjs";

async function makeHome() {
  return fs.mkdtemp(path.join(os.tmpdir(), "wakefield-health-"));
}

async function writeService(home, now) {
  await fs.writeFile(path.join(home, "service.json"), JSON.stringify({
    enabled: true,
    intervalMinutes: 15,
    lastRunAt: now.toISOString(),
    health: { enabled: true }
  }));
}

test("health alerts once per local day and suppresses repeats", async () => {
  const home = await makeHome();
  const first = new Date("2026-07-09T16:00:00-07:00");
  await writeService(home, first);
  const alerts = [];
  const notify = async ({ payload }) => {
    alerts.push(payload);
    return { status: "sent" };
  };

  const firstResult = await runHealthCheck({ home, now: first, notify });
  const secondResult = await runHealthCheck({
    home,
    now: new Date(first.getTime() + 15 * 60 * 1000),
    notify
  });
  const nextDayResult = await runHealthCheck({
    home,
    now: new Date("2026-07-10T08:00:00-07:00"),
    notify
  });

  assert.equal(firstResult.status, "degraded");
  assert.equal(secondResult.notification.status, "suppressed-daily-limit");
  assert.equal(nextDayResult.notification.status, "sent");
  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].dailyAlertLimit, 1);
});

test("health records a failed scheduled Codex dispatch", async () => {
  const home = await makeHome();
  const now = new Date("2026-07-09T16:00:00-07:00");
  await writeService(home, now);
  const result = await runHealthCheck({
    home,
    now,
    serviceRun: true,
    dutyResults: {
      results: [{
        status: "failed",
        duty: { id: "morning-ops" },
        error: { message: "Codex follower did not register" }
      }]
    },
    notify: async () => ({ status: "sent" })
  });

  assert.equal(result.status, "degraded");
  assert.equal(result.findings[0].code, "codex-dispatch-failed");
  assert.equal(result.state.incident.code, "codex-dispatch-failed");
});

test("standalone health checks retain dispatch failure until the same wake has a newer receipt", async () => {
  const home = await makeHome();
  const now = new Date("2026-09-04T19:00:00Z");
  await writeService(home, now);
  const notify = async () => ({ status: "sent" });
  const failed = await runHealthCheck({ home, now, notify, dutyResults: { results: [
    { status: "failed", duty: { id: "midday-ops" }, error: { message: "no-client-found" } }
  ] } });
  assert.equal(failed.state.failedDispatches.length, 1);
  await fs.writeFile(path.join(home, "duties.json"), JSON.stringify({ wakeups: [
    { id: "midday-ops", lastRunAt: "2026-09-03T19:00:00Z" },
    { id: "other", lastRunAt: "2026-09-04T19:01:00Z" }
  ] }));
  const standalone = await runHealthCheck({ home, now, notify });
  assert.equal(standalone.findings[0].code, "codex-dispatch-failed");
  assert.equal(standalone.state.failedDispatches.length, 1);
  await fs.writeFile(path.join(home, "duties.json"), JSON.stringify({ wakeups: [
    { id: "midday-ops", lastRunAt: "2026-09-04T19:02:00Z" }
  ] }));
  const recovered = await runHealthCheck({ home, now, notify });
  assert.equal(recovered.state.failedDispatches.length, 0);
  assert.equal(recovered.findings.some((f) => f.code === "codex-dispatch-failed"), false);
});

test("health alerts when an external message stays queued after Codex dispatch fails", async () => {
  const home = await makeHome();
  const now = new Date("2026-07-09T16:00:00-07:00");
  await writeService(home, now);
  const alerts = [];
  const result = await runHealthCheck({
    home,
    now,
    serviceRun: true,
    externalDispatch: {
      failed: 1,
      pending: 1,
      results: [{
        ok: false,
        message: { connector: "imessage" },
        error: { message: "No responsive Codex IPC socket found." }
      }]
    },
    notify: async ({ payload }) => {
      alerts.push(payload);
      return { status: "sent" };
    }
  });

  assert.equal(result.status, "degraded");
  assert.equal(result.findings[0].code, "external-dispatch-failed");
  assert.equal(result.state.incident.code, "external-dispatch-failed");
  assert.equal(alerts[0].pendingExternalMessages, 1);
});

test("iMessage readiness checks the configured route and its persisted delivery failures", async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const configPath = path.join(home, "imessage.json");
  const queuePath = path.join(home, "delivery.json");
  await fs.writeFile(configPath, JSON.stringify({
    imessage: { spectrum: { deliveryQueuePath: queuePath } },
    targets: [{ id: "agent", cwd: home, threadId: "existing-chat", routeMode: "app-server" }]
  }));
  const probe = async ({ target }) => {
    assert.equal(target.routeMode, "app-server");
    assert.equal(target.threadId, "existing-chat");
    return { ok: true, detail: "App-server returned the configured chat" };
  };
  const writeRecord = (fields) => fs.writeFile(queuePath, JSON.stringify({
    records: [{ id: "pending-message", ...fields }]
  }));
  const outage = await inspectImessageDispatch(configPath, {
    probe: async () => ({ ok: false, detail: "Connection refused" })
  });
  assert.deepEqual(outage, { ok: false, detail: "Connection refused (0 queued)", pending: 0 });

  await writeRecord({ lastError: { code: "connect-failed", message: "Prior dispatch failed" } });
  assert.deepEqual(await inspectImessageDispatch(configPath, { probe }), {
    ok: false, detail: "Prior dispatch failed (1 queued)", pending: 1
  });

  await writeRecord({ lastError: { code: "active-turn-pending", message: "Wait for the active turn" } });
  const busy = await inspectImessageDispatch(configPath, { probe });
  assert.equal(busy.ok, true);
  assert.equal(busy.pending, 1);

  await writeRecord({ deliveredAt: new Date().toISOString() });
  assert.equal((await inspectImessageDispatch(configPath, { probe })).pending, 0);
});

for (const scenario of [
  { name: "healthy relay needs no recovery", results: [true] },
  { name: "update mismatch clears after recovery", results: [false, true, true] },
  { name: "late recovery succeeds after timeout", results: [false, false, true] },
  { name: "failed fresh verification alerts even after successful restart", results: [false, true, false] },
  { name: "persistent outage alerts after retry", results: [false, false, false] }
]) {
  test(scenario.name, async (t) => {
    const home = await makeHome();
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const now = new Date();
    await writeService(home, now);
    const target = { threadId: "existing-chat", cwd: home, routeMode: "app-server" };
    await fs.mkdir(path.join(home, "agents", "agent"), { recursive: true });
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ currentAgentId: "agent" }));
    await fs.writeFile(path.join(home, "agents", "agent", "profile.json"), JSON.stringify(target));
    const attempts = [];
    const alerts = [];
    const result = await runHealthCheck({
      home, now,
      checkRelay: ({ probe }) => probe({ target }),
      probe: async (options) => {
        assert.equal(options.target, target);
        attempts.push(Boolean(options.recover));
        return { ok: scenario.results[attempts.length - 1], detail: "check " + attempts.length };
      },
      notify: async ({ payload }) => {
        alerts.push(payload);
        return { status: "sent" };
      }
    });
    assert.deepEqual(attempts, scenario.results.length === 1 ? [false] : [false, true, false]);
    assert.equal(result.ok, scenario.results.at(-1));
    assert.deepEqual(alerts.map(a => a.detail), result.ok ? [] : ["check 3"]);
    assert.equal(Boolean(result.state.lastAlertAt), !result.ok);
  });
}
