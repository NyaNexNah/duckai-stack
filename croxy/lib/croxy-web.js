'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { DuckAIError } = require('./errors');

const DEFAULT_FRONTS = [
  'https://www.croxyproxy.com',
  'https://www.croxyproxy.net',
  'https://www.datatech.icu',
  'https://croxy.network',
  'https://croxyproxy.com',
  'https://www.croxy.network',
];
const DEFAULT_LOCALES = ['ja', 'zh'];
const DEFAULT_FALLBACK_IPS = [
  { host: 'www.croxyproxy.com', ip: '172.67.158.52' },
  { host: 'www.croxyproxy.com', ip: '104.21.90.167' },
  { host: 'www.croxyproxy.net', ip: '104.21.3.12' },
  { host: 'www.croxyproxy.net', ip: '172.67.130.3' },
  { host: 'www.datatech.icu', ip: '188.114.97.0' },
  { host: 'www.datatech.icu', ip: '188.114.96.0' },
  { host: 'www.croxy.network', ip: '172.67.162.28' },
  { host: 'www.croxy.network', ip: '104.21.10.16' },
  { host: 'croxy.network', ip: '172.67.162.28' },
  { host: 'croxyproxy.com', ip: '172.67.158.52' },
];
const DEFAULT_TARGET = 'https://duck.ai';
const FRONT_CACHE_MS = 5 * 60 * 1000;

function splitList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeOrigin(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function normalizeHost(value) {
  return String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/[/:].*$/, '');
}

function parseFallbackIps(value) {
  const items = splitList(value);
  if (items.length === 0) return DEFAULT_FALLBACK_IPS;
  return items
    .map((item) => {
      const separator = item.includes('=') ? '=' : '@';
      const index = item.indexOf(separator);
      if (index === -1) return null;
      const host = normalizeHost(item.slice(0, index));
      const ip = item.slice(index + 1).trim();
      return host && ip ? { host, ip } : null;
    })
    .filter(Boolean);
}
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
    const envFronts = splitList(process.env.CROXY_WEB_FRONTS);
    const explicitFront = splitList(options.fronts || options.front || process.env.CROXY_WEB_FRONT);
    const fronts = explicitFront.length > 0
      ? explicitFront
      : envFronts.length > 0
        ? envFronts
        : DEFAULT_FRONTS;
    this.fronts = [...new Set(fronts.map(normalizeOrigin).filter(Boolean))];
    const locales = splitList(options.locales || options.locale || process.env.CROXY_WEB_LOCALE);
    this.locales = [...new Set((locales.length > 0 ? locales : DEFAULT_LOCALES).map((item) => item.replace(/^\/+|\/+$/g, '')))];
    this.front = this.fronts[0];
    this.locale = this.locales[0];
    this.targetOrigin = (options.targetOrigin || process.env.CROXY_WEB_TARGET || DEFAULT_TARGET).replace(/\/$/, '');
    this.size = Math.max(1, options.size == null ? 4 : Number(options.size));
    this.userAgent = options.userAgent || DEFAULT_UA;
    this.fetch = options.fetch || globalThis.fetch;
    this.dispatcher = options.dispatcher || null;
    this.timeout = options.timeout == null ? 20000 : Number(options.timeout);
    this.probeTimeout = Math.max(1000, Number(options.probeTimeout || process.env.CROXY_WEB_PROBE_TIMEOUT || 10000));
    this.fallbackIps = options.fallbackIps || parseFallbackIps(process.env.CROXY_WEB_IPS);
    this.stateFile = options.stateFile || process.env.CROXY_WEB_STATE_FILE || path.join(process.cwd(), 'data', 'croxy_front.json');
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
    this._ipFallback = null;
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

  _rawHttps(ip, host, pathAndQuery, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    let body = init.body;
    if (body != null && !Buffer.isBuffer(body)) body = String(body);
    const headers = this._headers(init.headers || {});
    delete headers.host;
    delete headers.Host;
    headers.host = host;
    if (body != null) headers['content-length'] = Buffer.byteLength(body);
    const timeoutMs = Math.max(1000, Number(init.timeoutMs || this.timeout));
    const signal = init.signal;
    return new Promise((resolve, reject) => {
      const request = https.request(
        {
          host: ip,
          port: 443,
          path: pathAndQuery,
          method,
          servername: host,
          headers,
          timeout: timeoutMs,
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolve(this._wrapRawResponse(response.statusCode, response.headers, Buffer.concat(chunks))));
        },
      );
      if (signal) {
        const onAbort = () => request.destroy(new Error('aborted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.on('error', reject);
      if (body != null) request.write(body);
      request.end();
    });
  }

  _wrapRawResponse(status, rawHeaders, buffer) {
    const headers = {};
    for (const [name, value] of Object.entries(rawHeaders || {})) headers[name.toLowerCase()] = value;
    const get = (name) => {
      const value = headers[String(name).toLowerCase()];
      return Array.isArray(value) ? value.join(', ') : value == null ? null : value;
    };
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get,
        getSetCookie: () => {
          const value = headers['set-cookie'];
          return Array.isArray(value) ? value : value ? [value] : [];
        },
      },
      text: async () => buffer.toString('utf8'),
      json: async () => JSON.parse(buffer.toString('utf8')),
    };
  }

  async _fetch(url, init = {}) {
    const fallback = this._ipFallback;
    if (fallback) {
      let parsed = null;
      try {
        parsed = new URL(url);
      } catch {}
      if (parsed && parsed.hostname === fallback.host) {
        return this._rawHttps(fallback.ip, fallback.host, `${parsed.pathname}${parsed.search}`, init);
      }
    }
    return this.fetch(url, {
      ...init,
      headers: this._headers(init.headers || {}),
      dispatcher: this.dispatcher || undefined,
      signal: init.signal || AbortSignal.timeout(this.timeout),
    });
  }

  _cookieHeader(response) {
    const getSetCookie = response.headers && response.headers.getSetCookie;
    if (typeof getSetCookie !== 'function') return '';
    return getSetCookie
      .call(response.headers)
      .map((item) => item.split(';')[0])
      .join('; ');
  }

  _loadSavedFront() {
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!data || typeof data.front !== 'string' || !data.front) return null;
      const front = normalizeOrigin(data.front);
      const locale = data.locale ? String(data.locale).replace(/^\/+|\/+$/g, '') : this.locales[0];
      if (data.ip) {
        const host = normalizeHost(data.host) || new URL(front).hostname;
        return { front, locale, ip: String(data.ip), host };
      }
      return { front, locale };
    } catch {
      return null;
    }
  }

  _persistSelection(selection) {
    const payload = {
      front: normalizeOrigin(selection.front),
      locale: selection.locale || this.locales[0],
      ...(selection.ip ? { ip: selection.ip, host: selection.host } : {}),
      updatedAt: new Date().toISOString(),
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      let current = null;
      try {
        current = fs.readFileSync(this.stateFile, 'utf8');
      } catch {}
      if (current === text) return;
      const temp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, text, { mode: 0o600 });
      fs.renameSync(temp, this.stateFile);
      this._log(`saved front ${payload.front}/${payload.locale}${payload.ip ? ` via ${payload.ip}` : ''}`);
    } catch (error) {
      this._log(`failed to save front state: ${error.message}`);
    }
  }

  async _probeFront(base, locale, ipEntry = null, parentSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.probeTimeout);
    const onAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort();
      else parentSignal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const response = ipEntry
        ? await this._rawHttps(ipEntry.ip, ipEntry.host, `/_${locale}/`, {
            headers: { accept: 'text/html' },
            signal: controller.signal,
            timeoutMs: this.probeTimeout,
          })
        : await this.fetch(`${base}/_${locale}/`, {
            headers: this._headers({ accept: 'text/html' }),
            dispatcher: this.dispatcher || undefined,
            signal: controller.signal,
          });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const html = await response.text();
      const csrf = (html.match(/<input\s+name="csrf"\s+type="hidden"\s+value="([^"]*)"/) || [])[1];
      if (!csrf) throw new Error('csrf not found');
      return { csrf, cookie: this._cookieHeader(response), base, locale };
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort);
    }
  }

  async _raceSelections(selections) {
    if (!selections || selections.length === 0) return null;
    const controller = new AbortController();
    const attempts = selections.map(async (selection) => {
      const base = normalizeOrigin(selection.front);
      const locale = String(selection.locale || this.locales[0]).replace(/^\/+|\/+$/g, '');
      const ipEntry = selection.ip
        ? { ip: selection.ip, host: normalizeHost(selection.host) || new URL(base).hostname }
        : null;
      const state = await this._probeFront(base, locale, ipEntry, controller.signal);
      controller.abort();
      return { selection: { ...selection, front: base, locale }, state };
    });
    try {
      return await Promise.any(attempts);
    } catch (error) {
      const errors = error && error.errors ? error.errors.map((item) => item.message) : [error.message];
      this._log(`probe failed: ${[...new Set(errors)].join(' | ')}`);
      return null;
    }
  }

  async _frontState(force = false) {
    const age = Date.now() - this._frontAt;
    if (!force && this._front && age < FRONT_CACHE_MS) return this._front;
    this._ipFallback = null;
    const primary = this.locales[0];
    const groups = [];
    const saved = this._loadSavedFront();
    if (saved) groups.push([saved]);
    groups.push(this.fronts.map((front) => ({ front, locale: primary })));
    groups.push(this.fallbackIps.map((entry) => ({ front: `https://${entry.host}`, locale: primary, ip: entry.ip, host: entry.host })));
    for (const locale of this.locales.slice(1)) {
      groups.push(this.fronts.map((front) => ({ front, locale })));
      groups.push(this.fallbackIps.map((entry) => ({ front: `https://${entry.host}`, locale, ip: entry.ip, host: entry.host })));
    }
    const failures = [];
    for (const group of groups) {
      const result = await this._raceSelections(group);
      if (!result) {
        failures.push(`${group.length} candidates failed`);
        continue;
      }
      const { selection, state } = result;
      this.front = selection.front;
      this.locale = selection.locale;
      this._ipFallback = selection.ip ? { ip: selection.ip, host: normalizeHost(selection.host) || new URL(selection.front).hostname } : null;
      this._front = state;
      this._frontAt = Date.now();
      this._persistSelection(selection);
      this._log(`front ready ${this.front}/${this.locale}${selection.ip ? ` via ${selection.ip}` : ''} csrf=${state.csrf.slice(0, 8)}`);
      return state;
    }
    throw new DuckAIError(`croxy front unavailable (${failures.join('; ')})`, { code: 'ERR_CROXY_WEB' });
  }

  async _loadServers(force = false) {
    const front = await this._frontState(force);
    let response;
    try {
      response = await this._fetch(`${this.front}/_${this.locale}/servers`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: front.cookie,
          referer: `${this.front}/_${this.locale}/`,
        },
        body: new URLSearchParams({ url: `${this.targetOrigin}/`, csrf: front.csrf }),
      });
    } catch (error) {
      this._frontAt = 0;
      throw new DuckAIError(`croxy servers request failed: ${error.message}`, { code: 'ERR_CROXY_WEB' });
    }
    if (!response.ok) {
      this._frontAt = 0;
      throw new DuckAIError(`croxy servers request failed (HTTP ${response.status})`, { code: 'ERR_CROXY_WEB' });
    }
    const html = await response.text();
    let selector;
    try {
      selector = parseSelector(html);
    } catch (error) {
      this._frontAt = 0;
      throw error;
    }
    const cookie = this._cookieHeader(response) || front.cookie;
    const state = { ...selector, cookie };
    this._log(`servers=${selector.servers.length} front=${this.front}/${this.locale}`);
    if (selector.servers.length === 0) {
      this._frontAt = 0;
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
        referer: `${this.front}/_${this.locale}/servers`,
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
    const workerCount = Math.min(3, Math.max(1, candidates.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (made.length < need) {
        const slot = index++;
        if (slot >= candidates.length) return;
        const server = candidates[slot];
        try {
          const session = await this._createSession(server, state);
          if (made.length < need) {
            made.push(session);
            this.sessions.push(session);
          }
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
      locale: this.locale,
      fronts: this.fronts,
      viaIp: this._ipFallback ? this._ipFallback.ip : null,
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

module.exports = {
  CroxyWebPool,
  createCroxyWebPool,
  parseSelector,
  decodeServerEntry,
  DEFAULT_FRONTS,
  DEFAULT_FALLBACK_IPS,
  DEFAULT_LOCALES,
};
