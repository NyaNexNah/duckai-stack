'use strict';

const { DuckAIError } = require('./errors');

const DEFAULT_FRONT = 'https://www.croxy.network';
const DEFAULT_TARGET = 'https://duck.ai';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

function decodeEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
}

function decodeServerEntry(entry) {
  const text = Buffer.from(String(entry), 'base64').toString('binary').trim();
  const json = /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0
    ? Buffer.from(text, 'hex').toString('utf8')
    : text;
  const data = JSON.parse(json);
  if (!data || !data.url) return null;
  return { id: data.id, name: data.name || null, url: data.url, origin: new URL(data.url).origin };
}

function parseSelector(html) {
  const match = html.match(/id="serverSelectorScript"[\s\S]*?>/);
  if (!match) throw new DuckAIError('croxy selector not found', { code: 'ERR_CROXY_WEB' });
  const tag = match[0];
  const attr = (name) => {
    const found = new RegExp(`data-${name}="([^"]*)"`).exec(tag);
    return found ? decodeEntities(found[1]) : null;
  };
  const parseJson = (name) => {
    const raw = attr(name);
    if (!raw) return null;
    try {
      return JSON.parse(raw.replace(/\\\//g, '/'));
    } catch {
      return null;
    }
  };
  const servers = (parseJson('ss') || []).map(decodeServerEntry).filter(Boolean);
  return {
    targetUrl: parseJson('u'),
    demo: attr('d') || '0',
    servers,
    frontOrigin: parseJson('fo'),
    csrf: parseJson('csrf'),
  };
}

class CroxyWebPool {
  constructor(options = {}) {
    this.front = options.front || process.env.CROXY_WEB_FRONT || DEFAULT_FRONT;
    this.targetOrigin = (options.targetOrigin || process.env.CROXY_WEB_TARGET || DEFAULT_TARGET).replace(/\/$/, '');
    this.size = Math.max(1, options.size == null ? 4 : Number(options.size));
    this.userAgent = options.userAgent || DEFAULT_UA;
    this.fetch = options.fetch || globalThis.fetch;
    this.dispatcher = options.dispatcher || null;
    this.timeout = options.timeout == null ? 20000 : Number(options.timeout);
    this.sessionTtlMs = options.sessionTtlMs == null ? 20 * 60 * 1000 : Number(options.sessionTtlMs);
    this.maxUses = options.maxUses == null ? 40 : Number(options.maxUses);
    this.debug =
      typeof options.debug === 'function'
        ? options.debug
        : options.debug
          ? (message) => console.error(message)
          : null;
    this.sessions = [];
    this._front = null;
    this._frontAt = 0;
    this._rr = 0;
    this._warming = null;
  }

  _log(message) {
    if (this.debug) this.debug(`[croxy-web] ${message}`);
  }

  _headers(extra = {}) {
    return {
      'user-agent': this.userAgent,
      accept: '*/*',
      ...extra,
    };
  }

  async _fetch(url, init = {}) {
    return this.fetch(url, {
      ...init,
      headers: this._headers(init.headers || {}),
      dispatcher: this.dispatcher || undefined,
      signal: init.signal || AbortSignal.timeout(this.timeout),
    });
  }

  async _frontState(force = false) {
    const age = Date.now() - this._frontAt;
    if (!force && this._front && age < 5 * 60 * 1000) return this._front;
    const response = await this._fetch(`${this.front}/_zh/`, { headers: { accept: 'text/html' } });
    const html = await response.text();
    const csrf = (html.match(/<input\s+name="csrf"\s+type="hidden"\s+value="([^"]*)"/) || [])[1];
    if (!csrf) throw new DuckAIError('croxy csrf not found', { code: 'ERR_CROXY_WEB' });
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(';')[0])
      .join('; ');
    this._front = { csrf, cookie };
    this._frontAt = Date.now();
    this._log(`front ready csrf=${csrf.slice(0, 8)}`);
    return this._front;
  }

  async _loadServers(force = false) {
    const front = await this._frontState(force);
    const response = await this._fetch(`${this.front}/_zh/servers`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: front.cookie,
        referer: `${this.front}/_zh/`,
      },
      body: new URLSearchParams({ url: `${this.targetOrigin}/`, csrf: front.csrf }),
    });
    const html = await response.text();
    const selector = parseSelector(html);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(';')[0])
      .join('; ') || front.cookie;
    const state = { ...selector, cookie };
    this._log(`servers=${selector.servers.length} front=${selector.frontOrigin}`);
    if (selector.servers.length === 0) {
      throw new DuckAIError('croxy web proxy returned no servers', { code: 'ERR_CROXY_WEB' });
    }
    return state;
  }

  async _createSession(server, state) {
    const ping = await this._fetch(server.url, { headers: { 'cache-control': 'no-store' } });
    const pingBody = await ping.text();
    if (!ping.ok || pingBody.trim() !== 'OK') {
      throw new DuckAIError(`croxy backend ${server.id} unavailable`, { code: 'ERR_CROXY_WEB_BACKEND' });
    }
    const response = await this._fetch(`${this.front}/requests?fso=`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: state.cookie,
        referer: `${this.front}/_zh/servers`,
        origin: this.front,
      },
      body: new URLSearchParams({
        url: `${this.targetOrigin}/`,
        proxyServerId: String(server.id),
        csrf: state.csrf,
        demo: state.demo || '0',
        frontOrigin: state.frontOrigin || this.front,
      }),
    });
    let cpc = response.headers
      .getSetCookie()
      .map((item) => item.split(';')[0])
      .find((item) => item.startsWith('__cpc=') && item.length > 8);
    const cpu = response.headers
      .getSetCookie()
      .map((item) => item.split(';')[0])
      .join('; ');
    if (!cpc && response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new DuckAIError('croxy session redirect missing', { code: 'ERR_CROXY_WEB' });
      const launched = await this._fetch(location, {
        redirect: 'manual',
        headers: { cookie: cpu, referer: `${this.front}/` },
      });
      cpc = launched.headers
        .getSetCookie()
        .map((item) => item.split(';')[0])
        .find((item) => item.startsWith('__cpc=') && item.length > 8);
    }
    if (!cpc) throw new DuckAIError('croxy session cookie missing', { code: 'ERR_CROXY_WEB' });
    const session = {
      id: server.id,
      name: server.name,
      backend: server.origin,
      cpc: cpc.slice('__cpc='.length),
      createdAt: Date.now(),
      lastUsed: 0,
      uses: 0,
      dead: false,
    };
    this._log(`session ready backend=${session.backend} id=${session.id}`);
    return session;
  }

  _aliveSessions() {
    const now = Date.now();
    return this.sessions.filter(
      (session) =>
        !session.dead &&
        now - session.createdAt < this.sessionTtlMs &&
        session.uses < this.maxUses,
    );
  }

  pick() {
    const alive = this._aliveSessions();
    if (alive.length === 0) return null;
    alive.sort((a, b) => a.lastUsed - b.lastUsed);
    return alive[0];
  }

  async warm(count = this.size) {
    if (this._warming) return this._warming;
    this._warming = this._warm(count).finally(() => {
      this._warming = null;
    });
    return this._warming;
  }

  _pruneSessions() {
    const alive = new Set(this._aliveSessions());
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => alive.has(session));
    return before - this.sessions.length;
  }

  async _warm(count = this.size) {
    this._pruneSessions();
    const target = Math.max(0, Number(count) || 0);
    const alive = this._aliveSessions().length;
    if (alive >= target) return this.sessions;
    const state = await this._loadServers();
    const used = new Set(this._aliveSessions().map((session) => session.id));
    const candidates = state.servers
      .filter((server) => !used.has(server.id))
      .map((server) => ({ server, order: Math.random() }))
      .sort((a, b) => a.order - b.order)
      .map((item) => item.server);
    const need = target - alive;
    const made = [];
    let index = 0;
    const workerCount = Math.min(3, need);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const slot = index++;
        if (slot >= need || slot >= candidates.length) return;
        const server = candidates[slot];
        try {
          const session = await this._createSession(server, state);
          made.push(session);
          this.sessions.push(session);
        } catch (error) {
          this._log(`warm failed ${server.id}: ${error.message}`);
        }
      }
    });
    await Promise.all(workers);
    return this.sessions;
  }

  async ensure(min = 1) {
    if (this._aliveSessions().length >= min) return;
    await this.warm(Math.max(this.size, min));
  }

  reportFailure(session, error) {
    if (!session) return;
    session.dead = true;
    session.error = error && error.message;
    this._log(`session dead backend=${session.backend}: ${session.error || 'unknown'}`);
    if (this.size > 0) {
      this.warm(this.size).catch(() => {});
    }
  }

  async fetchWithSession(session, url, init = {}) {
    const target = new URL(url);
    if (target.origin !== this.targetOrigin) {
      throw new DuckAIError(`unexpected target origin ${target.origin}`, { code: 'ERR_CROXY_WEB' });
    }
    session.lastUsed = Date.now();
    session.uses += 1;
    const cpo = Buffer.from(this.targetOrigin).toString('base64').replace(/=+$/, '');
    const targetUrl = `${session.backend}${target.pathname}${target.search}${target.search ? '&' : '?'}__cpo=${cpo}`;
    const headers = new Headers(init.headers || {});
    const existing = headers.get('cookie');
    headers.set('cookie', [existing, `__cpc=${session.cpc}`].filter(Boolean).join('; '));
    return this.fetch(targetUrl, {
      ...init,
      headers,
      dispatcher: this.dispatcher || undefined,
      signal: init.signal,
    });
  }

  get info() {
    return {
      enabled: true,
      front: this.front,
      targetOrigin: this.targetOrigin,
      size: this.size,
      sessions: this.sessions.map((session) => ({
        id: session.id,
        backend: session.backend,
        uses: session.uses,
        dead: !!session.dead,
        ageMs: Date.now() - session.createdAt,
      })),
    };
  }

  async close() {
    this.sessions = [];
  }
}

function createCroxyWebPool(options = {}) {
  return new CroxyWebPool(options);
}

module.exports = { CroxyWebPool, createCroxyWebPool, parseSelector, decodeServerEntry };
