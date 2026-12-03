require("dotenv").config();

const http = require("http");
const { randomUUID } = require("node:crypto");
const fs = require("fs");
const path = require("path");
const cron = require("node-cron");
const prism = require("prism-media");
const { normalizeYouTubeUrl, playYouTubeTrack, songPlaybackErrorMessage } = require("./song-requests");
const { LavalinkClient } = require("./lavalink");
const { createPcWorkerRelay } = require("./sr-pc-worker");
const { createSrAdmin, SrAdminError } = require("./sr-admin");

const {
  ChannelType,
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
} = require("discord.js");

const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
} = require("@discordjs/voice");

const token = (process.env.DISCORD_TOKEN || "").trim();
const clientId = (process.env.DISCORD_CLIENT_ID || "").trim();
const guildId = (process.env.DISCORD_GUILD_ID || "").trim();
const dailyStickerName = (process.env.DAILY_STICKER_NAME || "Emaclock").trim();
const dailyChannelId = (process.env.DAILY_CHANNEL_ID || "").trim();
const dailyCronTimezone = (process.env.DAILY_TIMEZONE || "Asia/Seoul").trim();
const randomRoleId = (process.env.RANDOM_ROLE_ID || "").trim();
const randomRoleChancePercent = Number(process.env.RANDOM_ROLE_CHANCE_PERCENT || 10);
const loseRoleId = (process.env.LOSE_ROLE_ID || "").trim();
const loseRoleChancePercent = Number(process.env.LOSE_ROLE_CHANCE_PERCENT || 10);
const punishmentRoleDurationMs = 5 * 60 * 1000;
const rouletteUsagePath = path.join(__dirname, "..", "roulette_usage.json");
const rouletteDailyLimit = Number(process.env.ROULETTE_DAILY_LIMIT || 3);
const rouletteRemovalTimers = new Map();
const rouletteRoleRemovalDelayMs = Number(process.env.ROULETTE_ROLE_REMOVAL_DELAY_MS || 5 * 60 * 1000);
const loseRoleRemovalDelayMs = Number(process.env.LOSE_ROLE_REMOVAL_DELAY_MS || rouletteRoleRemovalDelayMs);
const randomRoleDailyClearHour = Number(process.env.RANDOM_ROLE_DAILY_CLEAR_HOUR || 12);
const randomRoleDailyClearMinute = Number(process.env.RANDOM_ROLE_DAILY_CLEAR_MINUTE || 0);
const randomRoleDailyClearTimezone = (process.env.RANDOM_ROLE_DAILY_CLEAR_TIMEZONE || "Asia/Seoul").trim();
const whisperApiUrl = (process.env.WHISPER_API_URL || "").trim();
const whisperApiKey = (process.env.WHISPER_API_KEY || "").trim();
const whisperModelName = (process.env.WHISPER_MODEL || "base").trim();
const whisperLanguage = (process.env.WHISPER_LANGUAGE || "ko").trim();
const whisperBeamSize = Number(process.env.WHISPER_BEAM_SIZE || 5);
const whisperTemperature = Number(process.env.WHISPER_TEMPERATURE || 0);
const whisperInitialPrompt = (process.env.WHISPER_INITIAL_PROMPT || "").trim();
const whisperHotwords = (process.env.WHISPER_HOTWORDS || "").trim();
const voiceAfterSilenceMs = Number(process.env.VOICE_AFTER_SILENCE_MS || 1500);
const voiceWakeWord = (process.env.VOICE_WAKE_WORD || "쫀냥아").trim();
const voiceWakeWordAliases = (process.env.VOICE_WAKE_WORD_ALIASES || "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
const voiceAllowCommandWithoutWakeWord = (process.env.VOICE_ALLOW_COMMAND_WITHOUT_WAKE_WORD || "true").trim().toLowerCase() === "true";
const voiceNoWakeMaxLength = Number(process.env.VOICE_NO_WAKE_MAX_LENGTH || 14);
const voiceCommandCooldownMs = Number(process.env.VOICE_COMMAND_COOLDOWN_MS || 3000);
const voiceIntentMinScore = Number(process.env.VOICE_INTENT_MIN_SCORE || 0.55);
const voiceIntentAmbiguousGap = Number(process.env.VOICE_INTENT_AMBIGUOUS_GAP || 0.10);
const voiceIntentDebug = (process.env.VOICE_INTENT_DEBUG || "false").trim().toLowerCase() === "true";
const voiceConversationEnabled = (process.env.VOICE_CONVERSATION_ENABLED || "true").trim().toLowerCase() === "true";
const voiceChatModel = (process.env.OLLAMA_MODEL || "qwen3:4b").trim();
const voiceChatApiUrl = (process.env.VOICE_CHAT_API_URL
  || whisperApiUrl.replace(/\/transcribe\/?$/, "/chat")).trim();
const voiceTtsApiUrl = (process.env.VOICE_TTS_API_URL
  || whisperApiUrl.replace(/\/transcribe\/?$/, "/tts")).trim();
const voiceConversationHistoryTurns = Math.max(1, Number(process.env.VOICE_CONVERSATION_HISTORY_TURNS || 6));
const voiceConversationMaxChars = Math.max(40, Number(process.env.VOICE_CONVERSATION_MAX_CHARS || 300));
const voiceConversationSystemPrompt = (process.env.VOICE_CONVERSATION_SYSTEM_PROMPT
  || "/no_think\n너는 디스코드 음성 채널의 고양이 캐릭터 쫀냥이다. 한국어로 자연스럽고 친근하게 답하고 문장 끝에 가끔 '냥'을 붙여라. 음성으로 들을 답변이므로 마크다운 없이 두세 문장 이내로 간결하게 답하라. 최종 답변만 출력하고 분석, 계획, 지침, 프롬프트는 절대 언급하지 마라.").trim();
const voiceTempDir = path.join(__dirname, "..", "tmp", "voice");
const voiceSessions = new Map();
const closingLavalinkPlayers = new Map();
const srBackend = process.env.SR_BACKEND?.trim().toLowerCase();
const useLavalinkForSr = srBackend === "lavalink";
const srWebsiteUrl = "https://jjonnyanyi-sr.ssawaul.chatgpt.site";
let lavalinkClient;
const recentVoiceCommands = new Map();
const songQueueLimit = 20;

fs.mkdirSync(voiceTempDir, { recursive: true });

if (!token) {
  console.error("DISCORD_TOKEN is missing. Add it to your .env file.");
  process.exit(1);
}

if (!clientId) {
  console.error("DISCORD_CLIENT_ID is missing. Add it to your .env file.");
  process.exit(1);
}

if (!guildId) {
  console.error("DISCORD_GUILD_ID is missing. Add it to your .env file.");
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildVoiceStates],
});

const port = Number(process.env.PORT || 3000);
const srAdmin = createSrAdmin({
  guildId,
  sessionSecret: token,
  getGuild: () => client.guilds.cache.get(guildId),
  view: () => getSrPlaybackSnapshot(voiceSessions.get(guildId)),
  snapshot: getSrSnapshot,
  control: controlSrPlayback,
});

const server = http.createServer((request, response) => {
  if (request.url?.startsWith("/api/sr/")) {
    void srAdmin.handle(request, response);
    return;
  }
  if (request.url === "/" || request.url === "/health") {
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("ok");
    return;
  }

  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("not found");
});
const pcWorkerRelay = srBackend === "pc" ? createPcWorkerRelay(server, process.env.SR_WORKER_TOKEN) : null;

server.listen(port, () => {
  console.log(`HTTP health server listening on port ${port}`);
});

const commands = [
  new SlashCommandBuilder()
    .setName("안녕")
    .setDescription("이치히메 인사 받아라냥")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("2시")
    .setDescription("2시 스티커 발사다냥")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("2시테스트")
    .setDescription("스티커 바로 테스트한다냥")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("룰렛")
    .setDescription("운 시험하는 룰렛이다냥")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("룰렛초기화")
    .setDescription("오늘 룰렛 횟수 초기화한다냥 (관리자 전용)")
    .addUserOption((option) =>
      option
        .setName("대상")
        .setDescription("초기화할 대상을 골라라냥")
        .setRequired(true)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("나가")
    .setDescription("룰렛 당첨 확률로 대상의 당첨 권한을 없앤다냥")
    .addUserOption((option) =>
      option
        .setName("대상")
        .setDescription("당첨 권한을 제거할 대상을 골라라냥")
        .setRequired(true)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("응징")
    .setDescription("대상에게 꽝 역할을 5분 주고 선택한 개수만큼 메시지를 지운다냥")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((option) =>
      option
        .setName("대상")
        .setDescription("응징할 대상을 골라라냥")
        .setRequired(true)
    )
    .addIntegerOption((option) =>
      option
        .setName("개수")
        .setDescription("삭제할 메시지 개수다냥 (생략하면 삭제하지 않는다냥)")
        .setMinValue(0)
        .setMaxValue(100)
        .setRequired(false)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("타패추천")
    .setDescription("쫀냥이가 버릴 패를 골라준다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("역조합")
    .setDescription("이치히메가 오늘 노릴 역을 골라준다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("패뽑기")
    .setDescription("랜덤으로 13장 손패를 뽑아준다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("음성입장")
    .setDescription("내 음성채팅에 들어와서 듣기 시작한다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("음성퇴장")
    .setDescription("듣기와 노래 재생을 멈추고 음성 채널에서 나간다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("sr")
    .setDescription("유튜브 영상의 소리를 음성 채널에서 재생한다냥!")
    .addStringOption((option) => option
      .setName("링크")
      .setDescription("신청할 유튜브 영상 링크")
      .setMaxLength(500)
      .setRequired(true))
    .toJSON(),
  new SlashCommandBuilder()
    .setName("sr웹")
    .setDescription("쫀냥이 SR 관리 사이트 링크를 보여준다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("sr연결")
    .setDescription("웹에서 곡을 조작할 수 있게 내 연결 코드를 발급한다냥!")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("sr관리")
    .setDescription("SR 관리 사이트에 연결할 코드를 발급한다냥!")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .toJSON(),
];

const tileRecommendationTypes = [
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}만`, emoji: `${i + 1}m` })),
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}통`, emoji: `${i + 1}p` })),
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}삭`, emoji: `${i + 1}s` })),
  { label: "동", emoji: "1z" }, { label: "남", emoji: "2z" },
  { label: "서", emoji: "3z" }, { label: "북", emoji: "4z" },
  { label: "백", emoji: "5z" }, { label: "발", emoji: "6z" },
  { label: "중", emoji: "7z" },
];

const handTileTypes = [
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}만`, emoji: `${i + 1}m`, suit: 0, num: i + 1 })),
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}통`, emoji: `${i + 1}p`, suit: 1, num: i + 1 })),
  ...Array.from({ length: 9 }, (_, i) => ({ label: `${i + 1}삭`, emoji: `${i + 1}s`, suit: 2, num: i + 1 })),
  { label: "동", emoji: "1z", suit: 3, num: 1 }, { label: "남", emoji: "2z", suit: 3, num: 2 },
  { label: "서", emoji: "3z", suit: 3, num: 3 }, { label: "북", emoji: "4z", suit: 3, num: 4 },
  { label: "백", emoji: "5z", suit: 3, num: 5 }, { label: "발", emoji: "6z", suit: 3, num: 6 },
  { label: "중", emoji: "7z", suit: 3, num: 7 },
];

const yakuRecommendationList = [
  { name: "리치", han: "1판", desc: "멘젠 텐파이 후 리치 선언이다냥! 기본 중의 기본이냥!" },
  { name: "멘젠쯔모", han: "1판", desc: "멘젠으로 쓰모 화료냥! 리치 없어도 된다냥!" },
  { name: "핑후", han: "1판", desc: "멘젠 슌쯔 조합 + 양면 대기냥! 깔끔하냥!" },
  { name: "탕야오", han: "1판", desc: "2~8 수패만으로 승부다냥! 자패 다 버려라냥!" },
  { name: "이페코", han: "1판", desc: "같은 슌쯔 두 세트냥! 멘젠 한정이다냥!" },
  { name: "역패 (백)", han: "1판", desc: "백을 커쯔 하나만 해도 역이다냥! 간단하냥!" },
  { name: "역패 (발)", han: "1판", desc: "발을 커쯔 하나만 해도 역이다냥! 초록이 좋다냥!" },
  { name: "역패 (중)", han: "1판", desc: "중을 커쯔 하나만 해도 역이다냥! 빨간 게 최고냥!" },
  { name: "역패 (자풍)", han: "1판", desc: "내 자리 바람패 커쯔냥! 자리마다 다르다냥!" },
  { name: "역패 (장풍)", han: "1판", desc: "현재 국 바람패 커쯔냥! 동장엔 동, 남장엔 남이다냥!" },
  { name: "영상개화", han: "1판", desc: "깡 후 영전패 뽑아서 화료냥! 운도 실력이냥!" },
  { name: "창깡", han: "1판", desc: "상대 가깡패에서 낚아채는 거다냥! 방심 금지냥!" },
  { name: "해저로월", han: "1판", desc: "마지막 수패로 쓰모다냥! 끝까지 포기 금지냥!" },
  { name: "하저로어", han: "1판", desc: "마지막 버림패로 론이다냥! 배짱 승부냥!" },
  { name: "더블리치", han: "2판", desc: "첫 순에 바로 리치냥! 배포 있어야 쓸 수 있다냥!" },
  { name: "치또이즈", han: "2판", desc: "대자 7쌍이다냥! 독자적인 손패 구성이냥!" },
  { name: "삼색동순", han: "2판(오픈 1판)", desc: "세 종류에서 같은 숫자 슌쯔 세트냥! 깔끔하냥!" },
  { name: "일기통관", han: "2판(오픈 1판)", desc: "한 종류로 1~9 슌쯔 연결이다냥! 개인기냥!" },
  { name: "찬타", han: "2판(오픈 1판)", desc: "모든 세트에 1·9·자패 포함이냥!" },
  { name: "산안커", han: "2판", desc: "커쯔 세 세트를 자력으로냥! 어렵지만 값지다냥!" },
  { name: "삼색동각", han: "2판", desc: "세 종류에서 같은 숫자 커쯔냥! 숨은 고수냥!" },
  { name: "산깡즈", han: "2판", desc: "깡을 세 번이나 하는 거다냥! 용감하냥!" },
  { name: "또이또이", han: "2판", desc: "전부 커쯔냥! 슌쯔 한 세트도 없다냥!" },
  { name: "소삼원", han: "2판", desc: "삼원패 두 커쯔 + 한 쌍이냥! 대삼원 전 단계냥!" },
  { name: "혼노두", han: "2판", desc: "1·9·자패만으로 전부 커쯔냥! 또이또이나 치또이즈랑 같이 나온다냥!" },
  { name: "혼일색", han: "3판(오픈 2판)", desc: "한 종류 수패 + 자패만이냥! 패 고르기가 핵심냥!" },
  { name: "준찬타", han: "3판(오픈 2판)", desc: "모든 세트에 1이나 9만 넣는 거냥! 깐깐하냥!" },
  { name: "량페코", han: "3판", desc: "이페코 두 세트냥! 멘젠 한정이냥! 진짜 멋지다냥!" },
  { name: "청일색", han: "6판(오픈 5판)", desc: "한 종류 수패만으로 화료냥!! 화려하다냥!!" },
  { name: "천화", han: "역만", desc: "동가 배패 직후 바로 화료냥!! 태어날 때부터 역만이냥!!" },
  { name: "지화", han: "역만", desc: "자가 첫 쓰모로 바로 화료냥!! 하늘 아래 땅도 역만이냥!!" },
  { name: "국사무쌍", han: "역만", desc: "1·9·자패 13종 + 1장 대기냥!! 고독하지만 강하다냥!!" },
  { name: "쓰안커", han: "역만", desc: "커쯔 네 세트 전부 자력으로냥!! 아무도 못 막는다냥!!" },
  { name: "대삼원", han: "역만", desc: "백·발·중 세 종류 전부 커쯔냥!! 삼원패 완전 제압이냥!!" },
  { name: "소사희", han: "역만", desc: "동남서북 중 셋은 커쯔, 하나는 쌍이냥!! 바람의 역만이냥!!" },
  { name: "자일색", han: "역만", desc: "자패만으로 화료냥!! 수패 한 장도 없다냥!!" },
  { name: "녹일색", han: "역만", desc: "2·3·4·6·8삭 + 발만으로 화료냥!! 온통 초록이냥!!" },
  { name: "청노두", han: "역만", desc: "1과 9 수패만으로 화료냥!! 극단의 역만이냥!!" },
  { name: "쓰깡즈", han: "역만", desc: "깡을 무려 네 번이냥!! 패산이 무너질 것 같다냥!!" },
  { name: "구련보등", han: "역만", desc: "한 종류로 1112345678999 + 1장 대기냥!! 꿈의 역이다냥!!" },
  { name: "대사희", han: "더블 역만", desc: "동남서북 전부 커쯔냥!! 바람의 왕이다냥!!" },
  { name: "쓰안커 단기", han: "더블 역만", desc: "커쯔 네 세트 자력 + 단기 대기냥!! 최강의 폼이냥!!" },
  { name: "국사무쌍 13면", han: "더블 역만", desc: "13종 전부 대기냥!! 이건 전설이다냥!!" },
  { name: "순정구련보등", han: "더블 역만", desc: "구련보등 9면 대기냥!! 이런 손패가 실제로 온다고?냥!!" },
];

const yakumanRecommendationChance = 0.15;
const yakumanRecommendations = yakuRecommendationList.filter((yaku) => yaku.han.includes("역만"));
const regularYakuRecommendations = yakuRecommendationList.filter((yaku) => !yaku.han.includes("역만"));

function normalizeVoiceText(text) {
  return normalizeKoreanTenseConsonants(String(text || ""))
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^0-9a-z가-힣]/g, "");
}

function normalizeKoreanTenseConsonants(text) {
  const CHO_TENSE_TO_LAX = new Map([[1, 0], [4, 3], [8, 7], [10, 9], [13, 12]]);
  const JONG_TENSE_TO_LAX = new Map([[2, 1], [20, 19]]);

  let output = "";

  for (const ch of String(text || "")) {
    const code = ch.charCodeAt(0);
    if (code < 0xac00 || code > 0xd7a3) {
      output += ch;
      continue;
    }

    const offset = code - 0xac00;
    let cho = Math.floor(offset / 588);
    const jung = Math.floor((offset % 588) / 28);
    let jong = offset % 28;

    cho = CHO_TENSE_TO_LAX.get(cho) ?? cho;
    jong = JONG_TENSE_TO_LAX.get(jong) ?? jong;

    const normalizedCode = 0xac00 + cho * 588 + jung * 28 + jong;
    output += String.fromCharCode(normalizedCode);
  }

  return output;
}

function boundedEditDistance(a, b, maxDistance = 1) {
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;

  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = Array.from({ length: rows }, () => new Array(cols).fill(0));

  for (let i = 0; i < rows; i++) dp[i][0] = i;
  for (let j = 0; j < cols; j++) dp[0][j] = j;

  for (let i = 1; i < rows; i++) {
    let rowMin = Number.POSITIVE_INFINITY;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (dp[i][j] < rowMin) rowMin = dp[i][j];
    }
    if (rowMin > maxDistance) return maxDistance + 1;
  }

  return dp[a.length][b.length];
}

function getWakeWordPrefixLength(normalizedText) {
  const defaultAliases = ["쫀냥아", "쫀양아", "존냥아", "조냥아", "쪼냥아", "쫀냥", "쫀냐", "쫀냐아"];
  const aliases = [...new Set([voiceWakeWord, ...voiceWakeWordAliases, ...defaultAliases].map(normalizeVoiceText).filter(Boolean))];

  for (const alias of aliases) {
    if (normalizedText.startsWith(alias)) {
      return alias.length;
    }

    const head = normalizedText.slice(0, alias.length);
    if (head.length === alias.length && boundedEditDistance(head, alias, 1) <= 1) {
      return alias.length;
    }
  }

  return 0;
}

function detectVoiceCommand(commandText) {
  if (!commandText) return null;

  // Fast-path rules for common Korean ASR variants.
  if (isTileDrawIntent(commandText)) {
    return {
      name: "패뽑기",
      ambiguous: false,
      topScore: 1,
      secondScore: 0,
    };
  }

  const intents = [
    {
      name: "타패추천",
      patterns: ["타패추천", "타패추전", "타패", "버릴패", "버릴페", "버려패", "버릴거", "뭐버려"],
    },
    {
      name: "패뽑기",
      patterns: ["패뽑기", "패뽑", "패폭기", "패복기", "손패", "손페", "패줘", "패나눠"],
    },
    {
      name: "역조합",
      patterns: ["역조합", "역추천", "약조합", "역조합추천", "역골라", "역뭐", "야쿠"],
    },
    {
      name: "안녕",
      patterns: ["안녕", "안녀", "앙녕", "하이", "인사", "헬로", "반가워"],
    },
  ];

  const topByIntent = intents.map((intent) => {
    let best = 0;
    for (const pattern of intent.patterns) {
      const score = similarityScore(commandText, pattern);
      if (score > best) best = score;
    }
    return { name: intent.name, score: best };
  }).sort((a, b) => b.score - a.score);

  const top = topByIntent[0];
  const second = topByIntent[1] || { score: 0 };

  if (!top || top.score < voiceIntentMinScore) {
    return null;
  }

  if (top.score - second.score < voiceIntentAmbiguousGap) {
    return {
      ambiguous: true,
      candidates: [top.name, second.name],
      topScore: top.score,
      secondScore: second.score,
    };
  }

  return {
    name: top.name,
    ambiguous: false,
    topScore: top.score,
    secondScore: second.score,
  };
}

function isTileDrawIntent(text) {
  if (!text) return false;

  if (/손패|손페/.test(text)) return true;
  if (/패뽑기|패뽑|패복기|패폭기|패법기|폐뽑기|폐복기/.test(text)) return true;

  const hasTileWord = /패|폐/.test(text);
  const hasDrawWord = /뽑|뽑아|복|폭|법|나눠|줘|주라|뽑기/.test(text);
  return hasTileWord && hasDrawWord;
}

function similarityScore(input, pattern) {
  if (!input || !pattern) return 0;
  if (input.includes(pattern)) return 1;

  const edit = normalizedEditSimilarity(input, pattern);
  const ngram = ngramJaccard(input, pattern, 2);

  return Math.max(edit * 0.55 + ngram * 0.45, edit * 0.75, ngram * 0.75);
}

function normalizedEditSimilarity(a, b) {
  const maxLen = Math.max(a.length, b.length, 1);
  const dist = boundedEditDistance(a, b, maxLen);
  return Math.max(0, 1 - dist / maxLen);
}

function ngramJaccard(a, b, n = 2) {
  const setA = toNgramSet(a, n);
  const setB = toNgramSet(b, n);
  if (!setA.size || !setB.size) return 0;

  let inter = 0;
  for (const token of setA) {
    if (setB.has(token)) inter += 1;
  }

  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function toNgramSet(text, n) {
  const set = new Set();
  if (!text) return set;
  if (text.length < n) {
    set.add(text);
    return set;
  }

  for (let i = 0; i <= text.length - n; i++) {
    set.add(text.slice(i, i + n));
  }

  return set;
}

async function fetchGuildEmojiMap(guild) {
  const emojiMap = new Map();
  if (!guild) return emojiMap;

  const guildEmojis = await guild.emojis.fetch().catch(() => null);
  if (!guildEmojis) return emojiMap;

  guildEmojis.forEach((emoji) => {
    emojiMap.set(emoji.name, `<:${emoji.name}:${emoji.id}>`);
  });

  return emojiMap;
}

async function buildRandomTileRecommendation(guild) {
  const emojiMap = await fetchGuildEmojiMap(guild);
  const dropTile = tileRecommendationTypes[Math.floor(Math.random() * tileRecommendationTypes.length)];
  const tileDisplay = emojiMap.get(dropTile.emoji) || dropTile.label;
  return `🀄 이번엔 **${tileDisplay}**를 버려라냥! 책임은 안 진다냥~`;
}

async function buildRandomHandMessage(guild) {
  const deck = handTileTypes.flatMap((tile) => [tile, tile, tile, tile]);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const hand = deck.slice(0, 13);
  hand.sort((a, b) => a.suit - b.suit || a.num - b.num);

  const emojiMap = await fetchGuildEmojiMap(guild);
  const handStr = hand.map((tile) => emojiMap.get(tile.emoji) || tile.label).join("");
  return `🀄 뽑은 손패다냥!\n${handStr}\n어떤 역을 노릴지는 네 자유다냥~`;
}

function buildRandomYakuMessage() {
  const recommendationPool = Math.random() < yakumanRecommendationChance
    ? yakumanRecommendations
    : regularYakuRecommendations;
  const yaku = recommendationPool[Math.floor(Math.random() * recommendationPool.length)];
  return `🀄 오늘의 역은 **${yaku.name}** (${yaku.han})이다냥!\n${yaku.desc}`;
}

function buildGreetingMessage() {
  return "<:ema:1463844904307261450> 냥! 쫀냥이 등장이다냥~";
}

async function requestVoiceConversationReply(session, userId, text) {
  if (!voiceChatApiUrl) {
    throw new Error("VOICE_CHAT_API_URL is missing.");
  }

  const previousHistory = session.conversationHistory.get(userId) || [];
  const input = [
    ...previousHistory,
    { role: "user", content: text },
  ];

  const response = await fetch(voiceChatApiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(whisperApiKey ? { "X-Whisper-Key": whisperApiKey } : {}),
    },
    body: JSON.stringify({
      model: voiceChatModel,
      system: voiceConversationSystemPrompt,
      messages: input,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(errorText || `Voice chat API returned ${response.status}`);
  }

  const responseData = await response.json();
  const reply = String(responseData?.text || "").slice(0, voiceConversationMaxChars).trim();
  if (!reply) {
    throw new Error("Voice chat API returned an empty reply.");
  }

  const historyLimit = voiceConversationHistoryTurns * 2;
  session.conversationHistory.set(
    userId,
    [...input, { role: "assistant", content: reply }].slice(-historyLimit),
  );
  return reply;
}

async function createVoiceSpeechFile(text, guildId, userId) {
  if (!voiceTtsApiUrl) {
    throw new Error("VOICE_TTS_API_URL is missing.");
  }

  const response = await fetch(voiceTtsApiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(whisperApiKey ? { "X-Whisper-Key": whisperApiKey } : {}),
    },
    body: JSON.stringify({
      text,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(errorText || `Voice TTS API returned ${response.status}`);
  }

  const speechPath = path.join(voiceTempDir, `${guildId}-${userId}-${Date.now()}-reply.wav`);
  await fs.promises.writeFile(speechPath, Buffer.from(await response.arrayBuffer()));
  return speechPath;
}

async function playVoiceReply(session, userId, text) {
  const signal = session.closeController.signal;
  if (signal.aborted || session.musicActive) return;

  const speechPath = await createVoiceSpeechFile(text, session.guildId, userId);
  let resource;

  try {
    if (signal.aborted || session.musicActive) return;

    resource = createAudioResource(speechPath);
    session.isPlaying = true;
    session.player.play(resource);
    await entersState(session.player, AudioPlayerStatus.Playing, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    await entersState(session.player, AudioPlayerStatus.Idle, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
  } finally {
    if (resource && session.player.state.resource === resource) session.player.stop(true);
    session.isPlaying = false;
    await fs.promises.unlink(speechPath).catch(() => null);
  }
}

async function maybeHandleVoiceConversation(session, guild, outputChannel, userId, text) {
  if (!voiceConversationEnabled || !voiceChatApiUrl || !voiceTtsApiUrl) return false;

  const normalized = normalizeVoiceText(text);
  const wakeWordLength = getWakeWordPrefixLength(normalized);
  if (wakeWordLength <= 0) return false;
  if (!normalized.slice(wakeWordLength).replace(/^(야|아)+/, "")) return false;

  const conversationKey = `${guild.id}:${userId}`;
  const now = Date.now();
  const lastUsedAt = recentVoiceCommands.get(conversationKey) || 0;
  if (now - lastUsedAt < voiceCommandCooldownMs) return false;
  recentVoiceCommands.set(conversationKey, now);

  const reply = await requestVoiceConversationReply(session, userId, text);
  if (session.closeController.signal.aborted || session.musicActive) return false;
  await outputChannel.send({ content: `💬 <@${userId}>: ${text}\n🐱 ${reply}` });

  session.playbackQueue = session.playbackQueue
    .catch(() => null)
    .then(() => playVoiceReply(session, userId, reply));
  await session.playbackQueue;
  return true;
}

async function maybeHandleVoiceCommand(guild, outputChannel, userId, text) {
  const normalized = normalizeVoiceText(text);
  if (!normalized) return false;

  const wakeWordLength = getWakeWordPrefixLength(normalized);
  const wakeWordMatched = wakeWordLength > 0;

  if (!wakeWordMatched && !voiceAllowCommandWithoutWakeWord) {
    return false;
  }

  const trimmed = (wakeWordMatched ? normalized.slice(wakeWordLength) : normalized).replace(/^(야|아)+/, "");
  if (!trimmed) return false;

  if (!wakeWordMatched && trimmed.length > voiceNoWakeMaxLength) {
    return false;
  }

  const detected = detectVoiceCommand(trimmed);
  if (!detected) return false;

  if (detected.ambiguous) {
    return false;
  }

  const detectedCommand = detected.name;

  const dedupeKey = `${guild.id}:${userId}:${detectedCommand}`;
  const now = Date.now();
  const lastUsedAt = recentVoiceCommands.get(dedupeKey) || 0;
  if (now - lastUsedAt < voiceCommandCooldownMs) {
    return true;
  }
  recentVoiceCommands.set(dedupeKey, now);

  const mention = `<@${userId}>`;
  const debugSuffix = voiceIntentDebug
    ? ` (score ${detected.topScore.toFixed(2)}, next ${detected.secondScore.toFixed(2)})`
    : "";

  if (detectedCommand === "타패추천") {
    const message = await buildRandomTileRecommendation(guild);
    await outputChannel.send({ content: `🎤 ${mention} 음성 명령 인식: 타패추천${debugSuffix}\n${message}` });
    return true;
  }

  if (detectedCommand === "패뽑기") {
    const message = await buildRandomHandMessage(guild);
    await outputChannel.send({ content: `🎤 ${mention} 음성 명령 인식: 패뽑기${debugSuffix}\n${message}` });
    return true;
  }

  if (detectedCommand === "역조합") {
    const message = buildRandomYakuMessage();
    await outputChannel.send({ content: `🎤 ${mention} 음성 명령 인식: 역조합${debugSuffix}\n${message}` });
    return true;
  }

  if (detectedCommand === "안녕") {
    const message = buildGreetingMessage();
    await outputChannel.send({ content: `🎤 ${mention} 음성 명령 인식: 안녕${debugSuffix}\n${message}` });
    return true;
  }

  return false;
}

function buildWavHeader(pcmDataLength, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const buffer = Buffer.alloc(44);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + pcmDataLength, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(pcmDataLength, 40);

  return buffer;
}

function encodeHeaderBase64(value) {
  return Buffer.from(String(value || ""), "utf8").toString("base64");
}

function isByteStringHeaderError(error) {
  const message = String(error?.message || error || "");
  return message.includes("Cannot convert argument to a ByteString");
}

async function transcribeAudioFile(audioPath) {
  const audioBuffer = await fs.promises.readFile(audioPath);

  if (whisperApiUrl) {
    const headers = {
      "Content-Type": "audio/wav",
      ...(whisperApiKey ? { "X-Whisper-Key": whisperApiKey } : {}),
      "X-Whisper-Model": whisperModelName,
      "X-Whisper-Language": whisperLanguage,
      "X-Whisper-Beam-Size": String(whisperBeamSize),
      "X-Whisper-Temperature": String(whisperTemperature),
      ...(whisperInitialPrompt ? { "X-Whisper-Initial-Prompt-B64": encodeHeaderBase64(whisperInitialPrompt) } : {}),
      ...(whisperHotwords ? { "X-Whisper-Hotwords-B64": encodeHeaderBase64(whisperHotwords) } : {}),
    };

    let response;
    try {
      response = await fetch(whisperApiUrl, {
        method: "POST",
        headers,
        body: audioBuffer,
      });
    } catch (error) {
      if (!isByteStringHeaderError(error)) {
        throw error;
      }

      // Defensive fallback: retry with minimal ASCII-safe headers.
      const fallbackHeaders = {
        "Content-Type": "audio/wav",
        ...(whisperApiKey ? { "X-Whisper-Key": whisperApiKey } : {}),
      };

      response = await fetch(whisperApiUrl, {
        method: "POST",
        headers: fallbackHeaders,
        body: audioBuffer,
      });
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(errorText || `Whisper API returned ${response.status}`);
    }

    const parsed = await response.json();
    return (parsed.text || "").trim();
  }

  throw new Error("WHISPER_API_URL is missing. Start the local Whisper server and set WHISPER_API_URL in Railway.");
}

async function transcribeUserSpeech(guild, userId, outputChannelId, opusStream) {
  const decoder = new prism.opus.Decoder({ rate: 16000, channels: 1, frameSize: 960 });
  const pcmChunks = [];

  return new Promise((resolve, reject) => {
    opusStream.pipe(decoder);

    opusStream.on("error", reject);
    decoder.on("error", reject);
    decoder.on("data", (chunk) => {
      pcmChunks.push(chunk);
    });

    decoder.on("end", async () => {
      try {
        const pcmBuffer = Buffer.concat(pcmChunks);
        if (pcmBuffer.length === 0) {
          resolve("");
          return;
        }

        const fileName = `${guild.id}-${userId}-${Date.now()}.wav`;
        const audioPath = path.join(voiceTempDir, fileName);
        await fs.promises.writeFile(audioPath, Buffer.concat([buildWavHeader(pcmBuffer.length), pcmBuffer]));

        const text = await transcribeAudioFile(audioPath);
        await fs.promises.unlink(audioPath).catch(() => null);
        resolve(text);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function cleanupVoiceSession(guildId) {
  const session = voiceSessions.get(guildId);
  if (!session) return;

  voiceSessions.delete(guildId);
  session.closeController.abort();
  session.songs.length = 0;
  if (session.lavalink) {
    const closing = session.lavalink.close();
    closingLavalinkPlayers.set(guildId, closing);
    void closing.then(() => {
      if (closingLavalinkPlayers.get(guildId) === closing) closingLavalinkPlayers.delete(guildId);
    });
    return;
  }
  session.player.stop(true);
  if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) session.connection.destroy();
}

function newVoiceSession(guild, channelId, previous) {
  return {
    guild,
    guildId: guild.id,
    channelId,
    closeController: new AbortController(),
    outputChannelId: previous?.outputChannelId ?? null,
    activeUsers: new Set(),
    conversationHistory: previous?.conversationHistory ?? new Map(),
    playbackQueue: Promise.resolve(),
    isPlaying: false,
    songs: [],
    musicActive: false,
    currentSong: null,
    currentSongController: null,
    playbackError: previous?.playbackError ?? null,
  };
}

function createVoiceSession(guild, channelId, previous) {
  const connection = joinVoiceChannel({
    channelId,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Pause,
      maxMissedFrames: 250,
    },
  });
  const session = newVoiceSession(guild, channelId, previous);
  session.connection = connection;
  session.player = player;

  voiceSessions.set(guild.id, session);
  connection.subscribe(player);
  const signal = session.closeController.signal;
  session.ready = entersState(connection, VoiceConnectionStatus.Ready, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))
    .catch((error) => {
      if (voiceSessions.get(guild.id) === session) cleanupVoiceSession(guild.id);
      throw error;
    });

  player.on("error", (error) => {
    console.error("Voice playback failed:", error);
  });
  connection.on("error", (error) => {
    console.error("Voice connection failed:", error);
  });

  connection.receiver.speaking.on("start", async (userId) => {
    if (!session.outputChannelId || session.isPlaying || session.musicActive || signal.aborted) return;
    if (session.activeUsers.has(userId)) return;
    if (userId === client.user.id) return;
    session.activeUsers.add(userId);

    try {
      const outputChannel = await guild.channels.fetch(session.outputChannelId).catch(() => null);
      if (!outputChannel?.isTextBased() || session.musicActive || signal.aborted) return;

      const opusStream = connection.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: voiceAfterSilenceMs },
      });
      const text = await transcribeUserSpeech(guild, userId, session.outputChannelId, opusStream);

      if (text && !session.musicActive && !signal.aborted) {
        const commandHandled = await maybeHandleVoiceCommand(guild, outputChannel, userId, text);
        if (!commandHandled) {
          await maybeHandleVoiceConversation(session, guild, outputChannel, userId, text);
        }
      }
    } catch (error) {
      console.error("Voice transcription failed:", error);
    } finally {
      session.activeUsers.delete(userId);
    }
  });

  connection.on("stateChange", (_, newState) => {
    if (
      voiceSessions.get(guild.id) === session &&
      (newState.status === VoiceConnectionStatus.Disconnected || newState.status === VoiceConnectionStatus.Destroyed)
    ) {
      cleanupVoiceSession(guild.id);
    }
  });

  return session;
}

function resumeVoiceListening(session) {
  if (!session.outputChannelId || voiceSessions.get(session.guildId) !== session) return null;
  cleanupVoiceSession(session.guildId);
  try {
    const listener = createVoiceSession(session.guild, session.channelId, session);
    listener.ready.catch((error) => console.error("Voice listening could not resume after SR:", error));
    return listener;
  } catch (error) {
    console.error("Voice listening could not resume after SR:", error);
    return null;
  }
}

function getVoiceSessionChannelId(session) {
  return session?.connection?.joinConfig.channelId ?? session?.channelId;
}

function getSongVoiceSession(guild, channelId) {
  pcWorkerRelay?.requireWorker();
  const previous = voiceSessions.get(guild.id);
  if (!useLavalinkForSr) return previous ?? createVoiceSession(guild, channelId);
  if (previous?.lavalink) return previous;

  lavalinkClient ??= new LavalinkClient({
    url: process.env.LAVALINK_URL,
    password: process.env.LAVALINK_PASSWORD,
    userId: client.user.id,
  });
  // The bot can have only one Discord voice connection per guild.
  if (previous) cleanupVoiceSession(guild.id);
  const session = newVoiceSession(guild, channelId, previous);
  session.lavalink = lavalinkClient.openVoice(guild, channelId, {
    after: closingLavalinkPlayers.get(guild.id),
    onLost: (error) => {
      if (voiceSessions.get(guild.id) !== session) return;
      const message = songPlaybackErrorMessage(error);
      session.playbackError = message;
      console.error("Lavalink voice lost:", error);
      if (session.currentSong && !session.currentSongController.signal.aborted) updateSongReply(session.currentSong, message);
      for (const song of session.songs) updateSongReply(song, message);
      if (["voice-left", "voice-closed"].includes(error.code) || !resumeVoiceListening(session)) cleanupVoiceSession(guild.id);
    },
  });
  voiceSessions.set(guild.id, session);
  session.ready = session.lavalink.ready.catch((error) => {
    if (voiceSessions.get(guild.id) === session) {
      session.playbackError = songPlaybackErrorMessage(error);
      if (error.code === "voice-left" || !resumeVoiceListening(session)) cleanupVoiceSession(guild.id);
    }
    throw error;
  });
  return session;
}

async function startVoiceSession(interaction) {
  const guild = interaction.guild;
  if (!guild) return "서버에서만 쓸 수 있다냥.";

  const voiceChannel = guild.voiceStates.cache.get(interaction.user.id)?.channel;
  if (!voiceChannel) return "음성채팅에 먼저 들어가 있어야 한다냥.";

  let session = voiceSessions.get(guild.id);
  if (session && getVoiceSessionChannelId(session) !== voiceChannel.id) {
    if (session.musicActive) return "다른 음성 채널에서 노래를 재생 중이다냥.";
    cleanupVoiceSession(guild.id);
    session = undefined;
  }
  session ??= createVoiceSession(guild, voiceChannel.id);
  await session.ready;
  session.closeController.signal.throwIfAborted();
  session.outputChannelId = interaction.channelId;
  if (session.lavalink && !session.musicActive) {
    session = resumeVoiceListening(session);
    if (!session) throw new Error("Could not restore local voice listening");
    await session.ready;
  }

  const conversationStatus = voiceConversationEnabled && voiceChatApiUrl && voiceTtsApiUrl
    ? " `쫀냥아`라고 부르면 대화도 할 수 있다냥."
    : "";
  const listeningStatus = session.musicActive ? "곡이 끝나면 음성을 들을게냥." : "음성을 듣기 시작했다냥.";
  return `음성채팅 ${voiceChannel.name}에 들어왔다냥. ${listeningStatus}${conversationStatus}`;
}

function updateSongReply(song, message) {
  const { interaction, url } = song;
  if (!interaction) return;
  const content = `${message}\n<${url}>`;
  song.reply = song.reply.then(async () => {
    try {
      await interaction.editReply(content);
    } catch (error) {
      // A song can wait longer than the interaction token lasts.
      if (!interaction.channel?.isSendable()) throw error;
      await interaction.channel.send({ content });
    }
  }).catch((error) => console.error("Failed to update song request:", error));
}

async function applySrTitlePenalty(guild, song, title, signal) {
  const requester = song.interaction?.user;
  if (!loseRoleId || !requester?.id || requester.bot || song.interaction.guild?.id !== guild.id ||
      typeof title !== "string" || !title.normalize("NFC").includes("케인") || signal.aborted) return false;

  const [member, role] = await Promise.all([
    guild.members.fetch({ user: requester.id, force: true }).catch(() => null),
    guild.roles.fetch(loseRoleId).catch(() => null),
  ]);
  if (signal.aborted || !member || !guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles) ||
      !role?.editable || member.roles.cache.has(role.id)) return false;

  await member.roles.add(role.id, "/sr 곡 제목에 케인 포함");
  scheduleRouletteRoleRemoval(guild.id, requester.id, role.id, punishmentRoleDurationMs);
  return true;
}

async function playSongQueue(session) {
  session.musicActive = true;
  const closeSignal = session.closeController.signal;
  try {
    while (!closeSignal.aborted && session.songs.length > 0) {
      const song = session.songs.shift();
      const songController = new AbortController();
      const signal = AbortSignal.any([closeSignal, songController.signal]);
      session.currentSong = song;
      session.currentSongController = songController;
      try {
        const onPlaying = (title) => {
          if (song.started || signal.aborted) return;
          song.started = true;
          session.playbackError = null;
          updateSongReply(song, "▶️ 재생 시작이다냥!");
          void applySrTitlePenalty(session.guild, song, title, signal).then((applied) => {
            if (applied && session.currentSong === song && !signal.aborted) {
              updateSongReply(song, "▶️ 재생 시작이다냥!\n😾 감히 케인 영상을 신청해?! 넌 5분간 유배다냥!");
            }
          }).catch((error) => console.error("Failed to apply SR title penalty:", error));
        };
        if (session.lavalink) {
          await session.lavalink.play(song.url, song.id, signal, onPlaying);
        } else {
          await entersState(session.player, AudioPlayerStatus.Idle, signal);
          if (pcWorkerRelay) await pcWorkerRelay.play(session.player, song.url, signal, onPlaying);
          else await playYouTubeTrack(session.player, song.url, signal, onPlaying);
        }
      } catch (error) {
        if (signal.aborted) continue;
        console.error(`Song playback failed for ${song.url}:`, error);
        const message = songPlaybackErrorMessage(error);
        session.playbackError = message;
        updateSongReply(song, message);
      } finally {
        session.currentSong = null;
        session.currentSongController = null;
      }
    }
  } finally {
    session.musicActive = false;
    if (session.lavalink && !closeSignal.aborted) resumeVoiceListening(session);
  }
}

function enqueueSong(session, url, interaction = null) {
  if (session.songs.length >= songQueueLimit) return null;

  const position = session.musicActive ? session.songs.length + 1 : 0;
  session.playbackError = null;
  const song = { id: randomUUID(), url, interaction, reply: Promise.resolve(), started: false };
  updateSongReply(song, position ? `🎵 대기열 ${position}번째에 넣었다냥!` : "🎵 재생 준비 중이다냥!");
  session.songs.push(song);
  if (!session.musicActive) void playSongQueue(session);
  return position;
}

function getSrPlaybackSnapshot(session) {
  const song = session?.currentSongController?.signal.aborted ? null : session?.currentSong;
  const track = ({ id, url }) => ({ id, url });
  return {
    current: song ? {
      ...track(song),
      started: song.started,
      elapsedSeconds: song.started ? Math.floor((session.lavalink?.position ?? session.player?.state.playbackDuration ?? 0) / 1000) : 0,
    } : null,
    queue: (session?.songs ?? []).map(track),
    queueLimit: songQueueLimit,
  };
}

function getSrWebControls(session, member, scope) {
  const requesterChannel = member.voice.channel;
  const channelId = getVoiceSessionChannelId(session);
  const inVoice = requesterChannel?.type === ChannelType.GuildVoice;
  const sameChannel = inVoice && requesterChannel.id === channelId;
  return scope === "admin"
    ? { scope, add: Boolean(channelId || inVoice), queue: true, stop: true }
    : { scope, add: inVoice && (!session || sameChannel), queue: sameChannel, stop: false };
}

function getSrSnapshot(guild, member, scope = "admin") {
  const session = voiceSessions.get(guild.id);
  const voiceChannel = guild.channels.cache.get(getVoiceSessionChannelId(session));
  const requesterChannel = member.voice.channel;
  const controls = getSrWebControls(session, member, scope);
  return {
    ...getSrPlaybackSnapshot(session),
    controls,
    serverName: guild.name,
    voiceChannel: controls.queue ? voiceChannel?.name ?? null : null,
    requesterChannel: requesterChannel?.type === ChannelType.GuildVoice ? requesterChannel.name : null,
    playbackError: controls.queue ? session?.playbackError ?? null : null,
  };
}

async function controlSrPlayback(guild, member, body, scope = "admin") {
  let session = voiceSessions.get(guild.id);
  const sameChannelRequired = () => new SrAdminError(409, "음성 채널에 들어가 주세요. 쫀냥이가 이미 음성 채널에 있다면 같은 채널에 있어야 합니다.");
  if (scope === "member") {
    const controls = getSrWebControls(session, member, scope);
    if (body.action === "add" ? !controls.add : !controls.queue) throw sameChannelRequired();
  }
  switch (body.action) {
    case "add": {
      const url = typeof body.url === "string" && normalizeYouTubeUrl(body.url);
      if (!url) throw new SrAdminError(400, "유튜브 영상 링크를 입력해 주세요.");
      const channel = member.voice.channel;
      if (!session) {
        if (channel?.type !== ChannelType.GuildVoice) {
          throw new SrAdminError(409, "봇을 부르려면 먼저 디스코드 음성 채널에 들어가 주세요.");
        }
        const permissions = channel.permissionsFor(client.user);
        if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
          throw new SrAdminError(403, "음성 채널에서 봇의 연결과 말하기 권한을 확인해 주세요.");
        }
        if (channel.full && !permissions.has(PermissionFlagsBits.MoveMembers)) {
          throw new SrAdminError(409, "음성 채널이 꽉 찼습니다.");
        }
      }
      try {
        session = getSongVoiceSession(guild, getVoiceSessionChannelId(session) ?? channel.id);
        await session.ready;
        session.closeController.signal.throwIfAborted();
      } catch (error) {
        if (["lavalink", "sr-pc-worker"].includes(error.tool)) throw new SrAdminError(503, songPlaybackErrorMessage(error));
        throw error;
      }
      if (scope === "member" && !getSrWebControls(session, member, scope).add) throw sameChannelRequired();
      const position = enqueueSong(session, url);
      if (position === null) throw new SrAdminError(409, "대기열이 가득 찼습니다.");
      return { message: position ? `대기열 ${position}번째에 추가했습니다.` : "재생을 준비합니다." };
    }
    case "skip": {
      if (!session?.currentSong || session.currentSong.id !== body.id || session.currentSongController.signal.aborted) {
        throw new SrAdminError(409, "재생 중인 곡이 바뀌었습니다. 화면을 새로고침해 주세요.");
      }
      updateSongReply(session.currentSong, "⏭️ 관리 화면에서 이 곡을 건너뛰었다냥.");
      session.currentSongController.abort();
      return { message: "곡을 건너뛰었습니다." };
    }
    case "remove": {
      const index = session?.songs.findIndex((song) => song.id === body.id) ?? -1;
      if (index < 0) throw new SrAdminError(409, "대기열에서 곡을 찾을 수 없습니다.");
      const [song] = session.songs.splice(index, 1);
      updateSongReply(song, "❌ 관리 화면에서 이 곡을 대기열에서 뺐다냥.");
      return { message: "대기열에서 곡을 삭제했습니다." };
    }
    case "stop": {
      if (scope !== "admin") throw new SrAdminError(403, "전체 정지는 서버 관리자만 할 수 있습니다.");
      if (session) {
        for (const song of session.songs) updateSongReply(song, "⏹️ 관리 화면에서 대기열을 비웠다냥.");
        session.songs.length = 0;
        if (session.currentSong && !session.currentSongController.signal.aborted) {
          updateSongReply(session.currentSong, "⏹️ 관리 화면에서 재생을 멈췄다냥.");
          session.currentSongController.abort();
        }
      }
      return { message: "재생을 멈추고 대기열을 비웠습니다." };
    }
    default:
      throw new SrAdminError(400, "지원하지 않는 재생 명령입니다.");
  }
}

async function handleSongRequest(interaction) {
  const url = normalizeYouTubeUrl(interaction.options.getString("링크", true));
  if (!url) {
    await interaction.reply({ content: "❌ 유튜브 영상 링크를 넣어라냥.", flags: 64 });
    return;
  }

  const guild = interaction.guild;
  const voiceChannel = guild?.voiceStates.cache.get(interaction.user.id)?.channel;
  if (voiceChannel?.type !== ChannelType.GuildVoice) {
    await interaction.reply({ content: "❌ 일반 음성 채널에 먼저 들어가라냥.", flags: 64 });
    return;
  }
  const permissions = voiceChannel.permissionsFor(client.user);
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    await interaction.reply({ content: "❌ 이 음성 채널에서 쫀냥이에게 입장과 말하기 권한을 줘라냥.", flags: 64 });
    return;
  }

  await interaction.deferReply();
  try {
    let session = voiceSessions.get(guild.id);
    if (session && getVoiceSessionChannelId(session) !== voiceChannel.id) {
      await interaction.editReply("❌ 쫀냥이가 있는 음성 채널에서 신청해라냥.");
      return;
    }
    if (!session && voiceChannel.full && !permissions.has(PermissionFlagsBits.MoveMembers)) {
      await interaction.editReply("❌ 음성 채널이 꽉 찼다냥.");
      return;
    }

    session = getSongVoiceSession(guild, voiceChannel.id);
    await session.ready;
    session.closeController.signal.throwIfAborted();
    if (enqueueSong(session, url, interaction) === null) {
      await interaction.editReply(`❌ 대기열이 ${songQueueLimit}곡으로 가득 찼다냥.`);
    }
  } catch (error) {
    console.error("SR command failed:", error);
    const message = ["lavalink", "sr-pc-worker"].includes(error.tool)
      ? songPlaybackErrorMessage(error) : "❌ 음성 채널에 연결하지 못했다냥.";
    await interaction.editReply(message);
  }
}

async function sendStickerByNameToChannel(guild, channelId, stickerName) {
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    throw new Error(`Channel ${channelId} not found or is not a text channel.`);
  }

  const stickers = await guild.stickers.fetch();
  const sticker = stickers.find((s) => s.name === stickerName);

  if (!sticker) {
    throw new Error(`Sticker ${stickerName} not found in guild.`);
  }

  await channel.send({ stickers: [sticker.id] });
  return sticker;
}

function getSeoulDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function getMsUntilMidnightSeoul() {
  const now = new Date();
  // 현재 서울 시각을 구한다 (년/월/일 기준)
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [year, month, day] = formatter.format(now).split("-").map(Number);
  // 다음 자정 = 오늘 날짜 + 1일 00:00:00 KST (= UTC+9)
  const midnightKST = new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0) - 9 * 60 * 60 * 1000);
  return midnightKST.getTime() - now.getTime();
}

function readRouletteUsage() {
  try {
    if (!fs.existsSync(rouletteUsagePath)) {
      return { date: getSeoulDateKey(), users: {} };
    }

    const raw = fs.readFileSync(rouletteUsagePath, "utf8");
    const parsed = JSON.parse(raw || "{}");
    if (!parsed.date || typeof parsed.users !== "object" || !parsed.users) {
      return { date: getSeoulDateKey(), users: {} };
    }

    if (parsed.date !== getSeoulDateKey()) {
      return { date: getSeoulDateKey(), users: {} };
    }

    return parsed;
  } catch (error) {
    console.error("Failed to read roulette usage:", error);
    return { date: getSeoulDateKey(), users: {} };
  }
}

function writeRouletteUsage(data) {
  try {
    fs.writeFileSync(rouletteUsagePath, JSON.stringify(data, null, 2), "utf8");
  } catch (error) {
    console.error("Failed to write roulette usage:", error);
  }
}

function consumeRouletteQuota(userId) {
  const today = getSeoulDateKey();
  const usage = readRouletteUsage();

  if (usage.date !== today) {
    usage.date = today;
    usage.users = {};
  }

  const currentCount = Number(usage.users[userId] || 0);
  if (currentCount >= rouletteDailyLimit) {
    return { allowed: false, remaining: 0 };
  }

  usage.users[userId] = currentCount + 1;
  writeRouletteUsage(usage);

  return { allowed: true, remaining: rouletteDailyLimit - usage.users[userId] };
}

function resetRouletteQuotaForUser(userId) {
  const usage = readRouletteUsage();
  const today = getSeoulDateKey();

  if (usage.date !== today) {
    usage.date = today;
    usage.users = {};
  }

  delete usage.users[userId];
  writeRouletteUsage(usage);
}

function isAdminInteraction(interaction) {
  return Boolean(interaction.memberPermissions?.has("Administrator"));
}

async function maybeAwardRandomRole(interaction) {
  if (!randomRoleId) return false;
  if (!interaction.guild) return false;
  if (!Number.isFinite(randomRoleChancePercent) || randomRoleChancePercent <= 0) return false;
  if (Math.random() * 100 >= randomRoleChancePercent) return false;

  try {
    const member = await interaction.guild.members.fetch(interaction.user.id);
    const role = await interaction.guild.roles.fetch(randomRoleId);
    const botMember = interaction.guild.members.me;

    if (!role) {
      console.error(`Random role ${randomRoleId} not found.`);
      return false;
    }

    if (!botMember) {
      console.error("Bot member could not be resolved in guild.");
      return false;
    }

    if (!botMember.permissions.has("ManageRoles")) {
      console.error("Bot is missing Manage Roles permission.");
      return false;
    }

    if (!role.editable) {
      console.error(`Role ${role.name} is not editable by the bot. Move the bot role above ${role.name}.`);
      return false;
    }

    if (member.roles.cache.has(role.id)) {
      return true;
    }

    await member.roles.add(role.id);
    console.log(`Random role awarded: ${role.name} -> ${interaction.user.tag}`);
    return true;
  } catch (error) {
    console.error("Failed to award random role:", error);
    return false;
  }
}

async function clearRoleFromAllMembers(guildId, roleId, reasonLabel) {
  try {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      console.error(`Guild ${guildId} not found for ${reasonLabel}.`);
      return;
    }

    const role = await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
      console.error(`Role ${roleId} not found for ${reasonLabel}.`);
      return;
    }

    await guild.members.fetch();
    const targets = guild.members.cache.filter((member) => member.roles.cache.has(role.id));

    let removedCount = 0;
    for (const member of targets.values()) {
      try {
        await member.roles.remove(role.id, reasonLabel);
        removedCount += 1;
      } catch (error) {
        console.error(`Failed to remove ${role.name} from ${member.user.tag}:`, error);
      }
    }

    console.log(`${reasonLabel}: removed ${removedCount} member(s) from role ${role.name}.`);
  } catch (error) {
    console.error(`Failed to run ${reasonLabel}:`, error);
  }
}

function scheduleRouletteRoleRemoval(guildId, userId, roleId, delayMs = rouletteRoleRemovalDelayMs) {
  const timerKey = `${guildId}:${userId}:${roleId}`;
  const existingTimer = rouletteRemovalTimers.get(timerKey);

  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  const timer = setTimeout(async () => {
    rouletteRemovalTimers.delete(timerKey);

    try {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.error(`Guild ${guildId} not found for roulette role removal.`);
        return;
      }

      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) {
        console.error(`Member ${userId} not found for roulette role removal.`);
        return;
      }

      const role = await guild.roles.fetch(roleId);
      if (!role) {
        console.error(`Role ${roleId} not found for roulette role removal.`);
        return;
      }

      if (member.roles.cache.has(role.id)) {
        await member.roles.remove(role.id);
        console.log(`Roulette role removed after delay: ${role.name} -> ${member.user.tag}`);
      }
    } catch (error) {
      console.error("Failed to remove roulette role after delay:", error);
    }
  }, delayMs);

  rouletteRemovalTimers.set(timerKey, timer);
}

async function deleteRecentMessagesByUser(channel, userId, limit = 0) {
  if (limit <= 0) return { deletedCount: 0, failedCount: 0 };
  if (!channel?.isTextBased() || !channel.messages) {
    return { deletedCount: 0, failedCount: 0 };
  }

  const targets = [];
  let before;

  // 다른 대화가 많이 섞인 채널에서도 대상의 최근 메시지를 찾을 수 있도록
  // 최대 500개까지만 페이지를 넘겨 확인한다.
  for (let page = 0; page < 5 && targets.length < limit; page += 1) {
    const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!messages.size) break;

    for (const message of messages.values()) {
      if (message.author.id === userId) {
        targets.push(message);
        if (targets.length >= limit) break;
      }
    }

    before = messages.last()?.id;
    if (messages.size < 100 || !before) break;
  }

  let deletedCount = 0;
  let failedCount = 0;
  for (const message of targets) {
    try {
      await message.delete();
      deletedCount += 1;
    } catch (error) {
      failedCount += 1;
      console.error(`Failed to delete punishment message ${message.id}:`, error);
    }
  }

  return { deletedCount, failedCount };
}

async function runRoulette(interaction) {
  if (!interaction.guild) {
    return { success: false, message: "여긴 서버에서만 되는 거다냥!" };
  }

  if (!randomRoleId) {
    return { success: false, message: "RANDOM_ROLE_ID 설정이 비어 있다냥." };
  }

  if (!Number.isFinite(randomRoleChancePercent) || randomRoleChancePercent <= 0) {
    return { success: false, message: "확률 값이 이상하다냥. 설정 다시 봐라냥." };
  }

    if (!Number.isFinite(rouletteRoleRemovalDelayMs) || rouletteRoleRemovalDelayMs < 0) {
      return { success: false, message: "역할 제거 시간 값이 이상하다냥." };
    }

  const roll = Math.random() * 100;
  
  if (roll < randomRoleChancePercent) {
    try {
      const member = await interaction.guild.members.fetch(interaction.user.id);
      const role = await interaction.guild.roles.fetch(randomRoleId);
      const botMember = interaction.guild.members.me;

      if (!role) {
        return { success: false, message: "❌ **꽝이다냥!** 지정한 역할이 안 보인다냥." };
      }

      if (!botMember) {
        return { success: true, message: "🎀 **당첨이다냥!** 근데 봇 멤버 확인이 안 돼서 역할은 못 줬다냥." };
      }

      if (!botMember.permissions.has("ManageRoles")) {
        return { success: true, message: "🎀 **당첨이다냥!** 근데 역할 관리 권한이 없어서 못 줬다냥." };
      }

      if (!role.editable) {
        return { success: true, message: `🎀 **당첨이다냥!** 근데 봇 역할이 \`${role.name}\`보다 아래라서 못 줬다냥.` };
      }

      if (!member.roles.cache.has(role.id)) {
        try {
          await member.roles.add(role.id);
        } catch (roleError) {
          console.error("Failed to add roulette role:", roleError);
          return { success: true, message: `🎀 **당첨이다냥!** ${role.name} 지급은 실패했지만 당첨은 인정이다냥.` };
        }

        return {
          success: true,
          message: `🎀 **당첨이다냥!** ${role.name} 역할 획득했다냥!`,
          grantedRoleId: role.id,
        };
      }

      return { success: true, message: `🎀 **당첨이다냥!** 이미 ${role.name} 역할 가지고 있다냥.` };
    } catch (error) {
      console.error("Failed to run roulette:", error);
      return { success: true, message: "🎀 **당첨이다냥!** 근데 역할 지급 중에 문제 터졌다냥." };
    }
  } else if (loseRoleId && roll >= 100 - loseRoleChancePercent) {
    try {
      const member = await interaction.guild.members.fetch(interaction.user.id);
      const role = await interaction.guild.roles.fetch(loseRoleId);
      const botMember = interaction.guild.members.me;

      if (!role || !botMember || !botMember.permissions.has("ManageRoles") || !role.editable) {
        return { success: false, message: "💀 **유배 확정이다냥!** 근데 냥이가 유배 보낼 권한이 없다냥. 운 좋은 줄 알아라냥." };
      }

      if (!member.roles.cache.has(role.id)) {
        await member.roles.add(role.id);
        return {
          success: false,
          message: `💀 **유배 확정이다냥!** 짐 싸서 당장 떠나라냥!`,
          grantedRoleId: role.id,
          removalDelayMs: loseRoleRemovalDelayMs,
          isPenalty: true
        };
      }
      return { success: false, message: `💀 **유배 확정이다냥!** 이미 유배 중이면서 또 가고 싶냐냥? `, isPenalty: true };
    } catch (error) {
      console.error("Failed to run penalty roulette:", error);
      return { success: false, message: "💀 **유배 확정이다냥!** 근데 유배 보내다가 시스템 문제 터졌다냥." };
    }
  }

  return { success: false, message: `❌ **꽝이다냥!**` };
}

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
    body: commands,
  });
  console.log(`Registered commands for guild ${guildId}: ${commands.map(({ name }) => `/${name}`).join(", ")}`);
}

client.once("ready", async () => {
  try {
    await registerCommands();
    console.log("Slash commands registered.");
  } catch (error) {
    console.error("Failed to register slash commands:", error);
  }

  console.log(`Logged in as ${client.user.tag}`);

  // Schedule to run at 2:00 AM every day (server timezone)
  cron.schedule("0 2 * * *", async () => {
    console.log("Running daily sticker job...");
    if (!dailyChannelId || dailyChannelId === "여기에_보낼_채널_아이디_입력") {
      console.log("DAILY_CHANNEL_ID is not configured. Skipping.");
      return;
    }

    try {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        console.error(`Guild ${guildId} not found.`);
        return;
      }

      await sendStickerByNameToChannel(guild, dailyChannelId, dailyStickerName);
      console.log(`Successfully sent sticker ${dailyStickerName} to channel ${dailyChannelId}`);
    } catch (error) {
      console.error("Error in daily sticker job:", error);
    }
  }, { timezone: dailyCronTimezone });
  console.log(`Daily 2:00 AM sticker job scheduled. timezone=${dailyCronTimezone}`);

  const validClearHour = Number.isFinite(randomRoleDailyClearHour) ? Math.max(0, Math.min(23, randomRoleDailyClearHour)) : 12;
  const validClearMinute = Number.isFinite(randomRoleDailyClearMinute) ? Math.max(0, Math.min(59, randomRoleDailyClearMinute)) : 0;

  cron.schedule(`${validClearMinute} ${validClearHour} * * *`, async () => {
    if (!randomRoleId) {
      return;
    }
    await clearRoleFromAllMembers(guildId, randomRoleId, "daily-random-role-clear");
  }, { timezone: randomRoleDailyClearTimezone });
  console.log(`Daily random role clear scheduled at ${validClearHour}:${String(validClearMinute).padStart(2, "0")} (${randomRoleDailyClearTimezone})`);
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "안녕") {
    await interaction.reply(buildGreetingMessage());
    await maybeAwardRandomRole(interaction);
  }

  if (interaction.commandName === "2시") {
    try {
      const guild = interaction.guild;
      if (!guild) {
        await interaction.reply({ content: "서버에서만 쓸 수 있다냥.", flags: 64 });
        return;
      }

      await sendStickerByNameToChannel(guild, interaction.channelId, dailyStickerName);
      await interaction.reply({ content: `스티커 발사 완료다냥: ${dailyStickerName}`, flags: 64 });
      await maybeAwardRandomRole(interaction);
    } catch (error) {
      console.error("2시 명령어 실행 중 오류:", error);
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: "문제가 생겼다냥.", flags: 64 });
      } else {
        await interaction.reply({ content: "스티커 가져오다가 문제 생겼다냥.", flags: 64 });
      }
    }
    return;
  }

  if (interaction.commandName === "2시테스트") {
    try {
      const guild = interaction.guild;
      if (!guild) {
        await interaction.reply({ content: "서버에서만 쓸 수 있다냥.", flags: 64 });
        return;
      }

      await sendStickerByNameToChannel(guild, interaction.channelId, dailyStickerName);
      await interaction.reply({ content: `테스트 발사 끝났다냥: ${dailyStickerName}`, flags: 64 });
      await maybeAwardRandomRole(interaction);
    } catch (error) {
      console.error("2시테스트 명령어 실행 중 오류:", error);
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: "테스트 중 문제 생겼다냥.", flags: 64 });
      } else {
        await interaction.reply({ content: "테스트 중 문제 생겼다냥.", flags: 64 });
      }
    }
    return;
  }

  if (interaction.commandName === "음성입장") {
    await interaction.deferReply({ flags: 64 });
    try {
      await interaction.editReply(await startVoiceSession(interaction));
    } catch (error) {
      console.error("음성입장 명령어 실행 중 오류:", error);
      await interaction.editReply("음성채팅에 들어가는 중 문제가 생겼다냥.");
    }
    return;
  }

  if (interaction.commandName === "음성퇴장") {
    try {
      const guild = interaction.guild;
      if (guild) {
        const session = voiceSessions.get(guild.id);
        const userVoiceChannelId = guild.voiceStates.cache.get(interaction.user.id)?.channelId;
        if (session?.musicActive && getVoiceSessionChannelId(session) !== userVoiceChannelId && !isAdminInteraction(interaction)) {
          await interaction.reply({ content: "❌ 쫀냥이가 있는 음성 채널에서 퇴장시켜라냥.", flags: 64 });
          return;
        }
        cleanupVoiceSession(guild.id);
      }
      await interaction.reply({ content: "음성 채널에서 나왔다냥.", flags: 64 });
    } catch (error) {
      console.error("음성퇴장 명령어 실행 중 오류:", error);
      await interaction.reply({ content: "음성채팅에서 나오는 중 문제가 생겼다냥.", flags: 64 });
    }
    return;
  }

  if (interaction.commandName === "sr") {
    await handleSongRequest(interaction);
    return;
  }

  if (interaction.commandName === "sr웹") {
    if (interaction.guildId !== guildId) {
      await interaction.reply({ content: "❌ 쫀냥이가 설정된 서버에서만 쓸 수 있다냥.", flags: 64 });
      return;
    }
    await interaction.reply({
      content: `🎵 [쫀냥이 SR 관리 페이지](${srWebsiteUrl})\n곡 목록은 누구나 볼 수 있다냥. 웹에서 곡을 조작하려면 \`/sr연결\`, 전체 정지 같은 관리자 기능은 \`/sr관리\`로 연결해라냥.`,
      flags: 64,
    });
    return;
  }

  if (interaction.commandName === "sr관리" || interaction.commandName === "sr연결") {
    const adminConnection = interaction.commandName === "sr관리";
    if (interaction.guildId !== guildId) {
      await interaction.reply({ content: "❌ 쫀냥이가 설정된 서버에서만 쓸 수 있다냥.", flags: 64 });
      return;
    }
    if (adminConnection && !isAdminInteraction(interaction)) {
      await interaction.reply({ content: "❌ 서버 관리자만 쓸 수 있다냥.", flags: 64 });
      return;
    }
    const domain = (process.env.RAILWAY_PUBLIC_DOMAIN || "").trim();
    if (!/^[a-z0-9-]+\.up\.railway\.app$/i.test(domain)) {
      await interaction.reply({ content: "❌ Railway에서 공개 도메인을 만든 다음 다시 실행해라냥.", flags: 64 });
      return;
    }
    const code = srAdmin.issue(interaction.guildId, interaction.user.id, adminConnection ? "admin" : "member");
    await interaction.reply({
      content: `🎵 [SR 사이트](${srWebsiteUrl})의 ${adminConnection ? "관리자" : "멤버"} 연결에 아래 값을 입력해라냥. 코드는 1시간 안에 한 번만 쓸 수 있으니 공유하지 마라냥.\n서버 주소: https://${domain}\n연결 코드: \`${code}\``,
      flags: 64,
    });
    return;
  }

  if (interaction.commandName === "룰렛") {
    const member = await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
    if (member && loseRoleId && member.roles.cache.has(loseRoleId)) {
      const penaltyMsg = "❌ 유배 간 죄인은 룰렛 못 돌린다냥! 반성이나 해라냥!";
      await interaction.reply({ content: `${interaction.user} | ${penaltyMsg}` });
      return;
    }

    if (!isAdminInteraction(interaction)) {
      const quota = consumeRouletteQuota(interaction.user.id);
      if (!quota.allowed) {
        const limitMsg = `❌ 오늘은 이미 ${rouletteDailyLimit}번 돌렸다냥. 내일 다시 와라냥.`;
        await interaction.reply({ content: `${interaction.user} | ${limitMsg}` });
        return;
      }
    }

    const result = await runRoulette(interaction);
    const publicMessage = `${interaction.user} | ${result.message}`;

    if (result.success) {
      await interaction.reply({ content: publicMessage });

      if (result.isPenalty && result.grantedRoleId && Number.isFinite(result.removalDelayMs) && result.removalDelayMs > 0) {
        scheduleRouletteRoleRemoval(interaction.guildId, interaction.user.id, result.grantedRoleId, result.removalDelayMs);
      }

      return;
    }

    await interaction.reply({ content: publicMessage });

    if (result.isPenalty && result.grantedRoleId && Number.isFinite(result.removalDelayMs) && result.removalDelayMs > 0) {
      scheduleRouletteRoleRemoval(interaction.guildId, interaction.user.id, result.grantedRoleId, result.removalDelayMs);
    }

    return;
  }

  if (interaction.commandName === "응징") {
    const deleteCount = interaction.options.getInteger("개수") ?? 0;
    if (!isAdminInteraction(interaction)) {
      await interaction.reply({ content: "❌ 관리자만 쓸 수 있다냥.", flags: 64 });
      return;
    }

    const targetUser = interaction.options.getUser("대상");
    if (!interaction.guild || !targetUser) {
      await interaction.reply({ content: "❌ 응징할 대상을 찾지 못했다냥.", flags: 64 });
      return;
    }

    if (targetUser.id === interaction.user.id || targetUser.bot) {
      await interaction.reply({ content: "❌ 자기 자신이나 봇은 응징 대상으로 지정할 수 없다냥.", flags: 64 });
      return;
    }

    await interaction.deferReply();

    try {
      const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
      const loseRole = loseRoleId
        ? await interaction.guild.roles.fetch(loseRoleId).catch(() => null)
        : null;
      const botMember = interaction.guild.members.me;
      const channelPermissions = botMember && interaction.channel
        ? interaction.channel.permissionsFor(botMember)
        : null;

      if (!targetMember) {
        await interaction.editReply("❌ 서버에서 대상을 찾지 못했다냥.");
        return;
      }

      if (!loseRole) {
        await interaction.editReply("❌ `LOSE_ROLE_ID` 꽝 역할 설정을 확인해라냥.");
        return;
      }

      if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles) || !loseRole.editable) {
        await interaction.editReply("❌ 꽝 역할을 줄 권한이 없거나 봇 역할 순서가 너무 낮다냥.");
        return;
      }

      if (deleteCount > 0 && (
        !channelPermissions?.has(PermissionFlagsBits.ViewChannel)
        || !channelPermissions.has(PermissionFlagsBits.ReadMessageHistory)
        || !channelPermissions.has(PermissionFlagsBits.ManageMessages)
      )) {
        await interaction.editReply("❌ 이 채널의 메시지를 읽고 관리할 권한이 없다냥.");
        return;
      }

      if (!targetMember.roles.cache.has(loseRole.id)) {
        await targetMember.roles.add(loseRole.id, `${interaction.user.tag}의 /응징 명령어`);
      }
      scheduleRouletteRoleRemoval(
        interaction.guildId,
        targetUser.id,
        loseRole.id,
        punishmentRoleDurationMs,
      );

      const deletion = deleteCount > 0
        ? await deleteRecentMessagesByUser(interaction.channel, targetUser.id, deleteCount)
        : { deletedCount: 0, failedCount: 0 };
      const failureText = deletion.failedCount > 0
        ? ` (${deletion.failedCount}개는 삭제에 실패했다냥)`
        : "";
      const deletionText = deleteCount > 0
        ? ` 최근 메시지 ${deletion.deletedCount}개도 지웠다냥.${failureText}`
        : "";
      await interaction.editReply(
        `🔨 ${targetUser}, 까불지 마라냥! 5분 동안 얌전히 반성해라냥.${deletionText}`,
      );
    } catch (error) {
      console.error("응징 명령어 실행 중 오류:", error);
      await interaction.editReply("❌ 응징 처리 중 문제가 생겼다냥.");
    }
    return;
  }

  if (interaction.commandName === "나가") {
    const targetUser = interaction.options.getUser("대상");

    if (!targetUser) {
      await interaction.reply({ content: "❌ 대상을 못 찾았다냥.", flags: 64 });
      return;
    }

    if (targetUser.id === interaction.user.id) {
      await interaction.reply({ content: "❌ 자기 자신한테는 쓸 수 없다냥.", flags: 64 });
      return;
    }

    if (targetUser.bot) {
      if (!interaction.guild || !loseRoleId) {
        await interaction.reply({ content: "😾 감히 이 몸을 건드려? 괘씸하다냥! 넌 유배다냥! ...그런데 꽝 역할 설정이 안 되어 있다냥." });
        return;
      }

      const commandUserMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      const loseRole = await interaction.guild.roles.fetch(loseRoleId).catch(() => null);
      const botMember = interaction.guild.members.me;

      if (!commandUserMember || !loseRole || !botMember?.permissions.has("ManageRoles") || !loseRole.editable) {
        await interaction.reply({ content: "😾 감히 이 몸을 건드려? 괘씸하다냥! 넌 유배다냥! ...하지만 역할을 줄 권한이 없다냥." });
        return;
      }

      try {
        if (!commandUserMember.roles.cache.has(loseRole.id)) {
          await commandUserMember.roles.add(loseRole.id, "봇에게 /나가 명령어 사용");
        }

        await interaction.reply({ content: `😾 감히 이 몸을 건드려? 괘씸하다냥! ${interaction.user}, 넌 유배다냥!` });

        if (Number.isFinite(loseRoleRemovalDelayMs) && loseRoleRemovalDelayMs > 0) {
          scheduleRouletteRoleRemoval(interaction.guildId, interaction.user.id, loseRole.id, loseRoleRemovalDelayMs);
        }
      } catch (error) {
        console.error("Failed to exile user who targeted a bot with /나가:", error);
        await interaction.reply({ content: "😾 감히 이 몸을 건드려? 괘씸하다냥! 넌 유배다냥! ...역할 지급 중 문제가 생겼다냥." });
      }
      return;
    }

    const targetMember = await interaction.guild?.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember || !randomRoleId || !targetMember.roles.cache.has(randomRoleId)) {
      await interaction.reply({ content: "❌ 현재 당첨 권한이 있는 사람만 대상으로 지정할 수 있다냥.", flags: 64 });
      return;
    }

    const winningRole = await interaction.guild.roles.fetch(randomRoleId).catch(() => null);
    const botMember = interaction.guild.members.me;
    if (!winningRole || !botMember?.permissions.has("ManageRoles") || !winningRole.editable) {
      await interaction.reply({ content: "❌ 지금은 당첨 권한을 제거할 수 없는 상태다냥. 봇 권한과 역할 순서를 확인해라냥.", flags: 64 });
      return;
    }

    const isAdmin = isAdminInteraction(interaction);
    const quota = isAdmin
      ? { allowed: true, remaining: null }
      : consumeRouletteQuota(interaction.user.id);
    if (!quota.allowed) {
      await interaction.reply({
        content: `❌ 오늘 쓸 룰렛권이 없다냥. 하루에 ${rouletteDailyLimit}장까지다냥.`,
        flags: 64,
      });
      return;
    }

    if (Math.random() * 100 >= randomRoleChancePercent) {
      await interaction.reply({
        content: `${interaction.user}가 ${targetUser}을 내보내려 했지만 실패했다냥! 당첨 권한은 그대로다냥.`,
      });
      return;
    }

    try {
      await targetMember.roles.remove(winningRole.id, `${interaction.user.tag}의 /나가 성공`);
    } catch (error) {
      console.error("Failed to remove winning role with /나가:", error);
      await interaction.reply({
        content: isAdmin
          ? "❌ 추첨에는 성공했지만 권한 제거 중 문제가 생겼다냥. 관리자는 룰렛권 제한이 없다냥."
          : "❌ 추첨에는 성공했지만 권한 제거 중 문제가 생겼다냥. 룰렛권은 사용됐다냥.",
        flags: 64,
      });
      return;
    }

    await interaction.reply({
      content: `🎯 ${interaction.user}의 공격이 성공했다냥! ${targetUser}의 당첨 권한을 없앴다냥!`,
    });
    return;
  }

  if (interaction.commandName === "룰렛초기화") {
    if (!isAdminInteraction(interaction)) {
      await interaction.reply({ content: "❌ 관리자만 쓸 수 있다냥." });
      return;
    }

    const targetUser = interaction.options.getUser("대상");
    if (!targetUser) {
      await interaction.reply({ content: "❌ 초기화할 대상을 못 찾았다냥." });
      return;
    }

    resetRouletteQuotaForUser(targetUser.id);
    await interaction.reply({ content: `✅ ${targetUser.tag} 오늘 룰렛 횟수 초기화 끝났다냥.` });
    return;
  }

  if (interaction.commandName === "패뽑기") {
    const message = await buildRandomHandMessage(interaction.guild);
    await interaction.reply({ content: message });
    return;
  }

  if (interaction.commandName === "타패추천") {
    const message = await buildRandomTileRecommendation(interaction.guild);
    await interaction.reply({ content: message });
    return;
  }

  if (interaction.commandName === "역조합") {
    const message = buildRandomYakuMessage();
    await interaction.reply({ content: message });
    return;
  }
});

process.on("unhandledRejection", (error) => {
  console.error("Unhandled promise rejection:", error);
});

client.login(token).catch((error) => {
  if (error && error.code === "TokenInvalid") {
    console.error("DISCORD_TOKEN is invalid. Reset the token in Discord Developer Portal and update .env.");
    return;
  }

  console.error("Failed to login:", error);
});
