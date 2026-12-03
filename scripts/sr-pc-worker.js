require("dotenv").config({ quiet: true });

const { spawnSync } = require("node:child_process");
const { FFmpeg } = require("prism-media");
const { runPersistentPcWorker, workerEndpoint } = require("../src/sr-pc-worker");
const { songPlaybackErrorMessage } = require("../src/song-requests");

const clock = new Intl.DateTimeFormat("ko-KR", { timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Seoul" });
const trackLabels = { loading: "PC에 받는 중", prepared: "받기 완료", sending: "전송 중", sent: "전송 완료",
  "download-retry": "다시 받는 중", "cleanup-warning": "정리 실패", cancelled: "중지됨", failed: "오류" };

function printStatus(label, message, isError = false) {
  (isError ? console.error : console.log)(`[${clock.format(Date.now())}] [${label}] ${message}`);
}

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
    printStatus("연결 중", "쫀냥이에 연결하는 중이에요.");
    await runPersistentPcWorker({
      endpoint, token, signal: controller.signal,
      onReady() {
        printStatus("대기 중", "쫀냥이와 연결됐어요. 창을 닫을 때까지 /sr 신청을 기다려요.");
      },
      onTrackStatus({ status, title, url, code }) {
        const song = title || url;
        if (status === "failed") {
          const message = code === "offline" ? "연결이 끊겨 음원 전송이 중단됐어요."
            : songPlaybackErrorMessage({ tool: "sr-pc-worker", code });
          printStatus(trackLabels[status], `${song} · ${message}`, true);
        } else printStatus(trackLabels[status], song);
        if (status === "sent" || status === "cancelled" || (status === "failed" && code !== "offline")) {
          printStatus("대기 중", "다음 /sr 신청을 기다려요.");
        }
      },
      onRetry(delayMs) {
        printStatus("재연결 대기", `${delayMs / 1000}초 뒤에 다시 연결해 볼게요.`);
      },
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

main().catch((error) => {
  const message = error.code === "config" ? "SR_WORKER_URL에 Railway 공개 HTTPS 주소를, SR_WORKER_TOKEN에 연결 키를 설정하세요."
    : error.code === "auth" ? "Railway와 PC의 SR_WORKER_TOKEN이 일치하는지 확인하세요."
    : error.code === "busy" ? "다른 PC 실행기가 이미 연결돼 있어요. 기존 실행기를 닫고 다시 켜세요."
    : songPlaybackErrorMessage({ tool: "sr-pc-worker", code: error.code });
  printStatus("오류", message, true);
  process.exitCode = 1;
});
