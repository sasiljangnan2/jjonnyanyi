const WebSocket = require("ws");
const { normalizeYouTubeUrl } = require("./song-requests");

class LavalinkError extends Error {
  constructor(code, status) {
    super(`Lavalink: ${code}${status ? ` (HTTP ${status})` : ""}`);
    this.name = "LavalinkError";
    this.tool = "lavalink";
    this.code = code;
  }
}

function sourceError(exception) {
  const detail = [exception?.message, exception?.cause].join(" ");
  if (/confirm you.re not a bot|requires login|sign.in to confirm|\b429\b|too many requests/i.test(detail)) {
    return new LavalinkError("source-limited");
  }
  if (/unavailable|private video|age.restricted|members.only/i.test(detail)) return new LavalinkError("no-track");
  return new LavalinkError("source-failed");
}

class LavalinkClient {
  constructor({ url, password, userId }) {
    try {
      this.url = new URL(url);
    } catch {
      throw new LavalinkError("config");
    }
    if (!["http:", "https:"].includes(this.url.protocol) || this.url.username || this.url.password ||
        this.url.pathname !== "/" || this.url.search || this.url.hash || !password?.trim() || /[\r\n]/.test(password)) {
      throw new LavalinkError("config");
    }
    this.password = password;
    this.userId = userId;
    this.node = null;
  }

  connect() {
    if (this.node) return this.node.ready;
    const controller = new AbortController();
    const node = { id: null, signal: controller.signal, listeners: new Map() };
    this.node = node;
    node.ready = new Promise((resolve, reject) => {
      let socket;
      const timeout = setTimeout(() => fail(new LavalinkError("offline")), 12_000);
      timeout.unref();
      const fail = (error) => {
        clearTimeout(timeout);
        if (node.signal.aborted) return;
        if (this.node === node) this.node = null;
        controller.abort(error);
        reject(error);
        socket?.terminate();
      };

      const address = new URL("/v4/websocket", this.url);
      address.protocol = this.url.protocol === "https:" ? "wss:" : "ws:";
      try {
        socket = new WebSocket(address, {
          headers: { Authorization: this.password, "User-Id": this.userId, "Client-Name": "jjonnyanyi/1.0.0" },
          handshakeTimeout: 10_000,
          maxPayload: 1024 * 1024,
        });
      } catch {
        fail(new LavalinkError("config"));
        return;
      }
      node.socket = socket;
      socket.on("unexpected-response", (_, response) => {
        response.resume();
        const status = response.statusCode;
        fail(new LavalinkError(status === 401 || status === 403 ? "auth" : "offline", status));
      });
      socket.on("close", () => fail(new LavalinkError("offline")));
      socket.on("error", () => fail(new LavalinkError("offline")));
      socket.on("message", (data) => {
        let packet;
        try { packet = JSON.parse(data.toString()); } catch { return; }
        if (node.signal.aborted) return;
        if (packet?.op === "ready" && !node.id && typeof packet.sessionId === "string" && packet.sessionId) {
          clearTimeout(timeout);
          node.id = packet.sessionId;
          resolve(node);
        } else if (packet?.guildId) {
          node.listeners.get(packet.guildId)?.(packet);
        }
      });
    });
    return node.ready;
  }

  async request(method, path, body, signal, ignoreMissing = false) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(12_000);
    try {
      const response = await fetch(new URL(path, this.url), {
        method,
        headers: { Authorization: this.password, ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.status === 204 || (ignoreMissing && response.status === 404)) return;
      if (!response.ok) {
        await response.body?.cancel();
        const status = response.status;
        throw new LavalinkError(status === 401 || status === 403 ? "auth" : "offline", status);
      }
      return await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LavalinkError) throw error;
      throw new LavalinkError("offline");
    }
  }

  openVoice(guild, channelId, options) {
    return new LavalinkVoice(this, guild, channelId, options);
  }
}

function voicePayload(guildId, channelId) {
  return { op: 4, d: { guild_id: guildId, channel_id: channelId, self_mute: false, self_deaf: true } };
}

class LavalinkVoice {
  constructor(client, guild, channelId, { after, onLost } = {}) {
    this.client = client;
    this.guildId = guild.id;
    this.channelId = channelId;
    this.onLost = onLost;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.position = 0;
    this.voiceWrite = Promise.resolve();
    this.trackWrite = Promise.resolve();
    this.ready = this.connect(guild, after).catch((error) => {
      void this.close(error);
      throw error;
    });
  }

  async connect(guild, after) {
    await after;
    this.signal.throwIfAborted();
    const node = await this.client.connect();
    this.signal.throwIfAborted();
    node.signal.throwIfAborted();
    this.node = node;
    this.path = `/v4/sessions/${encodeURIComponent(node.id)}/players/${encodeURIComponent(this.guildId)}`;
    this.onNodeLost = () => this.lose(node.signal.reason);
    node.signal.addEventListener("abort", this.onNodeLost, { once: true });
    node.listeners.set(this.guildId, (packet) => {
      if (packet.op === "playerUpdate" && this.onTrackEvent) this.position = packet.state?.position ?? 0;
      if (packet.type === "WebSocketClosedEvent") this.lose(new LavalinkError("voice-closed"));
      else this.onTrackEvent?.(packet);
    });

    let state;
    let server;
    let lastVoice;
    const { promise, resolve, reject } = Promise.withResolvers();
    const onAbort = () => reject(this.signal.reason);
    const timeout = setTimeout(() => reject(new LavalinkError("voice")), 20_000);
    timeout.unref();
    this.signal.addEventListener("abort", onAbort, { once: true });
    const syncVoice = () => {
      if (!state || !server || this.signal.aborted) return;
      const voice = { sessionId: state.session_id, channelId: state.channel_id, token: server.token, endpoint: server.endpoint };
      if (lastVoice && Object.keys(voice).every((key) => voice[key] === lastVoice[key])) return;
      lastVoice = voice;
      this.voiceWrite = this.voiceWrite.then(() => {
        this.signal.throwIfAborted();
        this.playerTouched = true;
        return this.client.request("PATCH", this.path, { voice }, node.signal);
      });
      this.voiceWrite.then(resolve, (error) => {
        reject(error);
        if (this.connected) this.lose(error);
      });
    };
    try {
      this.adapter = guild.voiceAdapterCreator({
        onVoiceServerUpdate: (data) => {
          server = data.endpoint && data.token ? data : null;
          syncVoice();
        },
        onVoiceStateUpdate: (data) => {
          if (data.channel_id !== this.channelId) {
            if (state) this.lose(new LavalinkError("voice-left"));
            return;
          }
          state = data.session_id ? data : null;
          syncVoice();
        },
        destroy: () => this.lose(new LavalinkError("voice-closed")),
      });
      if (!this.adapter.sendPayload(voicePayload(this.guildId, this.channelId))) throw new LavalinkError("voice");
      this.joined = true;
      await promise;
      this.signal.throwIfAborted();
      this.connected = true;
    } finally {
      clearTimeout(timeout);
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  async play(url, id, songSignal, onPlaying) {
    await this.ready;
    const signal = AbortSignal.any([this.signal, songSignal]);
    signal.throwIfAborted();
    const canonicalUrl = normalizeYouTubeUrl(url);
    if (!canonicalUrl) throw new LavalinkError("no-track");
    const loaded = await this.client.request("GET", `/v4/loadtracks?${new URLSearchParams({ identifier: canonicalUrl })}`, undefined, signal);
    signal.throwIfAborted();
    if (loaded?.loadType === "error") throw sourceError(loaded.data);
    if (loaded?.loadType !== "track" || !loaded.data?.encoded) throw new LavalinkError("no-track");

    this.position = 0;
    let started = false;
    let finished = false;
    const { promise, resolve, reject } = Promise.withResolvers();
    // A track event can arrive before the PATCH response.
    promise.catch(() => {});
    const timeout = setTimeout(() => reject(new LavalinkError("start-timeout")), 45_000);
    timeout.unref();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    this.onTrackEvent = (event) => {
      if (signal.aborted || event.track?.userData?.srId !== id) return;
      if (event.type === "TrackStartEvent" && !started) {
        started = true;
        clearTimeout(timeout);
        onPlaying(loaded.data.info?.title);
      } else if (event.type === "TrackEndEvent") {
        if (started && event.reason === "finished") {
          finished = true;
          resolve();
        } else reject(new LavalinkError("source-failed"));
      } else if (event.type === "TrackExceptionEvent") reject(sourceError(event.exception));
      else if (event.type === "TrackStuckEvent") reject(new LavalinkError("start-timeout"));
    };
    try {
      // Let an in-flight start settle before issuing a stop on skip/abort.
      this.trackWrite = this.client.request("PATCH", this.path, {
        track: { encoded: loaded.data.encoded, userData: { srId: id } },
      }, this.node.signal);
      await this.trackWrite;
      await promise;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      this.onTrackEvent = null;
      if (!finished && !this.signal.aborted) {
        this.trackWrite = this.client.request("PATCH", this.path, { track: { encoded: null } }, this.node.signal);
        await this.trackWrite.catch((error) => this.lose(error));
      }
    }
  }

  lose(error) {
    if (this.signal.aborted) return;
    void this.close(error);
    if (this.connected) this.onLost?.(error);
  }

  close(error = new LavalinkError("voice-closed")) {
    if (this.closing) return this.closing;
    this.controller.abort(error);
    if (this.adapter) {
      // Don't send a leave if a moderator already moved/disconnected the bot.
      if (this.joined && error?.code !== "voice-left") this.adapter.sendPayload(voicePayload(this.guildId, null));
      this.adapter.destroy();
      this.adapter = null;
    }
    this.node?.signal.removeEventListener("abort", this.onNodeLost);
    this.node?.listeners.delete(this.guildId);
    this.closing = Promise.allSettled([this.voiceWrite, this.trackWrite]).then(async () => {
      if (this.playerTouched && this.node && !this.node.signal.aborted) {
        await this.client.request("DELETE", this.path, undefined, this.node.signal, true).catch(() => {});
      }
    });
    return this.closing;
  }
}

module.exports = { LavalinkClient, LavalinkError };
