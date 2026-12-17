import assert from "node:assert/strict";
import test from "node:test";
import { ensureAttached } from "../src/attachment.mjs";

test("registered task does not reopen", async () => {
  const app = { owner: async () => "owner" };
  assert.equal(await ensureAttached(app, "id", { openTask: () => assert.fail("unexpected reopen") }), "owner");
});

test("lost registration reopens once and reconnects until owner returns", async () => {
  let calls = 0, opens = 0, disconnects = 0;
  const app = { owner: async () => {
    if (++calls < 3) throw new Error("no-client-found");
    return "owner";
  }, disconnect: () => disconnects++ };
  assert.equal(await ensureAttached(app, "id", { pollMs: 1, openTask: async (id) => { assert.equal(id, "id"); opens++; } }), "owner");
  assert.equal(opens, 1);
  assert.equal(disconnects, 2);
});

test("missing socket after restart follows the same recovery path", async () => {
  let ready = false;
  const app = { owner: async () => {
    if (!ready) throw Object.assign(new Error("missing"), { code: "follower-missing" });
    return "owner";
  }, disconnect() {} };
  assert.equal(await ensureAttached(app, "id", { openTask: async () => { ready = true; } }), "owner");
});

test("registration timeout is explicit and unrelated failures are not retried", async () => {
  const app = { owner: async () => { throw new Error("no-client-found"); }, disconnect() {} };
  await assert.rejects(ensureAttached(app, "id", { timeoutMs: 0, openTask: async () => {} }), { code: "attachment-timeout" });
  app.owner = async () => { throw new Error("permission denied"); };
  await assert.rejects(ensureAttached(app, "id", { openTask: () => assert.fail("unexpected reopen") }), /permission denied/);
});

test("discovery timeout can reopen safely, but a turn timeout cannot", async () => {
  let ready = false;
  const app = { owner: async () => {
    if (!ready) throw Object.assign(new Error("timeout"), { code: "request-timeout", method: "thread-owner-discovery" });
    return "owner";
  }, disconnect() {} };
  assert.equal(await ensureAttached(app, "id", { openTask: async () => { ready = true; } }), "owner");
  app.owner = async () => { throw Object.assign(new Error("uncertain"), { code: "request-timeout", method: "thread-follower-start-turn" }); };
  await assert.rejects(ensureAttached(app, "id", { openTask: () => assert.fail("must not retry turn") }), /uncertain/);
});
