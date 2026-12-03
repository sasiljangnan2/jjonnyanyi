const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { PermissionFlagsBits } = require("discord.js");
const { createSrAdmin } = require("../src/sr-admin");

const guildId = "111111111111111111";
const userId = "222222222222222222";
const dayMs = 24 * 60 * 60 * 1000;

async function fixture(t) {
  let time = Date.now();
  let admin = true;
  let controlCount = 0;
  const hasPermission = (permission) => admin && permission === PermissionFlagsBits.Administrator;
  const member = { id: userId, permissions: { has: hasPermission } };
  function api(guild = guildId) {
    return createSrAdmin({
      guildId: guild, sessionSecret: "local-only-sr-admin-test-secret", now: () => time,
      getGuild: () => ({ available: true, members: {
        cache: new Map([[userId, member]]),
        async fetch(input) { assert.equal(input?.user ?? input, userId); return member; },
      } }),
      view: () => ({ current: null, queue: [{ id: "track-1", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }], queueLimit: 20 }),
      snapshot: () => ({ serverName: "test", current: null, queue: [] }),
      control: async () => { controlCount++; return { message: "ok" }; },
    });
  }

  let serverApi = api();
  const server = createServer((request, response) => serverApi.handle(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    issue() { return serverApi.issue(guildId, userId); },
    replaceBot(guild) { serverApi = api(guild); },
    advance(ms) { time += ms; },
    removeAdmin() { admin = false; },
    get controlCount() { return controlCount; },
    async call(path, token, method = "GET", body) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sr/${path}`, {
        method, headers: token ? { Authorization: `Bearer ${token}` } : undefined, body: body && JSON.stringify(body),
      });
      return { status: response.status, cache: response.headers.get("Cache-Control"), data: await response.json() };
    },
  };
}

test("the public SR route shares only live playback and cannot change the queue", async (t) => {
  const f = await fixture(t);
  f.removeAdmin();
  const view = await f.call("view");
  assert.equal(view.status, 200);
  assert.equal(view.cache, "no-store");
  assert.deepEqual(Object.keys(view.data).sort(), ["current", "queue", "queueLimit"]);
  assert.equal(view.data.queue[0].url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal((await f.call("view", null, "POST", { action: "stop" })).status, 405);
  assert.equal((await f.call("state")).status, 401);
  assert.equal((await f.call("control", null, "POST", { action: "stop" })).status, 401);
  assert.equal(f.controlCount, 0);
});

test("pairing uses a short code once, and the resulting session survives a bot restart", async (t) => {
  const f = await fixture(t);
  const code = f.issue();
  const attempts = await Promise.all([f.call("session", code, "POST"), f.call("session", code, "POST")]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 401]);
  const session = attempts.find(({ status }) => status === 200);
  assert.match(session.data.sessionToken, /^sr1\./);
  assert.equal(session.cache, "no-store");
  assert.equal((await f.call("state", code)).status, 401);
  f.replaceBot();
  const state = await f.call("state", session.data.sessionToken);
  assert.equal(state.status, 200);
  assert.equal(state.data.sessionToken, undefined);
});

test("active sessions renew, expired or forged tokens and tokens for another guild are rejected", async (t) => {
  const f = await fixture(t);
  const paired = await f.call("session", f.issue(), "POST");
  const first = paired.data.sessionToken;
  const forged = first.slice(0, -1) + (first.endsWith("a") ? "b" : "a");
  assert.equal((await f.call("state", forged)).status, 401);
  f.advance(24 * dayMs);
  const renewed = await f.call("state", first);
  assert.ok(renewed.data.expiresAt > paired.data.expiresAt);
  assert.notEqual(renewed.data.sessionToken, first);
  f.advance(7 * dayMs);
  assert.equal((await f.call("state", first)).status, 401);
  assert.equal((await f.call("state", renewed.data.sessionToken)).status, 200);
  f.replaceBot("333333333333333333");
  assert.equal((await f.call("state", renewed.data.sessionToken)).status, 401);
});

test("a remembered browser cannot control the bot after its Discord admin permission is removed", async (t) => {
  const f = await fixture(t);
  const { data: { sessionToken } } = await f.call("session", f.issue(), "POST");
  assert.equal((await f.call("control", sessionToken, "POST", { action: "skip" })).status, 200);
  f.removeAdmin();
  assert.equal((await f.call("state", sessionToken)).status, 403);
  assert.equal((await f.call("control", sessionToken, "POST", { action: "skip" })).status, 403);
  assert.equal(f.controlCount, 1);
});
