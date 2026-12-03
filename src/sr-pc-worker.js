const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { once } = require("node:events");
const { PassThrough } = require("node:stream");
const WebSocket = require("ws");
const { normalizeYouTubeUrl, playOpusStream, streamYouTubeOpus } = require("./song-requests");

const endpointPath = "/api/sr-pc/v1";
const headerSize = 16;
const chunkSize = 16 * 1024;
// A few seconds of 96 kbps Opus; keep this below the pipe's high-water mark.
const startupBufferBytes = 32 * 1024;
const startupTimeoutMs = 45_000;
const byteLimit = 24 * 1024 * 1024;
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const workerErrors = new Set(["source-limited", "tools", "source-failed"]);

class PcWorkerError extends Error {
  constructor(code) {
    super(`PC audio worker: ${code}`);
    this.name = "PcWorkerError";
    this.tool = "sr-pc-worker";
    this.code = code;
  }
}

function workerEndpoint(origin) {
  let url;
  try { url = new URL(origin); } catch { throw new PcWorkerError("config"); }
  if (url.protocol !== "https:" || !/^[a-z0-9-]+\.up\.railway\.app$/i.test(url.hostname) ||
      url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new PcWorkerError("config");
  }
  url.protocol = "wss:";
  url.pathname = endpointPath;
  return url;
}

function readJson(data) {
  try { return JSON.parse(data.toString()); } catch { return null; }
}

function sendJson(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(value), (error) => { if (error) socket.terminate(); });
  return true;
}

function createPcWorkerRelay(server, rawToken) {
  const token = rawToken?.trim();
  const validToken = tokenPattern.test(token ?? "");
  const expectedAuth = validToken ? createHash("sha256").update(`Bearer ${token}`).digest() : null;
  let worker;
  let active;
  let wsServer;

  function requireWorker() {
    if (!validToken) throw new PcWorkerError("config");
    if (worker?.readyState !== WebSocket.OPEN) throw new PcWorkerError("offline");
  }

  async function play(player, url, sessionSignal, onPlaying) {
    requireWorker();
    sessionSignal.throwIfAborted();
    if (active) throw new PcWorkerError("busy");
    const header = randomBytes(headerSize);
    const job = {
      id: header.toString("hex"), header, socket: worker,
      audio: new PassThrough({ highWaterMark: 64 * 1024 }),
      controller: new AbortController(), received: 0, waitingDrain: false, finished: false,
    };
    active = job;
    const signal = AbortSignal.any([sessionSignal, job.controller.signal]);
    const timer = setTimeout(() => job.controller.abort(new PcWorkerError("limit")), 30 * 60 * 1000);
    const startupTimer = setTimeout(() => job.controller.abort(new PcWorkerError("start-timeout")), startupTimeoutMs);
    timer.unref();
    startupTimer.unref();
    try {
      const canonicalUrl = normalizeYouTubeUrl(url);
      if (!canonicalUrl) throw new PcWorkerError("source-failed");
      if (!sendJson(job.socket, { type: "play", id: job.id, url: canonicalUrl })) throw new PcWorkerError("offline");
      try {
        await once(job.audio, "sr-buffer-ready", { signal });
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
      await playOpusStream(player, job.audio, signal, () => {
        clearTimeout(startupTimer);
        onPlaying();
      }, {
        sourceFinished: () => job.finished,
        onStalled: () => job.controller.abort(new PcWorkerError("stream-stalled")),
      });
      if (!job.finished) throw new PcWorkerError("stream-stalled");
    } finally {
      clearTimeout(timer);
      clearTimeout(startupTimer);
      active = null;
      job.audio.destroy();
      if (!job.finished) sendJson(job.socket, { type: "cancel", id: job.id });
    }
  }

  function onMessage(socket, data, binary) {
    const job = active;
    if (!job || job.socket !== socket || job.finished || job.audio.destroyed || job.controller.signal.aborted) return;
    if (!binary) {
      const message = readJson(data);
      if (message?.id !== job.id) return;
      if (message.type === "end") {
        job.finished = true;
        job.audio.end();
        job.audio.emit("sr-buffer-ready");
      } else if (message.type === "error") {
        job.finished = true;
        job.controller.abort(new PcWorkerError(workerErrors.has(message.code) ? message.code : "source-failed"));
      }
      return;
    }
    if (data.length <= headerSize || !job.header.equals(data.subarray(0, headerSize))) return;
    if (job.waitingDrain) {
      socket.close(1008, "Audio sent before acknowledgement");
      job.controller.abort(new PcWorkerError("source-failed"));
      return;
    }
    const needStartupBuffer = job.received < startupBufferBytes;
    job.received += data.length - headerSize;
    if (job.received > byteLimit) {
      job.controller.abort(new PcWorkerError("limit"));
      return;
    }
    const ack = () => {
      job.waitingDrain = false;
      if (active === job && !job.controller.signal.aborted) sendJson(socket, { type: "ack", id: job.id });
    };
    if (job.audio.write(data.subarray(headerSize))) ack();
    else {
      job.waitingDrain = true;
      job.audio.once("drain", ack);
    }
    if (needStartupBuffer && job.received >= startupBufferBytes) job.audio.emit("sr-buffer-ready");
  }

  function onUpgrade(request, socket, head) {
    socket.on("error", () => {});
    const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (request.url !== endpointPath) return reject("404 Not Found");
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !expectedAuth ||
        !timingSafeEqual(expectedAuth, createHash("sha256").update(authorization).digest())) return reject("401 Unauthorized");
    if (worker && worker.readyState !== WebSocket.CLOSED) return reject("409 Conflict");
    wsServer.handleUpgrade(request, socket, head, (connection) => {
      worker = connection;
      let alive = true;
      const heartbeat = setInterval(() => {
        if (!alive) return connection.terminate();
        alive = false;
        if (connection.readyState === WebSocket.OPEN) connection.ping();
      }, 15_000);
      heartbeat.unref();
      connection.on("pong", () => { alive = true; });
      connection.on("message", (data, binary) => onMessage(connection, data, binary));
      connection.on("error", () => connection.terminate());
      connection.once("close", () => {
        clearInterval(heartbeat);
        if (worker === connection) worker = null;
        if (active?.socket === connection && !active.finished) active.controller.abort(new PcWorkerError("offline"));
      });
    });
  }

  if (validToken) {
    wsServer = new WebSocket.Server({ noServer: true, maxPayload: headerSize + chunkSize, perMessageDeflate: false });
    server.on("upgrade", onUpgrade);
  }
  return {
    play,
    requireWorker,
    close() {
      server.off("upgrade", onUpgrade);
      worker?.terminate();
      wsServer?.close();
    },
  };
}

function sourceErrorCode(error) {
  if (/confirm you.re not a bot|\b429\b|too many requests|requires login/i.test(error?.message ?? "")) return "source-limited";
  if (["ENOENT", "EACCES", "EPERM"].includes(error?.code) || !error?.tool) return "tools";
  return "source-failed";
}

function sendAudioChunk(socket, job, chunk, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new PcWorkerError("offline")), 30_000);
    const finish = (error) => {
      if (job.ack !== finish) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      job.ack = null;
      if (error) reject(error);
      else resolve();
    };
    job.ack = finish;
    signal.addEventListener("abort", onAbort, { once: true });
    socket.send(Buffer.concat([job.header, chunk]), { binary: true }, (error) => {
      if (error) finish(new PcWorkerError("offline"));
    });
  });
}

function runPcWorker({ endpoint, token, signal, onReady = () => {}, getAudio = streamYouTubeOpus }) {
  if (!tokenPattern.test(token ?? "")) throw new PcWorkerError("config");
  signal?.throwIfAborted();
  const socket = new WebSocket(endpoint, {
    headers: { Authorization: `Bearer ${token}` }, followRedirects: false,
    maxPayload: 2048, perMessageDeflate: false, handshakeTimeout: 10_000,
  });

  return new Promise((resolve, reject) => {
    let job;
    let idleTimer;
    let result;
    let failure;
    const onAbort = () => socket.terminate();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("open", () => {
      idleTimer = setTimeout(() => {
        result = "idle";
        socket.close();
      }, 5 * 60 * 1000);
      onReady();
    });
    socket.on("unexpected-response", (_, response) => {
      response.resume();
      failure = new PcWorkerError(response.statusCode === 401 ? "auth" : response.statusCode === 409 ? "busy" : "offline");
      socket.terminate();
    });
    socket.on("error", () => { failure ??= new PcWorkerError("offline"); });
    socket.on("message", (data, binary) => {
      if (binary) return;
      const message = readJson(data);
      if (message?.type === "ack" && job && message.id === job.id) job.ack?.();
      if (message?.type === "cancel" && job && message.id === job.id) job.controller.abort();
      if (message?.type !== "play" || job) return;

      clearTimeout(idleTimer);
      const url = normalizeYouTubeUrl(message.url);
      if (!url || url !== message.url || typeof message.id !== "string" || !/^[0-9a-f]{32}$/.test(message.id)) {
        failure = new PcWorkerError("source-failed");
        socket.close(1008, "Invalid audio request");
        return;
      }
      job = { id: message.id, header: Buffer.from(message.id, "hex"), controller: new AbortController(), ack: null };
      void sendTrack(job, url);
    });
    socket.once("close", () => {
      clearTimeout(idleTimer);
      signal?.removeEventListener("abort", onAbort);
      job?.controller.abort();
      if (result) resolve(result);
      else if (signal?.aborted) resolve("cancelled");
      else reject(failure ?? new PcWorkerError("offline"));
    });

    async function sendTrack(task, url) {
      try {
        await getAudio(url, task.controller.signal, async (media, mediaSignal) => {
          for await (const chunk of media) {
            for (let offset = 0; offset < chunk.length; offset += chunkSize) {
              await sendAudioChunk(socket, task, chunk.subarray(offset, offset + chunkSize), mediaSignal);
            }
          }
        });
        task.controller.signal.throwIfAborted();
        if (sendJson(socket, { type: "end", id: task.id })) result = "sent";
      } catch (error) {
        if (socket.readyState === WebSocket.OPEN) {
          if (task.controller.signal.aborted) result = "cancelled";
          else {
            const code = sourceErrorCode(error);
            sendJson(socket, { type: "error", id: task.id, code });
            failure = new PcWorkerError(code);
          }
        }
      } finally {
        if (socket.readyState === WebSocket.OPEN) socket.close();
      }
    }
  });
}

module.exports = { createPcWorkerRelay, endpointPath, runPcWorker, workerEndpoint };
