const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { WebSocketServer } = require("ws");
const { LavalinkClient } = require("../src/lavalink");
const { songPlaybackErrorMessage } = require("../src/song-requests");

const video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

async function fixture(t, { loadResult, trackGate } = {}) {
  const events = new EventEmitter();
  const requests = [];
  const gateway = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    const request = { method: req.method, url: req.url, body, auth: req.headers.authorization };
    requests.push(request);
    events.emit("request", request);
    if (body?.track?.encoded) await trackGate;
    if (req.method === "DELETE") res.writeHead(204).end();
    else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(req.method === "GET"
      ? loadResult ?? { loadType: "track", data: { encoded: "sound" } }
      : {}));
  });
  const ws = new WebSocketServer({ noServer: true });
  let socket;
  let adapter;
  server.on("upgrade", (req, conn, head) => {
    if (req.headers.authorization !== "test-password") {
      conn.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    ws.handleUpgrade(req, conn, head, (connection) => {
      socket = connection;
      events.emit("handshake", req);
      socket.send(JSON.stringify({ op: "ready", sessionId: "test-session", resumed: false }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const connection of ws.clients) connection.terminate();
    ws.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const url = `http://127.0.0.1:${server.address().port}`;
  const client = new LavalinkClient({ url, password: "test-password", userId: "bot-1" });
  const guild = {
    id: "guild-1",
    voiceAdapterCreator(handlers) {
      adapter = handlers;
      return {
        sendPayload(payload) {
          gateway.push(payload.d);
          if (payload.d.channel_id) queueMicrotask(() => {
            handlers.onVoiceServerUpdate({ endpoint: "voice.example.invalid", token: "test-voice-token" });
            handlers.onVoiceStateUpdate({ session_id: "voice-session", channel_id: payload.d.channel_id });
          });
          return true;
        },
        destroy() { adapter = null; },
      };
    },
  };
  return {
    url, client, guild, requests, gateway, events,
    trackEvent(type, srId, extra) {
      socket.send(JSON.stringify({ op: "event", guildId: guild.id, type, track: { userData: { srId } }, ...extra }));
    },
    update(position) {
      socket.send(JSON.stringify({ op: "playerUpdate", guildId: guild.id, state: { connected: true, position } }));
    },
    disconnect() { socket.terminate(); },
    move() { adapter.onVoiceStateUpdate({ session_id: "voice-session", channel_id: "other-channel" }); },
  };
}

function nextTrackWrite(events) {
  return new Promise((resolve) => {
    const onRequest = (request) => {
      if (!request.body?.track?.encoded) return;
      events.off("request", onRequest);
      resolve(request);
    };
    events.on("request", onRequest);
  });
}

test("Lavalink authenticates, forwards DAVE voice metadata, and correlates playback events", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, { loadResult: { loadType: "track", data: { encoded: "sound", info: { title: "곡 제목" } } } });
  const handshake = once(f.events, "handshake");
  const voice = f.client.openVoice(f.guild, "voice-1");
  await voice.ready;
  const [request] = await handshake;
  assert.equal(request.url, "/v4/websocket");
  assert.equal(request.headers["user-id"], "bot-1");
  assert.deepEqual(f.gateway[0], { guild_id: "guild-1", channel_id: "voice-1", self_mute: false, self_deaf: true });
  assert.deepEqual(f.requests[0].body.voice, {
    token: "test-voice-token", endpoint: "voice.example.invalid", sessionId: "voice-session", channelId: "voice-1",
  });

  const trackWrite = nextTrackWrite(f.events);
  const startedTitles = [];
  const play = voice.play(video, "song-2", new AbortController().signal, (title) => startedTitles.push(title));
  assert.deepEqual((await trackWrite).body.track, { encoded: "sound", userData: { srId: "song-2" } });
  assert.equal(new URL(f.requests[1].url, f.url).searchParams.get("identifier"), video);
  f.trackEvent("TrackEndEvent", "song-1", { reason: "finished" });
  f.trackEvent("TrackStartEvent", "song-2");
  f.update(4_321);
  f.trackEvent("TrackEndEvent", "song-2", { reason: "finished" });
  await play;
  assert.deepEqual(startedTitles, ["곡 제목"]);
  assert.equal(voice.position, 4321);
  await voice.close();
  assert.equal(f.gateway.at(-1).channel_id, null);
  assert.equal(f.requests.at(-1).method, "DELETE");
  assert.ok(f.requests.every(({ auth }) => auth === "test-password"));
});

test("skipping waits for a pending start and stops it before returning to the queue", { timeout: 8_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, { trackGate: gate.promise });
  const voice = f.client.openVoice(f.guild, "voice-1");
  const controller = new AbortController();
  const trackWrite = nextTrackWrite(f.events);
  const play = voice.play(video, "skip-me", controller.signal, () => assert.fail("An aborted song must not start"));
  await trackWrite;
  controller.abort();
  f.trackEvent("TrackStartEvent", "skip-me");
  gate.resolve();
  await assert.rejects(play, { name: "AbortError" });
  assert.deepEqual(f.requests.at(-1).body, { track: { encoded: null } });
  await voice.close();
});

test("YouTube rejection is reported separately from Lavalink authentication", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t, { loadResult: { loadType: "error", data: { cause: "HTTP 429: Too Many Requests" } } });
  const unauthorized = new LavalinkClient({ url: f.url, password: "wrong", userId: "bot-1" });
  await assert.rejects(unauthorized.connect(), { tool: "lavalink", code: "auth" });
  const voice = f.client.openVoice(f.guild, "voice-1");
  await assert.rejects(voice.play(video, "blocked", new AbortController().signal, () => assert.fail()), (error) => {
    assert.equal(error.code, "source-limited");
    assert.match(songPlaybackErrorMessage(error), /유튜브.*제한/);
    assert.doesNotMatch(error.message, /test-(?:voice-token|password)/);
    return true;
  });
  assert.equal(f.requests.some(({ body }) => body?.track), false);
  await voice.close();
});

test("a moderator moving the bot closes the player without sending a leave packet", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  const lost = Promise.withResolvers();
  const voice = f.client.openVoice(f.guild, "voice-1", { onLost: lost.resolve });
  await voice.ready;
  f.move();
  assert.equal((await lost.promise).code, "voice-left");
  await voice.close();
  assert.equal(f.gateway.length, 1);
  assert.equal(f.requests.at(-1).method, "DELETE");
});

test("Lavalink disconnect cancels the current song and allows a subsequent connection", { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  const lost = Promise.withResolvers();
  const voice = f.client.openVoice(f.guild, "voice-1", { onLost: lost.resolve });
  const trackWrite = nextTrackWrite(f.events);
  const play = voice.play(video, "disconnect", new AbortController().signal, () => {});
  await trackWrite;
  f.disconnect();
  await assert.rejects(play, { code: "offline" });
  assert.equal((await lost.promise).code, "offline");
  await voice.close();
  const next = f.client.openVoice(f.guild, "voice-1");
  await next.ready;
  await next.close();
});
