import assert from "node:assert/strict";
import test from "node:test";
import { CodexIpcClient as RuntimeClient } from "../src/codex-ipc.mjs";
import { CodexIpcClient as ConnectorClient } from "../packages/connector-shared/src/codex-ipc-client.mjs";

for (const Client of [RuntimeClient, ConnectorClient]) {
  test(`${Client === RuntimeClient ? "runtime" : "connector"} starts through the app v2 turn request contract`, async () => {
    const client = new Client();
    client.request = async (method, params, options) => {
      assert.equal(method, "thread-follower-start-turn");
      assert.equal(options.version, 2);
      assert.equal(params.conversationId, "thread-1");
      assert.equal(params.turnStart.request.threadId, "thread-1");
      assert.equal(params.turnStart.request.cwd, "/tmp");
      assert.equal(params.turnStart.request.input[0].text, "hello");
      assert.equal(params.turnStart.request.approvalPolicy, "never");
      assert.equal(params.turnStartParams, undefined);
      return { ok: true };
    };
    assert.deepEqual(await client.startThreadFollowerTurn({ conversationId: "thread-1", cwd: "/tmp", text: "hello", permissions: { mode: "full-access" } }), { ok: true });
  });
}
