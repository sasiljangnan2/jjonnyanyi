const { spawn } = require("node:child_process");
const { isAbsolute } = require("node:path");
const { createInterface } = require("node:readline");
const { pipeline } = require("node:stream/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { AudioPlayerStatus, createAudioResource, StreamType } = require("@discordjs/voice");
const { FFmpeg } = require("prism-media");

const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const ytDlpCommand = process.env.YTDLP_PATH?.trim() || "yt-dlp";
const trackTitlePrefix = "__JJONNYANI_SR_TITLE__:";

function normalizeYouTubeUrl(input) {
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }

  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) return null;

  let videoId;
  if (url.hostname === "youtu.be") {
    videoId = url.pathname.match(/^\/([\w-]{11})\/?$/)?.[1];
  } else if (youtubeHosts.has(url.hostname)) {
    videoId = url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/)?.[1];
  }

  return videoId && /^[\w-]{11}$/.test(videoId) ? `https://www.youtube.com/watch?v=${videoId}` : null;
}

class MediaProcessError extends Error {
  constructor(tool, code, detail) {
    super(`${tool} (${code ?? "unknown"}): ${detail}`);
    this.tool = tool;
    this.code = code;
  }
}

function songPlaybackErrorMessage(error) {
  const message = error?.message ?? "";
  if (error?.tool === "sr-pc-worker") {
    switch (error.code) {
      case "config": return "❌ PC 음원 실행기 연결 키가 설정되지 않았다냥.";
      case "offline": return "❌ PC 음원 실행기가 연결되어 있지 않다냥. 실행기를 켜고 다시 신청해라냥.";
      case "busy": return "❌ PC 음원 실행기가 이미 다른 곡을 보내고 있다냥.";
      case "source-limited": return "❌ 유튜브가 PC 음원 실행기의 요청도 제한했다냥. (로그인 확인 또는 429)";
      case "tools": return "❌ PC에서 yt-dlp나 FFmpeg를 실행하지 못했다냥.";
      case "limit": return "❌ PC 음원 실행기의 재생 한도를 넘겼다냥.";
      case "prepare-timeout": return "❌ PC에서 음원을 다 받는 데 너무 오래 걸렸다냥.";
      case "download-reset": return "❌ 유튜브 음원 연결이 중간에 끊겼고, 다시 받아도 실패했다냥.";
      case "temp-storage": return "❌ PC에서 임시 음원 파일을 만들거나 읽지 못했다냥.";
      case "start-timeout": return "❌ PC 음원을 받아 재생을 시작하는 데 너무 오래 걸렸다냥.";
      case "stream-stalled": return "❌ PC에서 보내던 음원이 계속 들어오지 않아 재생을 중단했다냥.";
      default: return "❌ PC에서 이 영상의 음원을 보내지 못했다냥.";
    }
  }
  if (error?.tool === "lavalink") {
    switch (error.code) {
      case "config": return "❌ Lavalink 재생 서버 주소와 비밀번호를 설정해 달라냥.";
      case "auth": return "❌ Lavalink 비밀번호가 맞지 않았다냥.";
      case "offline": return "❌ Lavalink 재생 서버에 연결하지 못했다냥.";
      case "voice":
      case "voice-closed":
      case "voice-left": return "❌ Lavalink가 디코 음성 채널에 연결하지 못했다냥.";
      case "source-limited": return "❌ 유튜브가 Lavalink의 요청을 제한했다냥. (로그인 확인 또는 429)";
      case "no-track": return "❌ 이 영상의 음원을 공개적으로 가져올 수 없었다냥. 다른 공개 영상을 골라라냥.";
      case "start-timeout": return "❌ Lavalink 재생 준비 시간이 너무 오래 걸렸다냥.";
      default: return "❌ Lavalink가 유튜브에서 이 영상의 음원을 재생하지 못했다냥.";
    }
  }
  if (["ENOENT", "EACCES", "EPERM"].includes(error?.code) ||
      /FFmpeg\/avconv not found|python3.*(?:not found|No such file)/i.test(message)) {
    return "❌ 재생 서버에서 yt-dlp나 FFmpeg를 실행할 수 없었다냥.";
  }
  if (error?.tool === "yt-dlp") {
    if (/confirm you.re not a bot|HTTP Error 429|too many requests/i.test(message)) {
      return "❌ 유튜브가 재생 서버의 요청을 제한했다냥. (로그인 확인 또는 429)";
    }
    if (/Video unavailable|private video|age.restricted|confirm your age|members.only/i.test(message)) {
      return "❌ 이 영상의 음원을 공개적으로 가져올 수 없었다냥. 다른 공개 영상을 골라라냥.";
    }
    if (/HTTP Error 403/i.test(message)) {
      return "❌ 유튜브가 이 영상의 음원 요청을 거절했다냥. (403)";
    }
    if (/failed to resolve|network is unreachable|connection timed out|read timed out/i.test(message)) {
      return "❌ 재생 서버에서 유튜브에 연결하지 못했다냥.";
    }
    return "❌ 유튜브에서 이 영상의 음원을 가져오지 못했다냥.";
  }
  if (error?.tool === "ffmpeg") return "❌ 가져온 음원을 디스코드용 소리로 변환하지 못했다냥.";
  if (message.includes("did not start in time")) return "❌ 재생 준비 시간이 너무 오래 걸렸다냥.";
  return "❌ 이 영상의 소리를 재생할 수 없었다냥.";
}

function startMediaProcess(tool, command, args, stdin, signal, onStderrLine) {
  const child = spawn(command, args, { stdio: [stdin, "pipe", "pipe"], windowsHide: true, signal });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  const recordStderr = (chunk) => { stderr = (stderr + chunk).slice(-2000); };
  if (onStderrLine) {
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      if (!onStderrLine(line)) recordStderr(`${line}\n`);
    });
  } else child.stderr.on("data", recordStderr);

  const finished = new Promise((resolve, reject) => {
    child.on("error", (error) => reject(new MediaProcessError(tool, error.code, error.message)));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else {
        const detail = stderr.trim().replace(/(https?:\/\/[^\s'"]+?)\?[^\s'"]+/gi, "$1?[redacted]");
        reject(new MediaProcessError(tool, code, detail));
      }
    });
  });
  return { child, finished };
}

function playResource(player, resource, signal, onPlaying) {
  return new Promise((resolve, reject) => {
    let started = false;
    const startupTimeout = setTimeout(() => finish(new Error("Song playback did not start in time")), 45_000);
    const onAbort = () => finish(signal.reason);
    const onError = (error) => {
      if (error.resource === resource) finish(error);
    };
    const onStateChange = (previous, next) => {
      if (!started && next.status === AudioPlayerStatus.Playing && next.resource === resource) {
        started = true;
        clearTimeout(startupTimeout);
        onPlaying();
      }
      if (next.status === AudioPlayerStatus.Idle && previous.resource === resource) {
        finish(started ? undefined : new Error("Song stream ended before playback started"));
      }
    };

    function finish(error) {
      clearTimeout(startupTimeout);
      signal.removeEventListener("abort", onAbort);
      player.off("stateChange", onStateChange);
      player.off("error", onError);
      if (error) reject(error);
      else resolve();
    }

    player.on("stateChange", onStateChange);
    player.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      signal.throwIfAborted();
      player.play(resource);
    } catch (error) {
      finish(error);
    }
  });
}

function watchOpusBuffer(player, resource, { sourceFinished, onStalled }) {
  const packets = resource.playStream;
  let emptySince;
  let pausedSince;
  const timer = setInterval(() => {
    const { status, resource: current } = player.state;
    if (current !== resource) return;
    const now = performance.now();
    const draining = sourceFinished() || packets.readableEnded || packets.destroyed;

    if (status === AudioPlayerStatus.Paused && pausedSince !== undefined) {
      if (draining || packets.readableLength >= 10) {
        pausedSince = emptySince = undefined;
        player.unpause();
      } else if (now - pausedSince >= 12_000) {
        onStalled();
      }
      return;
    }

    pausedSince = undefined;
    if (status !== AudioPlayerStatus.Playing || draining || packets.readableLength > 0) {
      emptySince = undefined;
      return;
    }
    emptySince ??= now;
    // Pause a temporarily empty stream before the player treats it as ended.
    if (now - emptySince >= 200 && player.pause(true)) pausedSince = now;
  }, 50);
  timer.unref();
  return () => clearInterval(timer);
}

async function playOpusStream(player, stream, signal, onPlaying, buffering) {
  signal.throwIfAborted();
  const resource = createAudioResource(stream, { inputType: StreamType.OggOpus });
  const stopWatching = buffering && watchOpusBuffer(player, resource, buffering);
  try {
    await playResource(player, resource, signal, onPlaying);
  } finally {
    stopWatching?.();
    if (player.state.resource === resource) player.stop(true);
  }
}

async function streamYouTubeOpus(url, sessionSignal, consume, { onTitle } = {}) {
  sessionSignal.throwIfAborted();
  const canonicalUrl = normalizeYouTubeUrl(url);
  if (!canonicalUrl) throw new Error("Expected a YouTube video URL");
  const ffmpeg = FFmpeg.getInfo().command;
  const controller = new AbortController();
  const signal = AbortSignal.any([sessionSignal, controller.signal]);
  try {
    const source = startMediaProcess("yt-dlp", ytDlpCommand, [
      "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-progress",
      "--js-runtimes", `node:${process.execPath}`,
      "--socket-timeout", "12", "--retries", "1", "--fragment-retries", "1",
      ...(isAbsolute(ffmpeg) ? ["--ffmpeg-location", ffmpeg] : []),
      // With --output -, yt-dlp writes the title to stderr and keeps stdout binary.
      ...(onTitle ? ["--print", `before_dl:${trackTitlePrefix}%(title)j`, "--no-simulate"] : []),
      "--format", "bestaudio/best", "--output", "-", "--", canonicalUrl,
    ], "ignore", signal, onTitle && ((line) => {
      if (!line.startsWith(trackTitlePrefix)) return false;
      let title;
      try { title = JSON.parse(line.slice(trackTitlePrefix.length)); } catch { return true; }
      if (typeof title === "string") onTitle(title);
      return true;
    }));
    const encoder = startMediaProcess("ffmpeg", ffmpeg, [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
      "-vn", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-b:a", "96k", "-f", "opus", "pipe:1",
    ], "pipe", signal);

    try {
      await Promise.all([
        source.finished,
        encoder.finished,
        pipeline(source.child.stdout, encoder.child.stdin, { signal }),
        Promise.resolve().then(() => consume(encoder.child.stdout, signal)),
      ]);
    } catch (error) {
      if (error?.tool === "yt-dlp" || signal.aborted) throw error;
      // FFmpeg can see an empty pipe before yt-dlp reports why it closed.
      const primaryError = await Promise.race([
        source.finished.then(() => error, (sourceError) => sourceError),
        delay(500, error, { signal, ref: false }),
      ]);
      throw primaryError;
    }
  } finally {
    controller.abort();
  }
}

function playYouTubeTrack(player, url, signal, onPlaying) {
  let title;
  return streamYouTubeOpus(url, signal, (stream, playbackSignal) => {
    return playOpusStream(player, stream, playbackSignal, () => onPlaying(title));
  }, { onTitle(value) { title = value; } });
}

module.exports = { normalizeYouTubeUrl, playOpusStream, playYouTubeTrack, songPlaybackErrorMessage, streamYouTubeOpus };
