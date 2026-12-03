const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { PassThrough, Readable } = require("node:stream");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { AudioPlayerStatus, createAudioPlayer, VoiceConnectionStatus } = require("@discordjs/voice");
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

function playerFixture(t, maxMissedFrames = 250) {
  let frames = 0;
  const player = createAudioPlayer({ behaviors: { maxMissedFrames } });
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

function sampleOpus(seconds = "0.35") {
  const sample = spawnSync(FFmpeg.getInfo().command, [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", seconds, "-c:a", "libopus", "-b:a", "96k", "-vbr", "off", "-f", "opus", "pipe:1",
  ], { windowsHide: true, timeout: 5000 });
  assert.equal(sample.status, 0, sample.stderr?.toString());
  return sample.stdout;
}

function pageBoundaryAtLeast(ogg, minBytes) {
  let end = 0;
  while (end < minBytes && end < ogg.length) {
    assert.equal(ogg.toString("ascii", end, end + 4), "OggS");
    const payload = end + 27 + ogg[end + 26];
    end = payload + ogg.subarray(end + 27, payload).reduce((total, size) => total + size, 0);
  }
  return end;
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

test("PC relay builds a startup buffer and resumes after running out of packets", { timeout: 12_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t, 50);
  const tone = sampleOpus("4.4");
  const first = pageBoundaryAtLeast(tone, 2 * 1024);
  const buffered = pageBoundaryAtLeast(tone, 32 * 1024);
  assert.ok(first < buffered && buffered < tone.length);
  const ready = Promise.withResolvers();
  let sentStartupBuffer = false;
  let paused = false;
  const worker = runPcWorker({ endpoint, token, onReady: ready.resolve, getAudio: (_, signal, consume) => {
    return consume(Readable.from((async function* () {
      yield tone.subarray(0, first);
      await delay(350, undefined, { signal });
      sentStartupBuffer = true;
      yield tone.subarray(first, buffered);
      await once(audio.player, AudioPlayerStatus.Paused, { signal });
      paused = true;
      await delay(150, undefined, { signal });
      yield tone.subarray(buffered);
    })()), signal);
  } });
  await ready.promise;
  const starts = [];
  const playback = relay.play(audio.player, video, new AbortController().signal, () => starts.push(sentStartupBuffer));
  const [result] = await Promise.all([worker, playback]);
  assert.equal(result, "sent");
  assert.equal(paused, true);
  assert.deepEqual(starts, [true]);
  assert.ok(audio.frames >= 210);
});

test("a source error during PC prebuffering preserves its playback error code", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const ready = Promise.withResolvers();
  const failed = assert.rejects(runPcWorker({ endpoint, token, onReady: ready.resolve, getAudio: () => {
    throw Object.assign(new Error("HTTP Error 429: Too Many Requests"), { tool: "yt-dlp" });
  } }), { code: "source-limited" });
  await ready.promise;
  await Promise.all([
    failed,
    assert.rejects(relay.play(audio.player, video, new AbortController().signal,
      () => assert.fail("The source did not send audio")), { code: "source-limited" }),
  ]);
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
