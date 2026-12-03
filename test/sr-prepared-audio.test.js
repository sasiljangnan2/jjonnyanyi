const assert = require("node:assert/strict");
const { mkdtemp, readdir, rmdir } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { PassThrough, Readable } = require("node:stream");
const { test } = require("node:test");
const { createPreparedPcAudio } = require("../src/sr-prepared-audio");

const video = "https://www.youtube.com/watch?v=NtLj8iFtSc0";

async function tempFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "jjonnyanyi-sr-test-"));
  t.after(() => rmdir(root));
  return root;
}

async function readAudio(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test("the PC worker waits for the full source before sending and removes its file afterwards", async (t) => {
  const tempRoot = await tempFixture(t);
  const fileWritten = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const events = [];
  const prepare = createPreparedPcAudio({ tempRoot, getOpus: async (url, signal, write, { onTitle }) => {
    assert.equal(url, video);
    onTitle("준비한 곡");
    await write(Readable.from([Buffer.from("complete track")]), signal);
    fileWritten.resolve();
    await complete.promise;
  } });
  const track = prepare(video, t.signal, async (audio) => {
    events.push(await readAudio(audio));
  }, { onTitle: (title) => events.push(title), onPrepared: (bytes) => events.push(bytes) });
  try {
    await Promise.race([fileWritten.promise, track]);
    assert.deepEqual(events, ["준비한 곡"]);
  } finally {
    complete.resolve();
    await track;
  }
  assert.deepEqual(events, ["준비한 곡", 14, "complete track"]);
  assert.deepEqual(await readdir(tempRoot), []);
});

test("a download reset retries from a clean file and sends only the complete attempt", async (t) => {
  const tempRoot = await tempFixture(t);
  let attempts = 0;
  let retries = 0;
  const prepare = createPreparedPcAudio({ tempRoot, getOpus: async (_, signal, write) => {
    if (++attempts === 1) {
      await write(Readable.from([Buffer.from("partial bytes")]), signal);
      throw Object.assign(new Error("ConnectionResetError(10054)"), { tool: "yt-dlp", code: 1 });
    }
    await write(Readable.from([Buffer.from("complete bytes")]), signal);
  } });
  let sent;
  await prepare(video, t.signal, async (audio) => { sent = await readAudio(audio); }, {
    onDownloadRetry: () => retries++,
  });
  assert.equal(attempts, 2);
  assert.equal(retries, 1);
  assert.equal(sent, "complete bytes");
  assert.deepEqual(await readdir(tempRoot), []);
});

test("skipping during preparation closes the local file and never starts a transfer", async (t) => {
  const tempRoot = await tempFixture(t);
  const controller = new AbortController();
  const writing = Promise.withResolvers();
  const prepare = createPreparedPcAudio({ tempRoot, getOpus: async (_, signal, write) => {
    const stream = new PassThrough();
    stream.write(Buffer.from("partial track"));
    const spooling = write(stream, signal);
    writing.resolve();
    await spooling;
  } });
  const completed = prepare(video, controller.signal, () => assert.fail("Cancelled audio was sent"));
  const stopped = assert.rejects(completed, { name: "AbortError" });
  await Promise.race([writing.promise, completed]);
  controller.abort();
  await stopped;
  assert.deepEqual(await readdir(tempRoot), []);
});

test("the temporary file has a hard size limit even if the source keeps sending data", async (t) => {
  const tempRoot = await tempFixture(t);
  const prepare = createPreparedPcAudio({ tempRoot, byteLimit: 4, getOpus: (_, signal, write) => {
    return write(Readable.from([Buffer.from("1234"), Buffer.from("5")]), signal);
  } });
  await assert.rejects(prepare(video, t.signal, () => assert.fail("Oversized audio was sent")), { code: "limit" });
  assert.deepEqual(await readdir(tempRoot), []);
});
