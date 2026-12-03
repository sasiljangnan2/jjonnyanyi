const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { dirname } = require("node:path");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const { runInNewContext } = require("node:vm");
const discord = require("discord.js");
const discordVoice = require("@discordjs/voice");

const video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const otherVideo = "https://www.youtube.com/watch?v=fy5lT6w3SCI";

function botFixture(backend, { pcAvailable = true, title, autoStart = true, hasLoseRole = false, canManageRoles = true } = {}) {
  const logs = [];
  const calls = [];
  const tracks = [];
  const replies = [];
  const grants = [];
  const removals = [];
  const timers = new Map();
  const loseRole = { id: "lose-role", name: "꽝", editable: true };
  const memberRoles = new Map(hasLoseRole ? [[loseRole.id, loseRole]] : []);
  const index = require.resolve("../src/index");
  const requireFromBot = createRequire(index);
  const fakeClient = class extends EventEmitter {
    user = { id: "bot-1" };
    guilds = { fetch: async (id) => id === guild.id ? guild : null };
    async login() {}
  };
  const fakeVoice = {
    ...discordVoice,
    async entersState() {},
    joinVoiceChannel({ channelId }) {
      calls.push("local join");
      return Object.assign(new EventEmitter(), {
        joinConfig: { channelId },
        state: { status: discordVoice.VoiceConnectionStatus.Ready },
        receiver: { speaking: new EventEmitter() },
        subscribe() {},
        destroy() {
          calls.push("local leave");
          this.state.status = discordVoice.VoiceConnectionStatus.Destroyed;
        },
      });
    },
    createAudioPlayer() {
      return Object.assign(new EventEmitter(), { state: { playbackDuration: 1_500 }, stop() {} });
    },
  };
  function play(url, signal, start) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const begin = () => start(title);
    tracks.push({ url, begin, complete: resolve, signal });
    if (autoStart) begin();
    return promise.finally(() => signal.removeEventListener("abort", cancel));
  }
  class FakeLavalink {
    openVoice() {
      calls.push("lavalink join");
      return {
        ready: Promise.resolve(), position: 4_000,
        play: (url, _id, signal, start) => play(url, signal, start),
        close() { calls.push("lavalink leave"); return Promise.resolve(); },
      };
    }
  }

  const channel = {
    id: "voice-1", name: "음성", type: discord.ChannelType.GuildVoice,
    permissionsFor: () => ({ has: () => true }),
  };
  const member = {
    id: "user-1", user: { id: "user-1", tag: "requester" }, voice: { channel },
    roles: {
      cache: memberRoles,
      async add(roleId) { grants.push({ userId: "user-1", roleId }); memberRoles.set(roleId, loseRole); },
      async remove(roleId) { removals.push({ userId: "user-1", roleId }); memberRoles.delete(roleId); },
    },
  };
  const guild = {
    id: "guild-1", name: "테스트", channels: { cache: new Map([[channel.id, channel]]) },
    voiceStates: { cache: new Map([["user-1", { channel }]]) },
    roles: { fetch: async (id) => id === loseRole.id ? loseRole : null },
    members: {
      me: { permissions: { has: (permission) => canManageRoles && permission === discord.PermissionFlagsBits.ManageRoles } },
      fetch: async (input) => (input?.user ?? input) === member.id ? member : null,
    },
  };
  const interaction = { guild, user: member.user, channelId: "text-1", options: { getString: () => video },
    async deferReply() {}, async editReply(message) { replies.push(message); } };
  const ctx = {
    require(id) {
      if (id === "dotenv") return { config() {} };
      if (id === "http") return { createServer: () => ({ listen() {} }) };
      if (id === "fs") return { mkdirSync() {} };
      if (id === "discord.js") return { ...discord, Client: fakeClient };
      if (id === "@discordjs/voice") return fakeVoice;
      if (id === "./lavalink") return { LavalinkClient: FakeLavalink };
      if (id === "./sr-pc-worker") return { createPcWorkerRelay: () => ({
        requireWorker() {
          if (!pcAvailable) throw Object.assign(new Error("offline"), { tool: "sr-pc-worker", code: "offline" });
        },
        play(_player, url, signal, start) {
          calls.push("pc play");
          return play(url, signal, start);
        },
      }) };
      if (id === "./song-requests") return {
        ...requireFromBot(id),
        playYouTubeTrack: (_player, url, signal, start) => play(url, signal, start),
      };
      return requireFromBot(id);
    },
    __dirname: dirname(index), AbortController, AbortSignal,
    process: { env: { DISCORD_TOKEN: "test", DISCORD_CLIENT_ID: "test", DISCORD_GUILD_ID: guild.id, SR_BACKEND: backend,
      LOSE_ROLE_ID: loseRole.id, RAILWAY_PUBLIC_DOMAIN: "sr-test.up.railway.app" }, on() {} },
    setTimeout(callback, ms) { const handle = {}; timers.set(handle, { callback, ms }); return handle; },
    clearTimeout(handle) { timers.delete(handle); },
    console: { log() {}, error: (...args) => logs.push(args) },
  };
  const api = runInNewContext(`${readFileSync(index, "utf8")}
    ({ client, commands, voiceSessions, startVoiceSession, handleSongRequest, controlSrPlayback, getSrSnapshot, cleanupVoiceSession });`, ctx, { filename: index });
  return {
    api, calls, tracks, logs, guild, member, replies, grants, removals, timers, memberRoles,
    get session() { return api.voiceSessions.get(guild.id); },
    listen: () => api.startVoiceSession(interaction),
    request: () => api.handleSongRequest(interaction),
    control: (body, scope) => api.controlSrPlayback(guild, member, body, scope),
    snapshot: (scope) => api.getSrSnapshot(guild, member, scope),
    leave: () => api.cleanupVoiceSession(guild.id),
  };
}

test("/sr웹 privately shares the management site URL without issuing an admin code", async () => {
  const { api, guild } = botFixture();
  const command = api.commands.find(({ name }) => name === "sr웹");
  assert.ok(command);
  assert.equal(command.default_member_permissions, undefined);

  const [onInteraction] = api.client.listeners("interactionCreate");
  const interaction = {
    isChatInputCommand: () => true,
    commandName: "sr웹",
    guildId: guild.id,
  };
  let reply;
  await onInteraction({ ...interaction, reply: async (message) => { reply = message; } });
  assert.equal(reply.flags, discord.MessageFlags.Ephemeral);
  assert.match(reply.content, /\]\(https:\/\/jjonnyanyi-sr\.ssawaul\.chatgpt\.site\)/);
  assert.match(reply.content, /`\/sr관리`/);
  assert.doesNotMatch(reply.content, /연결 코드:|up\.railway\.app/);

  await onInteraction({ ...interaction, guildId: "other-guild", reply: async (message) => { reply = message; } });
  assert.equal(reply.flags, discord.MessageFlags.Ephemeral);
  assert.doesNotMatch(reply.content, /https:\/\//);
});

test("the default SR backend still uses the bot's existing voice connection", async (t) => {
  const bot = botFixture();
  t.after(bot.leave);
  await bot.listen();
  const listener = bot.session;
  await bot.control({ action: "add", url: video });
  await flush();
  assert.equal(bot.session, listener);
  assert.equal(bot.snapshot().current.elapsedSeconds, 1);
  bot.tracks[0].complete();
  await flush();
  assert.equal(bot.session, listener);
  assert.deepEqual(bot.calls, ["local join"]);
  assert.deepEqual(bot.logs, []);
});

test("server members receive a separate one-time SR code without admin permissions", async () => {
  const { api, guild, member } = botFixture();
  const memberCommand = api.commands.find(({ name }) => name === "sr연결");
  assert.ok(memberCommand);
  assert.equal(memberCommand.default_member_permissions, undefined);
  const [onInteraction] = api.client.listeners("interactionCreate");
  let reply;
  const interaction = {
    isChatInputCommand: () => true, guildId: guild.id, user: member.user,
    memberPermissions: { has: () => false }, reply: async (message) => { reply = message; },
  };
  await onInteraction({ ...interaction, commandName: "sr연결" });
  assert.equal(reply.flags, discord.MessageFlags.Ephemeral);
  assert.match(reply.content, /연결 코드: `[A-Za-z0-9_-]{43}`/);
  await onInteraction({ ...interaction, commandName: "sr관리" });
  assert.match(reply.content, /서버 관리자만/);
  assert.doesNotMatch(reply.content, /연결 코드:/);
});

test("member web controls follow the requester's current Discord voice channel", async (t) => {
  const bot = botFixture("pc");
  t.after(bot.leave);
  const channel = bot.member.voice.channel;
  bot.member.voice.channel = null;
  await assert.rejects(bot.control({ action: "add", url: video }, "member"), { status: 409 });

  bot.member.voice.channel = channel;
  await bot.control({ action: "add", url: video }, "member");
  await flush();
  await bot.control({ action: "add", url: otherVideo }, "member");
  const { current, queue } = bot.snapshot("member");
  assert.equal(bot.snapshot("member").controls.queue, true);

  bot.member.voice.channel = { ...channel, id: "other-voice" };
  assert.equal(bot.snapshot("member").controls.queue, false);
  assert.equal(bot.snapshot("member").voiceChannel, null);
  await assert.rejects(bot.control({ action: "add", url: otherVideo }, "member"), { status: 409 });
  await assert.rejects(bot.control({ action: "skip", id: current.id }, "member"), { status: 409 });
  await assert.rejects(bot.control({ action: "remove", id: queue[0].id }, "member"), { status: 409 });
  assert.equal(bot.snapshot("member").queue.length, 1);
  assert.equal(bot.tracks[0].signal.aborted, false);

  bot.member.voice.channel = channel;
  await assert.rejects(bot.control({ action: "stop" }, "member"), { status: 403 });
  await bot.control({ action: "remove", id: queue[0].id }, "member");
  await bot.control({ action: "skip", id: current.id }, "member");
  assert.equal(bot.snapshot("member").queue.length, 0);
  assert.equal(bot.tracks[0].signal.aborted, true);
});

test("a 케인 SR title grants the requester a single five-minute role once playback starts", async (t) => {
  const bot = botFixture("pc", { title: "케인 모음집", autoStart: false });
  t.after(bot.leave);
  await bot.request();
  await flush();
  assert.deepEqual(bot.grants, []);

  bot.tracks[0].begin();
  bot.tracks[0].begin();
  await flush();
  assert.deepEqual(bot.grants, [{ userId: "user-1", roleId: "lose-role" }]);
  assert.ok(bot.replies.at(-1).includes("감히 케인 영상을 신청해?! 넌 5분간 유배다냥!"));
  assert.equal(bot.timers.size, 1);
  const [removal] = bot.timers.values();
  assert.equal(removal.ms, 5 * 60 * 1000);
  await removal.callback();
  assert.deepEqual(bot.removals, [{ userId: "user-1", roleId: "lose-role" }]);
  assert.equal(bot.memberRoles.has("lose-role"), false);
  assert.deepEqual(bot.logs, []);
});

test("nonmatching titles, existing roles, missing permissions and web additions don't change member roles", async (t) => {
  for (const options of [
    { title: "다른 곡" }, { title: "케인", hasLoseRole: true }, { title: "케인", canManageRoles: false },
    { title: "케인", fromDashboard: true },
  ]) {
    const bot = botFixture("pc", options);
    t.after(bot.leave);
    if (options.fromDashboard) await bot.control({ action: "add", url: video });
    else await bot.request();
    await flush();
    assert.equal(bot.snapshot().current.started, true);
    assert.deepEqual(bot.grants, []);
    assert.equal(bot.timers.size, 0);
    assert.equal(bot.memberRoles.has("lose-role"), options.hasLoseRole ?? false);
  }
});

test("skipping a 케인 track before playback doesn't punish the requester", async (t) => {
  const bot = botFixture("pc", { title: "케인", autoStart: false });
  t.after(bot.leave);
  await bot.request();
  await flush();
  await bot.control({ action: "skip", id: bot.snapshot().current.id });
  bot.tracks[0].begin();
  await flush();
  assert.deepEqual(bot.grants, []);
  assert.equal(bot.timers.size, 0);
});

test("Lavalink honors dashboard queue controls and restores voice listening with its history", async (t) => {
  const bot = botFixture("lavalink");
  t.after(bot.leave);
  await bot.listen();
  const history = bot.session.conversationHistory;
  await bot.control({ action: "add", url: video });
  assert.deepEqual(bot.calls, ["local join", "local leave", "lavalink join"]);
  assert.equal(bot.snapshot().current.elapsedSeconds, 4);
  await bot.control({ action: "add", url: otherVideo });
  assert.equal(bot.snapshot().queue[0].url, otherVideo);
  await bot.control({ action: "skip", id: bot.snapshot().current.id });
  await flush();
  assert.equal(bot.tracks[0].signal.aborted, true);
  assert.equal(bot.snapshot().current.url, otherVideo);
  await bot.control({ action: "stop" });
  await flush();
  assert.equal(bot.tracks[1].signal.aborted, true);
  assert.equal(bot.snapshot().current, null);
  assert.equal(bot.session.outputChannelId, "text-1");
  assert.equal(bot.session.conversationHistory, history);
  assert.deepEqual(bot.calls, ["local join", "local leave", "lavalink join", "lavalink leave", "local join"]);
  assert.deepEqual(bot.logs, []);
});

test("leaving during Lavalink playback cancels without rejoining for voice listening", async () => {
  const bot = botFixture("lavalink");
  await bot.control({ action: "add", url: video });
  assert.match(await bot.listen(), /곡이 끝나면/);
  bot.leave();
  await flush();
  assert.equal(bot.tracks[0].signal.aborted, true);
  assert.equal(bot.session, undefined);
  assert.deepEqual(bot.calls, ["lavalink join", "lavalink leave"]);
  assert.deepEqual(bot.logs, []);
});

test("PC mode uses the existing bot voice connection, and doesn't join when the worker is offline", async (t) => {
  const offline = botFixture("pc", { pcAvailable: false });
  await assert.rejects(offline.control({ action: "add", url: video }), /PC 음원 실행기가 연결되어 있지 않다/);
  assert.deepEqual(offline.calls, []);

  const bot = botFixture("pc");
  t.after(bot.leave);
  await bot.listen();
  const listener = bot.session;
  await bot.control({ action: "add", url: video });
  await flush();
  assert.equal(bot.snapshot().current.started, true);
  assert.deepEqual(bot.calls, ["local join", "pc play"]);
  await bot.control({ action: "stop" });
  await flush();
  assert.equal(bot.tracks[0].signal.aborted, true);
  assert.equal(bot.session, listener);
});
