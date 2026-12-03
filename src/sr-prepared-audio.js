const { createReadStream, createWriteStream } = require("node:fs");
const { mkdtemp, rm, rmdir } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { streamYouTubeOpus } = require("./song-requests");

const maxPcAudioBytes = 24 * 1024 * 1024;
const storageErrors = new Set(["EACCES", "EMFILE", "ENFILE", "ENOENT", "ENOSPC", "EPERM", "EROFS"]);

function prepareError(code, cause) {
  return Object.assign(new Error(`PC audio preparation: ${code}`, { cause }), { tool: "pc-audio", code });
}

function isDownloadReset(error) {
  return error?.tool === "yt-dlp" && /ConnectionResetError|ECONNRESET|\b10054\b|connection reset/i.test(error.message);
}

function waitForClose(stream) {
  return new Promise((resolve) => stream.once("close", resolve));
}

function createPreparedPcAudio({ getOpus = streamYouTubeOpus, tempRoot = tmpdir(),
  byteLimit = maxPcAudioBytes, prepareTimeoutMs = 38_000 } = {}) {
  async function spool(file, url, signal, onTitle) {
    let bytes = 0;
    let writeClosed;
    let fileFailure;
    try {
      await getOpus(url, signal, (stream, mediaSignal) => {
        const bounded = new Transform({
          transform(chunk, _, callback) {
            bytes += chunk.length;
            if (bytes > byteLimit) {
              fileFailure = prepareError("limit");
              callback(fileFailure);
            } else callback(null, chunk);
          },
        });
        const output = createWriteStream(file, { flags: "wx", mode: 0o600 });
        writeClosed = waitForClose(output);
        output.on("error", (error) => {
          if (!error.tool && storageErrors.has(error.code)) fileFailure ??= prepareError("temp-storage", error);
        });
        return pipeline(stream, bounded, output, { signal: mediaSignal });
      }, { onTitle });
      signal.throwIfAborted();
      if (bytes === 0) throw prepareError("source-failed");
      return bytes;
    } catch (error) {
      signal.throwIfAborted();
      throw fileFailure ?? error;
    } finally {
      await writeClosed;
    }
  }

  return async function streamPreparedPcAudio(url, sessionSignal, consume, {
    onTitle, onPrepared = () => {}, onDownloadRetry = () => {}, onCleanupError = () => {},
  } = {}) {
    sessionSignal.throwIfAborted();
    let directory;
    try { directory = await mkdtemp(join(tempRoot, "jjonnyanyi-sr-")); }
    catch (error) { throw prepareError("temp-storage", error); }
    const file = join(directory, "track.opus");

    try {
      const preparing = new AbortController();
      const prepareSignal = AbortSignal.any([sessionSignal, preparing.signal]);
      // Leave time for the existing relay to receive its startup buffer.
      const timer = setTimeout(() => preparing.abort(prepareError("prepare-timeout")), prepareTimeoutMs);
      timer.unref();
      let bytes;
      try {
        try {
          bytes = await spool(file, url, prepareSignal, onTitle);
        } catch (error) {
          prepareSignal.throwIfAborted();
          if (!isDownloadReset(error)) throw error;
          try { await rm(file, { force: true }); }
          catch (removeError) { throw prepareError("temp-storage", removeError); }
          onDownloadRetry();
          bytes = await spool(file, url, prepareSignal, onTitle);
        }
      } finally {
        clearTimeout(timer);
      }

      sessionSignal.throwIfAborted();
      onPrepared(bytes);
      const audio = createReadStream(file, { signal: sessionSignal });
      const readClosed = waitForClose(audio);
      try {
        await consume(audio, sessionSignal);
      } catch (error) {
        if (!error.tool && storageErrors.has(error.code)) throw prepareError("temp-storage", error);
        throw error;
      } finally {
        audio.destroy();
        await readClosed;
      }
    } finally {
      // Remove only this track's file and the directory we created for it.
      try {
        await rm(file, { force: true });
        await rmdir(directory);
      } catch (error) {
        onCleanupError(error.code);
      }
    }
  };
}

const streamPreparedPcAudio = createPreparedPcAudio();

module.exports = { createPreparedPcAudio, isDownloadReset, maxPcAudioBytes, streamPreparedPcAudio };
