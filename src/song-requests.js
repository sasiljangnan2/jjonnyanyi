const { spawn } = require("node:child_process");
const { isAbsolute } = require("node:path");
const { pipeline } = require("node:stream/promises");
const { AudioPlayerStatus, createAudioResource, StreamType } = require("@discordjs/voice");
const { FFmpeg } = require("prism-media");

const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const ytDlpCommand = process.env.YTDLP_PATH?.trim() || "yt-dlp";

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

function startMediaProcess(command, args, stdin, signal) {
  const child = spawn(command, args, { stdio: [stdin, "pipe", "pipe"], windowsHide: true, signal });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });

  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited (${code}): ${stderr.trim()}`));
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

async function playYouTubeTrack(player, url, sessionSignal, onPlaying) {
  sessionSignal.throwIfAborted();
  const ffmpeg = FFmpeg.getInfo().command;
  const controller = new AbortController();
  const signal = AbortSignal.any([sessionSignal, controller.signal]);
  let resource;

  try {
    const source = startMediaProcess(ytDlpCommand, [
      "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-progress",
      "--js-runtimes", `node:${process.execPath}`,
      "--socket-timeout", "12", "--retries", "1", "--fragment-retries", "1",
      ...(isAbsolute(ffmpeg) ? ["--ffmpeg-location", ffmpeg] : []),
      "--format", "bestaudio/best", "--output", "-", "--", url,
    ], "ignore", signal);
    const encoder = startMediaProcess(ffmpeg, [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
      "-vn", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-b:a", "96k", "-f", "opus", "pipe:1",
    ], "pipe", signal);

    async function playEncodedAudio() {
      resource = createAudioResource(encoder.child.stdout, { inputType: StreamType.OggOpus });
      await playResource(player, resource, signal, onPlaying);
    }

    await Promise.all([
      source.finished,
      encoder.finished,
      pipeline(source.child.stdout, encoder.child.stdin, { signal }),
      playEncodedAudio(),
    ]);
  } finally {
    controller.abort();
    if (resource && player.state.resource === resource) player.stop(true);
  }
}

module.exports = { normalizeYouTubeUrl, playYouTubeTrack };
