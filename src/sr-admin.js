const { createHash, createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { PermissionFlagsBits } = require("discord.js");

const accessLifetimeMs = 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
const sessionLifetimeMs = 30 * dayMs;
const renewWithinMs = 7 * dayMs;
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const sessionPattern = /^sr1\.([A-Za-z0-9_-]{1,300})\.([A-Za-z0-9_-]{43})$/;
const controlBodyLimit = 2048;
const memberActions = new Set(["add", "remove", "skip"]);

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

function createSrAdmin({ guildId, sessionSecret, getGuild, view, snapshot, control, now = Date.now }) {
  const grants = new Map();
  // Separate the SR signing key from the bot's login credential. A bot restart
  // keeps the key stable; changing that credential invalidates old sessions.
  const sessionKey = createHmac("sha256", sessionSecret).update("jjonnyanyi/sr-admin/session/v1").digest();
  const sign = (encoded) => createHmac("sha256", sessionKey).update(encoded).digest("base64url");

  function newSession(userId, scope) {
    const expiresAt = now() + sessionLifetimeMs;
    const encoded = Buffer.from(JSON.stringify({ guildId, userId, expiresAt, scope })).toString("base64url");
    return { sessionToken: `sr1.${encoded}.${sign(encoded)}`, expiresAt };
  }

  function readSession(token) {
    const match = sessionPattern.exec(token);
    if (!match) return null;
    const [, encoded, signature] = match;
    if (!timingSafeEqual(Buffer.from(sign(encoded)), Buffer.from(signature))) return null;
    try {
      const grant = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      // Tokens issued before member connections were all administrator tokens.
      const scope = grant.scope === undefined ? "admin" : grant.scope;
      if (grant.guildId === guildId && typeof grant.userId === "string" && /^\d{17,20}$/.test(grant.userId) &&
          Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > now() &&
          (scope === "admin" || scope === "member")) return { ...grant, scope };
    } catch { /* Malformed sessions are invalid. */ }
    return null;
  }

  function issue(guild, userId, scope = "admin") {
    if (guild !== guildId) throw new SrAdminError(403, "설정된 서버에서만 연결할 수 있다냥.");
    if (scope !== "admin" && scope !== "member") throw new SrAdminError(400, "지원하지 않는 연결입니다.");

    for (const [hash, grant] of grants) {
      if ((grant.userId === userId && grant.scope === scope) || grant.expiresAt <= now()) grants.delete(hash);
    }
    const code = randomBytes(32).toString("base64url");
    const expiresAt = now() + accessLifetimeMs;
    grants.set(hashToken(code), { userId, scope, expiresAt });
    return code;
  }

  const invalidGrant = () => new SrAdminError(401, "연결이 만료됐거나 코드가 잘못됐습니다. 디스코드에서 연결 코드를 다시 발급해 주세요.");

  async function authorize(request, exchange) {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,350})$/.exec(request.headers.authorization || "")?.[1] ?? "";
    const hash = exchange && codePattern.test(token) ? hashToken(token) : null;
    const signed = !exchange && readSession(token);
    const grant = signed || (hash && grants.get(hash));
    if (!grant || grant.expiresAt <= now()) {
      if (hash) grants.delete(hash);
      throw invalidGrant();
    }
    const guild = getGuild();
    if (!guild?.available) throw new SrAdminError(503, "봇이 디스코드 서버에 연결 중입니다.");
    const renew = signed && grant.expiresAt - now() <= renewWithinMs;
    const force = exchange || renew || request.method === "POST";
    let member;
    try {
      member = force ? await guild.members.fetch({ user: grant.userId, force: true })
        : guild.members.cache.get(grant.userId) ?? await guild.members.fetch(grant.userId);
    } catch (error) {
      if (error?.status !== 404) throw new SrAdminError(503, "디스코드 서버의 권한을 지금 확인하지 못했습니다.");
    }
    const scope = grant.scope;
    if (!member || (scope === "admin" && !member.permissions.has(PermissionFlagsBits.Administrator))) {
      if (hash) grants.delete(hash);
      throw new SrAdminError(403, scope === "admin" ? "디스코드 관리자 권한이 필요합니다." : "디스코드 서버 멤버만 곡을 조작할 수 있습니다.");
    }
    if (exchange) {
      if (grants.get(hash) !== grant || grant.expiresAt <= now()) throw invalidGrant();
      grants.delete(hash);
    }
    const session = exchange || renew ? newSession(grant.userId, scope) : { expiresAt: grant.expiresAt };
    return { guild, member, scope, session };
  }

  async function handle(request, response) {
    try {
      if (request.url === "/api/sr/view") {
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          throw new SrAdminError(405, "곡 목록은 조회만 할 수 있습니다.");
        }
        if (!getGuild()?.available) throw new SrAdminError(503, "봇이 디스코드 서버에 연결 중입니다.");
        sendJson(response, 200, view());
        return;
      }
      const exchange = request.url === "/api/sr/session" && request.method === "POST";
      if (
        !exchange &&
        (request.url !== "/api/sr/state" || request.method !== "GET") &&
        (request.url !== "/api/sr/control" || request.method !== "POST")
      ) {
        throw new SrAdminError(404, "요청한 기능이 없습니다.");
      }
      const { guild, member, scope, session } = await authorize(request, exchange);
      if (exchange || request.method === "GET") {
        sendJson(response, 200, { ...snapshot(guild, member, scope), ...session });
        return;
      }
      const body = await readControlBody(request);
      if (scope === "member" && !memberActions.has(body.action)) {
        throw new SrAdminError(403, "멤버는 곡 추가·삭제·건너뛰기만 할 수 있습니다.");
      }
      const result = await control(guild, member, body, scope);
      sendJson(response, 200, { ...result, ...snapshot(guild, member, scope), ...session });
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
