const { createHash, randomBytes } = require("node:crypto");
const { PermissionFlagsBits } = require("discord.js");

const accessLifetimeMs = 60 * 60 * 1000;
const controlBodyLimit = 2048;

class SrAdminError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function readControlBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > controlBodyLimit) throw new SrAdminError(413, "요청이 너무 큽니다.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new SrAdminError(400, "요청 형식을 확인해 주세요.");
  }
}

function createSrAdmin({ guildId, getGuild, snapshot, control }) {
  const grants = new Map();

  function issue(guild, userId) {
    if (guild !== guildId) throw new SrAdminError(403, "설정된 서버에서만 연결할 수 있다냥.");

    for (const [hash, grant] of grants) {
      if (grant.userId === userId || grant.expiresAt <= Date.now()) grants.delete(hash);
    }
    const code = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + accessLifetimeMs;
    grants.set(hashToken(code), { userId, expiresAt });
    return code;
  }

  async function authorize(request) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization || "")?.[1];
    const hash = token && hashToken(token);
    const grant = hash && grants.get(hash);
    if (!grant || grant.expiresAt <= Date.now()) {
      if (hash) grants.delete(hash);
      throw new SrAdminError(401, "연결 코드가 잘못됐거나 만료됐습니다. /sr관리에서 다시 발급해 주세요.");
    }
    const guild = getGuild();
    if (!guild?.available) throw new SrAdminError(503, "봇이 디스코드 서버에 연결 중입니다.");
    const member = guild.members.cache.get(grant.userId)
      ?? await guild.members.fetch(grant.userId).catch(() => null);
    if (!member?.permissions.has(PermissionFlagsBits.Administrator)) {
      grants.delete(hash);
      throw new SrAdminError(403, "디스코드 관리자 권한이 필요합니다.");
    }
    return { guild, member, expiresAt: grant.expiresAt };
  }

  async function handle(request, response) {
    try {
      if (
        (request.url !== "/api/sr/state" || request.method !== "GET") &&
        (request.url !== "/api/sr/control" || request.method !== "POST")
      ) {
        throw new SrAdminError(404, "요청한 기능이 없습니다.");
      }
      const { guild, member, expiresAt } = await authorize(request);
      if (request.method === "GET") {
        sendJson(response, 200, { ...snapshot(guild, member), expiresAt });
        return;
      }
      const result = await control(guild, member, await readControlBody(request));
      sendJson(response, 200, { ...result, ...snapshot(guild, member), expiresAt });
    } catch (error) {
      if (error instanceof SrAdminError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        console.error("SR dashboard request failed:", error);
        sendJson(response, 500, { error: "봇이 요청을 처리하지 못했습니다." });
      }
    }
  }

  return { handle, issue };
}

module.exports = { createSrAdmin, SrAdminError };
