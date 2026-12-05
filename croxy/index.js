'use strict';

const {
  CroxyProxyProvider,
  createCroxyProxy,
  fetchCroxyServers,
  decodeCroxyServer,
  croxyProxyUrl,
  CROXY_API_URL,
  CROXY_ROTATE_MS,
  CROXY_CONFIG_TIMEOUT_MS,
  CROXY_PROXY_SNI,
} = require('./lib/croxy');
const { CroxyWebPool, createCroxyWebPool } = require('./lib/croxy-web');
const { DuckAIError } = require('./lib/errors');

module.exports = {
  CroxyProxyProvider,
  createCroxyProxy,
  fetchCroxyServers,
  decodeCroxyServer,
  croxyProxyUrl,
  CROXY_API_URL,
  CROXY_ROTATE_MS,
  CROXY_CONFIG_TIMEOUT_MS,
  CROXY_PROXY_SNI,
  CroxyWebPool,
  createCroxyWebPool,
  DuckAIError,
};
