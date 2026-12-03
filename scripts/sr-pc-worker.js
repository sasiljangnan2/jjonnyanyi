require("dotenv").config({ quiet: true });

const { spawnSync } = require("node:child_process");
const { FFmpeg } = require("prism-media");
const { runPcWorker, workerEndpoint } = require("../src/sr-pc-worker");
const { songPlaybackErrorMessage } = require("../src/song-requests");

async function main() {
  const endpoint = workerEndpoint(process.env.SR_WORKER_URL);
  const token = process.env.SR_WORKER_TOKEN?.trim();
  const ytDlp = process.env.YTDLP_PATH?.trim() || "yt-dlp";
  if (spawnSync(ytDlp, ["--ignore-config", "--version"], { stdio: "ignore", windowsHide: true, timeout: 8000 }).status !== 0) {
    throw Object.assign(new Error("yt-dlp is not available"), { code: "tools" });
  }
  try { FFmpeg.getInfo(); } catch { throw Object.assign(new Error("FFmpeg is not available"), { code: "tools" }); }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const result = await runPcWorker({ endpoint, token, signal: controller.signal, onReady: () => {
      console.log("쫀냥이와 연결됐어요. 디코 음성방에서 /sr로 곡 하나를 신청하세요. (5분 대기)");
    } });
    if (result === "sent") console.log("음원을 보냈어요. 테스트 실행기를 종료합니다.");
    if (result === "idle") console.log("5분 동안 신청이 없어서 테스트 실행기를 종료합니다.");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch((error) => {
  const message = error.code === "config" ? "SR_WORKER_URL에 Railway 공개 HTTPS 주소를, SR_WORKER_TOKEN에 연결 키를 설정하세요."
    : error.code === "auth" ? "Railway와 PC의 SR_WORKER_TOKEN이 일치하는지 확인하세요."
    : error.code === "offline" ? "쫀냥이에 연결하지 못했어요. Railway 주소와 SR_BACKEND=pc를 확인하세요."
    : songPlaybackErrorMessage({ tool: "sr-pc-worker", code: error.code });
  console.error(message);
  process.exitCode = 1;
});
