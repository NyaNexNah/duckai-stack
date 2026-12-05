'use strict';

const { DuckAIClient, BASE_URL, DEFAULT_USER_AGENT } = require('./client');
const { Captcha, createCaptcha, parseDelimitedError, extractChallengeData } = require('./captcha');
const { DuckAIError, CaptchaRequiredError, CaptchaSolveError } = require('./errors');
const { CookieJar } = require('./cookies');
const { DuckAIPool } = require('./pool');
const { MODELS, FREE_MODELS, DEFAULT_MODEL, resolveModel, findModel } = require('./models');
const { solveChallenge, buildProof } = require('./pow');
const {
  CroxyWebPool,
  createCroxyWebPool,
  CroxyProxyProvider,
  createCroxyProxy,
  fetchCroxyServers,
  decodeCroxyServer,
  croxyProxyUrl,
  CROXY_API_URL,
  CROXY_ROTATE_MS,
  CROXY_CONFIG_TIMEOUT_MS,
  CROXY_PROXY_SNI,
} = require('../../croxy');
const {
  detectImageMime,
  imageExtension,
  toDataUrl,
  createImagePart,
  loadImagePart,
} = require('./media');
const {
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
  defaultParseResponse,
  readDuckFlag,
} = require('./captcha-solver');

module.exports = {
  DuckAIClient,
  DuckAI: DuckAIClient,
  DuckAIPool,
  CroxyWebPool,
  createCroxyWebPool,
  Captcha,
  createCaptcha,
  CookieJar,
  DuckAIError,
  CaptchaRequiredError,
  CaptchaSolveError,
  parseDelimitedError,
  extractChallengeData,
  solveChallenge,
  buildProof,
  CroxyProxyProvider,
  createCroxyProxy,
  fetchCroxyServers,
  decodeCroxyServer,
  croxyProxyUrl,
  CROXY_API_URL,
  CROXY_ROTATE_MS,
  CROXY_CONFIG_TIMEOUT_MS,
  CROXY_PROXY_SNI,
  detectImageMime,
  imageExtension,
  toDataUrl,
  createImagePart,
  loadImagePart,
  createHttpCaptchaSolver,
  createBinaryCaptchaSolver,
  createTopkCaptchaSolver,
  isTopkEndpoint,
  defaultParseResponse,
  readDuckFlag,
  MODELS,
  FREE_MODELS,
  DEFAULT_MODEL,
  resolveModel,
  findModel,
  BASE_URL,
  DEFAULT_USER_AGENT,
};
