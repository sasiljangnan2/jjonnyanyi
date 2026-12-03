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

function botFixture(backend, { pcAvailable = true } = {}) {
  const logs = [];
  const calls = [];
  const tracks = [];
  const index = require.resolve("../src/index");
  const requireFromBot = createRequire(index);
  const fakeClient = class extends EventEmitter {
    user = { id: "bot-1" };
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
    tracks.push({ url, complete: resolve, signal });
    start();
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
  const guild = {
    id: "guild-1", name: "테스트", channels: { cache: new Map([[channel.id, channel]]) },
    voiceStates: { cache: new Map([["user-1", { channel }]]) },
  };
  const member = { voice: { channel } };
  const interaction = { guild, user: { id: "user-1" }, channelId: "text-1" };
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
    process: { env: { DISCORD_TOKEN: "test", DISCORD_CLIENT_ID: "test", DISCORD_GUILD_ID: guild.id, SR_BACKEND: backend }, on() {} },
    console: { error: (...args) => logs.push(args) },
  };
  const api = runInNewContext(`${readFileSync(index, "utf8")}
    ({ voiceSessions, startVoiceSession, controlSrPlayback, getSrSnapshot, cleanupVoiceSession });`, ctx, { filename: index });
  return {
    api, calls, tracks, logs, guild,
    get session() { return api.voiceSessions.get(guild.id); },
    listen: () => api.startVoiceSession(interaction),
    control: (body) => api.controlSrPlayback(guild, member, body),
    snapshot: () => api.getSrSnapshot(guild, member),
    leave: () => api.cleanupVoiceSession(guild.id),
  };
}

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
