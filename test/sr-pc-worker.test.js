const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { PassThrough, Readable } = require("node:stream");
const { test } = require("node:test");
const { createAudioPlayer, VoiceConnectionStatus } = require("@discordjs/voice");
const { FFmpeg } = require("prism-media");
const { WebSocketServer } = require("ws");
const { createPcWorkerRelay, endpointPath, runPcWorker, workerEndpoint } = require("../src/sr-pc-worker");

const token = "test-only-pc-worker-token-0123456789";
const video = "https://www.youtube.com/watch?v=qlczAisZaUE";

async function fixture(t) {
  const server = createServer((_, response) => response.end("ok"));
  const relay = createPcWorkerRelay(server, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    relay.close();
    await new Promise((resolve) => server.close(resolve));
  });
  return { relay, endpoint: `ws://127.0.0.1:${server.address().port}${endpointPath}` };
}

function playerFixture(t) {
  let frames = 0;
  const player = createAudioPlayer();
  player.on("error", () => {});
  const subscription = player.subscribe({
    state: { status: VoiceConnectionStatus.Ready },
    prepareAudioPacket(packet) { if (packet.length > 3) frames++; },
    dispatchAudio() {},
    setSpeaking() {},
    onSubscriptionRemoved() {},
  });
  t.after(() => { player.stop(true); subscription.unsubscribe(); });
  return { player, get frames() { return frames; } };
}

function sampleOpus() {
  const sample = spawnSync(FFmpeg.getInfo().command, [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "0.35", "-c:a", "libopus", "-f", "opus", "pipe:1",
  ], { windowsHide: true, timeout: 5000 });
  assert.equal(sample.status, 0, sample.stderr?.toString());
  return sample.stdout;
}

test("PC mode requires WSS with a Railway domain and rejects invalid connection keys", { timeout: 8_000 }, async (t) => {
  assert.equal(workerEndpoint("https://bot.up.railway.app").href, `wss://bot.up.railway.app${endpointPath}`);
  for (const url of ["http://bot.up.railway.app", "https://example.com", "https://secret@bot.up.railway.app"]) {
    assert.throws(() => workerEndpoint(url), { code: "config" });
  }
  const { relay, endpoint } = await fixture(t);
  await assert.rejects(runPcWorker({ endpoint, token: "invalid-pc-worker-token-0123456789" }), { code: "auth" });
  assert.throws(() => relay.requireWorker(), { code: "offline" });
});

test("authenticated PC worker relays a song and disconnects without interrupting the last buffered audio", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const tone = sampleOpus();
  const ready = Promise.withResolvers();
  const worker = runPcWorker({ endpoint, token, onReady: ready.resolve, getAudio: (url, signal, consume) => {
    assert.equal(url, video);
    return consume(Readable.from([tone]), signal);
  } });
  await ready.promise;
  await assert.rejects(runPcWorker({ endpoint, token }), { code: "busy" });
  let starts = 0;
  const playback = relay.play(audio.player, `${video}&list=unneeded`, new AbortController().signal, () => starts++);
  assert.equal(await worker, "sent");
  await playback;
  assert.equal(starts, 1);
  assert.ok(audio.frames >= 5);
  assert.throws(() => relay.requireWorker(), { code: "offline" });
});

test("skipping on Railway aborts the PC media producer too", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const ready = Promise.withResolvers();
  const producing = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const worker = runPcWorker({ endpoint, token, onReady: ready.resolve, getAudio: async (_, signal, consume) => {
    const stream = new PassThrough();
    signal.addEventListener("abort", () => stream.destroy(), { once: true });
    producing.resolve();
    try { await consume(stream, signal); } catch { /* cancelled */ }
    finally { stopped.resolve(signal.aborted); }
  } });
  await ready.promise;
  const song = new AbortController();
  const playback = relay.play(audio.player, video, song.signal, () => assert.fail("No audio was sent"));
  await producing.promise;
  song.abort();
  await assert.rejects(playback, { name: "AbortError" });
  assert.equal(await worker, "cancelled");
  assert.equal(await stopped.promise, true);
});

test("the worker refuses non-YouTube audio requests before opening a local media process", { timeout: 8_000 }, async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => server.close());
  server.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "play", id: "0".repeat(32), url: "http://127.0.0.1:3000/health" }));
  });
  await assert.rejects(runPcWorker({
    endpoint: `ws://127.0.0.1:${server.address().port}${endpointPath}`, token,
    getAudio: () => assert.fail("A non-YouTube resource was submitted"),
  }), { code: "source-failed" });
});
