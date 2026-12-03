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
const { createPreparedPcAudio } = require("../src/sr-prepared-audio");
const { createPcWorkerRelay, endpointPath, runPcWorker, runPersistentPcWorker, workerEndpoint } = require("../src/sr-pc-worker");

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

async function connectedWorker(t, endpoint, getAudio) {
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  const outcomes = [];
  const statuses = [];
  const worker = runPcWorker({ endpoint, token, signal: controller.signal, getAudio,
    onReady: ready.resolve, onTrackStatus: (event) => {
      statuses.push(event);
      const { status, code } = event;
      if (["sent", "failed", "cancelled"].includes(status)) outcomes.push({ status, ...(code ? { code } : {}) });
    } });
  function stop() {
    controller.abort();
    return worker;
  }
  t.after(() => stop().catch(() => {}));
  await Promise.race([ready.promise, worker]);
  return { outcomes, statuses, stop };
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
  await assert.rejects(runPersistentPcWorker({ endpoint, token: "invalid-pc-worker-token-0123456789", signal: t.signal }), { code: "auth" });
  assert.throws(() => relay.requireWorker(), { code: "offline" });
});

test("PC worker relays consecutive songs over the same connection and waits for more", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const tone = sampleOpus();
  let requests = 0;
  const getAudio = createPreparedPcAudio({ getOpus: (url, signal, consume, { onTitle }) => {
    assert.equal(url, video);
    if (++requests === 1) onTitle("\u001b[31m첫 곡\u001b[0m\r\n한글\u202e");
    return consume(Readable.from([tone]), signal);
  } });
  const worker = await connectedWorker(t, endpoint, getAudio);
  await assert.rejects(runPcWorker({ endpoint, token }), { code: "busy" });
  const startedTitles = [];
  await relay.play(audio.player, `${video}&list=unneeded`, t.signal, (title) => startedTitles.push(title));
  await relay.play(audio.player, video, t.signal, (title) => startedTitles.push(title));
  assert.deepEqual(startedTitles, ["첫 곡 한글", null]);
  assert.ok(audio.frames >= 30);
  assert.deepEqual(worker.outcomes, [{ status: "sent" }, { status: "sent" }]);
  assert.ok(worker.statuses.every(({ url }) => url === video));
  assert.deepEqual(worker.statuses.map(({ status, title }) => [status, title]), [
    ["loading", null], ["loading", "첫 곡 한글"], ["prepared", "첫 곡 한글"], ["sending", "첫 곡 한글"], ["sent", "첫 곡 한글"],
    ["loading", null], ["prepared", null], ["sending", null], ["sent", null],
  ]);
  assert.doesNotThrow(() => relay.requireWorker());
  assert.equal(await worker.stop(), "cancelled");
});

test("PC relay builds a startup buffer and resumes after running out of packets", { timeout: 12_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t, 50);
  const tone = sampleOpus("4.4");
  const first = pageBoundaryAtLeast(tone, 2 * 1024);
  const buffered = pageBoundaryAtLeast(tone, 32 * 1024);
  assert.ok(first < buffered && buffered < tone.length);
  let sentStartupBuffer = false;
  let paused = false;
  const worker = await connectedWorker(t, endpoint, (_, signal, consume) => {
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
  });
  const starts = [];
  await relay.play(audio.player, video, t.signal, () => starts.push(sentStartupBuffer));
  assert.deepEqual(worker.outcomes, [{ status: "sent" }]);
  assert.equal(paused, true);
  assert.deepEqual(starts, [true]);
  assert.ok(audio.frames >= 210);
});

test("the PC worker reports source errors and continues waiting for another song", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const tone = sampleOpus();
  let attempts = 0;
  const worker = await connectedWorker(t, endpoint, (_, signal, consume) => {
    if (++attempts === 1) throw Object.assign(new Error("HTTP Error 429: Too Many Requests"), { tool: "yt-dlp" });
    return consume(Readable.from([tone]), signal);
  });
  await assert.rejects(relay.play(audio.player, video, t.signal,
    () => assert.fail("The source did not send audio")), { code: "source-limited" });
  await relay.play(audio.player, video, t.signal, () => {});
  assert.deepEqual(worker.outcomes, [{ status: "failed", code: "source-limited" }, { status: "sent" }]);
});

test("skipping cancels the first PC source without dropping the next request", { timeout: 8_000 }, async (t) => {
  const { relay, endpoint } = await fixture(t);
  const audio = playerFixture(t);
  const tone = sampleOpus();
  const producing = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let attempts = 0;
  const worker = await connectedWorker(t, endpoint, async (_, signal, consume) => {
    if (++attempts > 1) return consume(Readable.from([tone]), signal);
    const stream = new PassThrough();
    signal.addEventListener("abort", () => stream.destroy(), { once: true });
    producing.resolve();
    try { await consume(stream, signal); } catch { /* cancelled */ }
    finally { stopped.resolve(signal.aborted); }
  });
  const song = new AbortController();
  const playback = relay.play(audio.player, video, song.signal, () => assert.fail("No audio was sent"));
  await producing.promise;
  song.abort();
  await assert.rejects(playback, { name: "AbortError" });
  await relay.play(audio.player, video, t.signal, () => {});
  assert.equal(await stopped.promise, true);
  assert.deepEqual(worker.outcomes, [{ status: "cancelled" }, { status: "sent" }]);
});

test("the persistent worker reconnects after losing its socket", { timeout: 8_000 }, async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const controller = new AbortController();
  const first = Promise.withResolvers(), second = Promise.withResolvers(), firstSocket = Promise.withResolvers();
  const retries = [];
  let connections = 0;
  server.once("connection", firstSocket.resolve);
  const worker = runPersistentPcWorker({
    endpoint: `ws://127.0.0.1:${server.address().port}${endpointPath}`, token, signal: controller.signal,
    onReady() { (++connections === 1 ? first : second).resolve(); },
    onRetry(ms) { retries.push(ms); },
  });
  t.after(async () => {
    controller.abort();
    for (const connection of server.clients) connection.terminate();
    await new Promise((resolve) => server.close(resolve));
    await worker.catch(() => {});
  });
  await Promise.race([first.promise, worker]);
  (await firstSocket.promise).terminate();
  await Promise.race([second.promise, worker]);
  assert.equal(connections, 2);
  assert.deepEqual(retries, [1000]);
  controller.abort();
  assert.equal(await worker, "cancelled");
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
