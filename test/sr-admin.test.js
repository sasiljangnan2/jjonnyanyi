const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { PermissionFlagsBits } = require("discord.js");
const { createSrAdmin } = require("../src/sr-admin");

const guildId = "111111111111111111";
const userId = "222222222222222222";
const dayMs = 24 * 60 * 60 * 1000;
const testSecret = "local-only-sr-admin-test-secret";

async function fixture(t) {
  let time = Date.now();
  let admin = true;
  let inGuild = true;
  let controlCount = 0;
  const hasPermission = (permission) => admin && permission === PermissionFlagsBits.Administrator;
  const member = { id: userId, permissions: { has: hasPermission } };
  function api(guild = guildId) {
    return createSrAdmin({
      guildId: guild, sessionSecret: testSecret, now: () => time,
      getGuild: () => ({ available: true, members: {
        cache: new Map(inGuild ? [[userId, member]] : []),
        async fetch(input) { assert.equal(input?.user ?? input, userId); return inGuild ? member : null; },
      } }),
      view: () => ({ current: null, queue: [{ id: "track-1", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }], queueLimit: 20 }),
      snapshot: (_guild, _member, scope) => ({ serverName: "test", current: null, queue: [], scope }),
      control: async (_guild, _member, body, scope) => { controlCount++; return { message: `${scope}:${body.action}` }; },
    });
  }

  let serverApi = api();
  const server = createServer((request, response) => serverApi.handle(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    issue(scope) { return serverApi.issue(guildId, userId, scope); },
    replaceBot(guild) { serverApi = api(guild); },
    advance(ms) { time += ms; },
    removeAdmin() { admin = false; },
    leaveGuild() { inGuild = false; },
    legacyAdminToken() {
      const body = Buffer.from(JSON.stringify({ guildId, userId, expiresAt: time + 30 * dayMs })).toString("base64url");
      const key = createHmac("sha256", testSecret).update("jjonnyanyi/sr-admin/session/v1").digest();
      const signature = createHmac("sha256", key).update(body).digest("base64url");
      return `sr1.${body}.${signature}`;
    },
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

test("a verified Discord member can only add, remove and skip, including after renewing", async (t) => {
  const f = await fixture(t);
  f.removeAdmin();
  const code = f.issue("member");
  assert.equal((await f.call("control", code, "POST", { action: "skip" })).status, 401);
  const redeemed = await f.call("session", code, "POST");
  assert.equal(redeemed.status, 200);
  assert.equal(redeemed.data.scope, "member");
  assert.equal((await f.call("session", code, "POST")).status, 401);
  for (const action of ["add", "remove", "skip"]) {
    const result = await f.call("control", redeemed.data.sessionToken, "POST", { action });
    assert.equal(result.status, 200);
    assert.equal(result.data.message, `member:${action}`);
  }
  assert.equal((await f.call("control", redeemed.data.sessionToken, "POST", { action: "stop" })).status, 403);
  f.advance(24 * dayMs);
  const renewed = await f.call("state", redeemed.data.sessionToken);
  assert.notEqual(renewed.data.sessionToken, redeemed.data.sessionToken);
  assert.equal(renewed.data.scope, "member");
  assert.equal((await f.call("control", renewed.data.sessionToken, "POST", { action: "stop" })).status, 403);
  f.leaveGuild();
  assert.equal((await f.call("control", renewed.data.sessionToken, "POST", { action: "add" })).status, 403);
  assert.equal((await f.call("view")).status, 200);
  assert.equal(f.controlCount, 3);
});

test("previously issued admin sessions still require admin permission", async (t) => {
  const f = await fixture(t);
  const token = f.legacyAdminToken();
  assert.equal((await f.call("control", token, "POST", { action: "stop" })).data.message, "admin:stop");
  f.removeAdmin();
  assert.equal((await f.call("control", token, "POST", { action: "stop" })).status, 403);
});
