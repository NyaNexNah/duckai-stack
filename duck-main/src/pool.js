'use strict';

const { DuckAIClient } = require('./client');
const { CookieJar } = require('./cookies');
const { DuckAIError } = require('./errors');
const { createCroxyWebPool } = require('../../croxy');
const { MODELS, FREE_MODELS, findModel: findModelInfo } = require('./models');

function isSessionError(error) {
  if (!error) return false;
  if (error.status === 418) return true;
  if (error.code === 'ERR_CAPTCHA_UNAVAILABLE') return true;
  if (error.code === 'ERR_CAPTCHA_SOLVE') return true;
  if (error.code === 'ERR_CAPTCHA_REJECTED') return true;
  const message = String(error.message || '');
  return message.includes('croxy') || message.includes('__cpc') || message.includes('backend');
}

class DuckAIPool {
  constructor(clientOptions = {}, options = {}) {
    this.clientOptions = clientOptions;
    this.options = options;
    this.size = Math.max(1, options.size == null ? 4 : Number(options.size));
    this.spare = Math.max(0, options.spare == null ? 2 : Number(options.spare));
    this.target = this.size + this.spare;
    this.maxRetries = options.maxRetries == null ? 2 : options.maxRetries;
    const debug = options.debug == null ? clientOptions.debug : options.debug;
    this.debug = typeof debug === 'function' ? debug : debug ? (message) => console.error(message) : null;
    this.web =
      options.web ||
      createCroxyWebPool({
        front: options.front,
        targetOrigin: options.targetOrigin,
        size: this.target,
        dispatcher: options.dispatcher,
        debug: this.debug,
        timeout: options.timeout == null ? clientOptions.timeout : options.timeout,
      });
    this.entries = [];
    this._warming = null;
    this._rr = 0;
  }

  _log(message) {
    if (this.debug) this.debug(`[pool] ${message}`);
  }

  _newEntry(session, standby = false) {
    const client = new DuckAIClient({
      ...this.clientOptions,
      cookieJar: new CookieJar(),
      fetch: (url, init) => this.web.fetchWithSession(session, url, init),
      dispatcher: null,
      proxy: null,
      croxy: false,
      debug: this.debug,
    });
    return { session, client, lastUsed: 0, warm: false, standby, busy: false };
  }

  async _warmEntry(entry) {
    if (entry.warm) return entry;
    await entry.client.bootstrap();
    await entry.client._fetchProof();
    try {
      await entry.client.chat({ prompt: 'hi', maxRetries: 0, timeout: 60000 });
    } catch (error) {
      this._log(`warm chat failed backend=${entry.session.backend}: ${error.message}`);
      throw error;
    }
    entry.warm = true;
    entry.lastUsed = Date.now();
    this._log(`warm backend=${entry.session.backend} id=${entry.session.id}`);
    return entry;
  }

  async warm(count = this.target) {
    if (this._warming) return this._warming;
    this._warming = (async () => {
      this._prune();
      await this.web.warm(count);
      this._prune();
      const known = new Set(this.entries.map((entry) => entry.session));
      const sessions = typeof this.web._aliveSessions === 'function' ? this.web._aliveSessions() : this.web.sessions;
      const fresh = sessions.filter((session) => !known.has(session));
      let active = this.entries.filter((entry) => !entry.standby).length;
      const made = fresh.map((session) => {
        const standby = active >= this.size;
        if (!standby) active += 1;
        return this._newEntry(session, standby);
      });
      this.entries.push(...made);
      const failed = [];
      await Promise.all(made.map((entry) => this._warmEntry(entry).catch((error) => {
        failed.push({ entry, error });
        this._log(`warm failed backend=${entry.session.backend}: ${error.message}`);
      })));
      if (failed.length) {
        for (const { entry, error } of failed) {
          const index = this.entries.indexOf(entry);
          if (index >= 0) this.entries.splice(index, 1);
          this.web.reportFailure(entry.session, error);
        }
        if (this.entries.length < this.target) {
          setTimeout(() => this.warm(this.target).catch(() => {}), 1000);
        }
      }
      return this.entries;
    })().finally(() => {
      this._warming = null;
    });
    return this._warming;
  }

  _prune() {
    const alive = new Set(this.web._aliveSessions());
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => alive.has(entry.session));
    return before - this.entries.length;
  }

  _replenish() {
    this._prune();
    this._promoteStandby();
    if (this.entries.length < this.target) this.warm().catch(() => {});
  }

  _promoteStandby() {
    if (this.entries.filter((entry) => !entry.standby).length >= this.size) return;
    const standby = this.entries.filter((entry) => entry.standby).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (standby) standby.standby = false;
  }

  async next() {
    this._replenish();
    if (this.entries.length === 0) await this.warm(this.target);
    let candidates = this.entries.filter((entry) => !entry.standby && !entry.busy);
    if (candidates.length === 0) {
      this._promoteStandby();
      candidates = this.entries.filter((entry) => !entry.busy);
    }
    if (candidates.length === 0) {
      throw new DuckAIError('all croxy web proxy sessions are busy', { code: 'ERR_POOL_BUSY', status: 429 });
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed);
    const entry = candidates[0];
    entry.lastUsed = Date.now();
    entry.busy = true;
    return entry;
  }

  _drop(entry, error) {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    this.web.reportFailure(entry.session, error);
    this._replenish();
  }

  async _run(method, args, options = {}) {
    const maxRetries = options.maxRetries == null ? this.maxRetries : options.maxRetries;
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (this.entries.length === 0) await this.warm(this.target);
      if (this.entries.length === 0) break;
      const entry = await this.next();
      const startedAt = Date.now();
      this._log(
        `run ${method} backend=${entry.session.backend} id=${entry.session.id} warm=${entry.warm}`,
      );
      try {
        if (!entry.warm) await this._warmEntry(entry);
        const result = await entry.client[method](...args);
        entry.lastUsed = Date.now();
        this._log(
          `done ${method} backend=${entry.session.backend} id=${entry.session.id} in ${Date.now() - startedAt}ms`,
        );
        this._replenish();
        return result;
      } catch (error) {
        lastError = error;
        if (!isSessionError(error) || attempt >= maxRetries) throw error;
        this._log(`rotating after ${method} ${error.code || error.status || error.message}`);
        this._drop(entry, error);
      } finally {
        entry.busy = false;
      }
    }
    throw lastError || new DuckAIError('pool exhausted', { code: 'ERR_CROXY_WEB' });
  }

  chat(params = {}) {
    return this._run('chat', [params], { maxRetries: params.maxRetries });
  }

  generateImage(prompt, options = {}) {
    return this._run('generateImage', [prompt, options], { maxRetries: options.maxRetries });
  }

  editImage(image, prompt, options = {}) {
    return this._run('editImage', [image, prompt, options], { maxRetries: options.maxRetries });
  }

  get models() {
    return MODELS;
  }

  get freeModels() {
    return FREE_MODELS;
  }

  findModel(model) {
    return findModelInfo(model);
  }

  get proxyInfo() {
    return this.web.info;
  }

  get info() {
    return {
      size: this.size,
      spare: this.spare,
      entries: this.entries.map((entry) => ({
        backend: entry.session.backend,
        id: entry.session.id,
        warm: entry.warm,
        standby: !!entry.standby,
        busy: !!entry.busy,
        uses: entry.session.uses,
      })),
      web: this.web.info,
    };
  }

  async close() {
    await this.web.close();
    this.entries = [];
  }
}

module.exports = { DuckAIPool, isSessionError };
