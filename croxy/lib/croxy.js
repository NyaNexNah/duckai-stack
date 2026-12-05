'use strict';

const { DuckAIError } = require('./errors');

const CROXY_API_URL = 'https://www.croxy.network/api/config';
const CROXY_ROTATE_MS = 10 * 60 * 1000;
const CROXY_CONFIG_TIMEOUT_MS = 8000;
const CROXY_PROXY_SNI = process.env.CROXY_SNI || null;

function envProxy() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    null
  );
}

function decodeCroxyServer(entry) {
  if (entry && typeof entry === 'object') return normalizeCroxyServer(entry);
  const text = Buffer.from(String(entry), 'base64').toString('binary').trim();
  const isHex = /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0;
  const json = isHex ? Buffer.from(text, 'hex').toString('utf8') : text;
  let data;
  try {
    data = JSON.parse(json);
  } catch (error) {
    throw new DuckAIError(`failed to decode croxy server entry: ${error.message}`, {
      code: 'ERR_CROXY_CONFIG',
    });
  }
  return normalizeCroxyServer(data);
}

function normalizeCroxyServer(server) {
  const host = server && (server.proxyHost || server.host);
  const port = server && (server.proxyPort || server.port);
  if (!host || !port) return null;
  const secure = server.proxySecure !== undefined ? server.proxySecure !== false : server.secure !== false;
  return {
    id: server.id,
    host,
    port: Number(port),
    secure,
    username: server.proxyUsername || server.username || null,
    password: server.proxyPassword || server.password || null,
    origin: server.origin || null,
    sni: server.proxySni || server.sni || null,
  };
}

function croxyProxyUrl(server) {
  const scheme = server.secure ? 'https' : 'http';
  const auth = server.username
    ? `${encodeURIComponent(server.username)}:${encodeURIComponent(server.password || '')}@`
    : '';
  return `${scheme}://${auth}${server.host}:${server.port}`;
}

function sameServer(a, b) {
  return !!a && !!b && a.host === b.host && a.port === b.port;
}

async function fetchCroxyServers(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const apiUrl = options.apiUrl || CROXY_API_URL;
  const response = await fetchImpl(apiUrl, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'user-agent': options.userAgent || 'Mozilla/5.0',
      'cache-control': 'no-store',
      ...(options.headers || {}),
    },
    signal: options.signal || AbortSignal.timeout(options.timeout || CROXY_CONFIG_TIMEOUT_MS),
    ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
  });
  if (!response.ok) {
    throw new DuckAIError(`croxy config request failed (HTTP ${response.status})`, {
      code: 'ERR_CROXY_CONFIG',
      status: response.status,
    });
  }
  const data = await response.json();
  if (!data || data.status !== 'success' || !Array.isArray(data.result) || data.result.length === 0) {
    throw new DuckAIError('croxy config returned no servers', { code: 'ERR_CROXY_CONFIG', body: data });
  }
  const servers = data.result.map(decodeCroxyServer).filter(Boolean);
  if (servers.length === 0) {
    throw new DuckAIError('croxy config returned no usable servers', { code: 'ERR_CROXY_CONFIG', body: data });
  }
  return servers;
}

class CroxyProxyProvider {
  constructor(options = {}) {
    this.options = options;
    this.apiUrl = options.apiUrl || CROXY_API_URL;
    this.rotateMs = options.rotateMs == null ? CROXY_ROTATE_MS : options.rotateMs;
    this.fetch = options.fetch || globalThis.fetch;
    this.sni = options.sni || CROXY_PROXY_SNI;
    this.createAgent =
      options.createAgent ||
      ((url, server) => {
        const undici = require('undici');
        const sni = server && server.sni ? server.sni : null;
        return new undici.ProxyAgent({
          uri: url,
          ...(sni ? { proxyTls: { servername: sni } } : {}),
        });
      });
    this.configProxy = options.configProxy === undefined ? envProxy() : options.configProxy;
    this.servers = [];
    this.current = null;
    this.agent = null;
    this.fetchedAt = 0;
    this._loading = null;
    this._configDispatcher = null;
    this._configViaProxy = false;
    if (Array.isArray(options.servers) && options.servers.length > 0) {
      this.servers = options.servers.map(decodeCroxyServer).filter(Boolean);
      this._applyServer(this.servers[0]);
      this.fetchedAt = Date.now();
      if (!this.configProxy) this.configProxy = croxyProxyUrl(this.servers[0]);
    }
  }

  get proxyUrl() {
    return this.current ? croxyProxyUrl(this.current) : null;
  }

  get info() {
    return this.current
      ? { ...this.current, url: this.proxyUrl, fetchedAt: this.fetchedAt, rotateMs: this.rotateMs }
      : null;
  }

  _needsRefresh() {
    if (!this.agent || this.servers.length === 0) return true;
    return this.rotateMs >= 0 && Date.now() - this.fetchedAt >= this.rotateMs;
  }

  _applyServer(server) {
    const previous = this.agent;
    this.current = server;
    this.agent = this.createAgent(croxyProxyUrl(server), { ...server, sni: server.sni || this.sni });
    if (previous && typeof previous.close === 'function') {
      Promise.resolve()
        .then(() => previous.close())
        .catch(() => {});
    }
  }

  _selectServer(rotate) {
    if (this.servers.length === 0) return null;
    if (!rotate || !this.current) return this.servers[0];
    const index = this.servers.findIndex((server) => sameServer(server, this.current));
    if (index === -1) return this.servers[0];
    return this.servers[(index + 1) % this.servers.length];
  }

  _getConfigDispatcher() {
    if (!this._configDispatcher) {
      const undici = require('undici');
      this._configDispatcher = new undici.ProxyAgent(this.configProxy);
    }
    return this._configDispatcher;
  }

  async _loadConfig() {
    const base = { ...this.options, fetch: this.fetch, apiUrl: this.apiUrl };
    if (this.configProxy || this._configViaProxy) {
      this._configViaProxy = true;
      return fetchCroxyServers({ ...base, dispatcher: this._getConfigDispatcher() });
    }
    return fetchCroxyServers(base);
  }

  async refresh(options = {}) {
    if (this._loading) return this._loading;
    this._loading = (async () => {
      const servers = await this._loadConfig();
      const rotate = options.rotate != null ? options.rotate : this.servers.length > 0;
      this.servers = servers;
      const next = this._selectServer(rotate);
      this.fetchedAt = Date.now();
      this._applyServer(next);
      return servers;
    })().finally(() => {
      this._loading = null;
    });
    return this._loading;
  }

  async getAgent() {
    if (this._needsRefresh()) {
      await this.refresh({ rotate: this.servers.length > 0 });
    }
    return this.agent;
  }

  async rotate() {
    await this.refresh({ rotate: true });
    return this.info;
  }

  async close() {
    if (this.agent && typeof this.agent.close === 'function') await this.agent.close();
    if (this._configDispatcher && typeof this._configDispatcher.close === 'function') {
      await this._configDispatcher.close();
    }
    this.agent = null;
    this._configDispatcher = null;
  }
}

function createCroxyProxy(options = {}) {
  if (options instanceof CroxyProxyProvider) return options;
  return new CroxyProxyProvider(options === true ? {} : options);
}

module.exports = {
  CROXY_API_URL,
  CROXY_ROTATE_MS,
  CROXY_CONFIG_TIMEOUT_MS,
  CROXY_PROXY_SNI,
  CroxyProxyProvider,
  createCroxyProxy,
  fetchCroxyServers,
  decodeCroxyServer,
  croxyProxyUrl,
};
