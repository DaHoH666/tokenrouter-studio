'use strict';

/**
 * TokenRouter API client.
 *
 * Only talks to https://api.tokenrouter.com. This module sends the API key
 * solely in the Authorization: Bearer header to that host; the direct-mode
 * model test lives in profiles.js (x-api-key to the same host). The key is
 * never logged, cached on disk, or included in error messages.
 */

const API_BASE = 'https://api.tokenrouter.com';
const KEY_PATTERN = /^[A-Za-z0-9._\-]{8,256}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/\-]{0,127}$/;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
// Structural limits on the normalized catalog: a response within the byte cap
// can still contain hundreds of thousands of tiny rows, which would freeze or
// exhaust the renderer when it builds a DOM row per model.
const MAX_MODELS = 2000;
const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 64;
const MAX_ENDPOINTS = 16;
const MAX_ENDPOINT_LENGTH = 64;
const MAX_OWNED_BY_LENGTH = 128;
// "free" as its own token, allowing the separators used by real model ids,
// including the OpenRouter-style "provider/model:free" suffix.
const FREE_RE = /(^|[/_:.-])free($|[-_/.:])/i;
const RECOMMENDED_MODEL_ID = 'deepseek/deepseek-v4.1-flash-1214-free';

class AppError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    if (typeof status === 'number') this.status = status;
  }
}

function isValidKeyShape(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

function isValidModelId(value) {
  return typeof value === 'string' && MODEL_ID_PATTERN.test(value) && !value.includes('..');
}

function maskKey(key) {
  if (typeof key !== 'string' || key.length === 0) return '';
  const tail = key.length > 4 ? key.slice(-4) : '';
  return `sk-••••••••${tail}`;
}

function cleanLabel(value, maxLength) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function toTagList(value) {
  let raw;
  if (Array.isArray(value)) raw = value;
  else if (typeof value === 'string') raw = value.split(/[,;|]/);
  else return [];
  const tags = [];
  for (const item of raw) {
    if (tags.length >= MAX_TAGS) break;
    const tag = cleanLabel(item, MAX_TAG_LENGTH);
    if (tag) tags.push(tag);
  }
  return tags;
}

function normalizeModels(payload) {
  const raw = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.data)
      ? payload.data
      : null;
  if (!raw) throw new AppError('BAD_RESPONSE');

  const seen = new Set();
  const models = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!isValidModelId(id) || seen.has(id)) continue;
    if (models.length >= MAX_MODELS) break;
    seen.add(id);
    const endpoints = [];
    if (Array.isArray(item.supported_endpoint_types)) {
      for (const entry of item.supported_endpoint_types) {
        if (endpoints.length >= MAX_ENDPOINTS) break;
        const endpoint = cleanLabel(entry, MAX_ENDPOINT_LENGTH);
        if (endpoint) endpoints.push(endpoint);
      }
    }
    const segments = id.split('/');
    const provider = segments.length > 1 ? segments[0] : 'tokenrouter';
    const lower = id.toLowerCase();
    models.push({
      id,
      provider,
      ownedBy: cleanLabel(item.owned_by, MAX_OWNED_BY_LENGTH),
      created: typeof item.created === 'number' && Number.isFinite(item.created) ? item.created : 0,
      tags: toTagList(item.tags),
      endpoints,
      isFree: FREE_RE.test(lower),
      isRecommended: id === RECOMMENDED_MODEL_ID,
    });
  }

  models.sort((a, b) => {
    if (a.isRecommended !== b.isRecommended) return a.isRecommended ? -1 : 1;
    if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  return models;
}

async function readJsonCapped(response, maxBytes, signal) {
  const status = response.status;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* best effort */
          }
          throw new AppError('BAD_RESPONSE', status);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (signal && signal.aborted) throw new AppError('TIMEOUT');
      throw new AppError('BAD_RESPONSE', status);
    }
    try {
      return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    } catch {
      throw new AppError('BAD_RESPONSE', status);
    }
  }
  try {
    return await response.json();
  } catch (error) {
    if (signal && signal.aborted) throw new AppError('TIMEOUT');
    throw new AppError('BAD_RESPONSE', status);
  }
}

function createTokenRouterClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const baseUrl = options.baseUrl || API_BASE;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
  const maxResponseBytes =
    Number.isFinite(options.maxResponseBytes) && options.maxResponseBytes > 0
      ? options.maxResponseBytes
      : MAX_RESPONSE_BYTES;
  const userAgent = options.userAgent || 'TokenRouterStudio/1.0';

  async function listModels(apiKey) {
    if (!isValidKeyShape(apiKey)) throw new AppError('INVALID_KEY_FORMAT');
    if (typeof fetchImpl !== 'function') throw new AppError('NETWORK');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // The timer stays armed through the body read: a server that sends headers
    // quickly and then stalls the body would otherwise hang the request forever.
    try {
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/v1/models`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            'User-Agent': userAgent,
          },
          // Never follow redirects: the bearer key must only reach the fixed API host.
          redirect: 'error',
          credentials: 'omit',
          signal: controller.signal,
        });
      } catch (error) {
        if (error && (error.name === 'AbortError' || controller.signal.aborted)) {
          throw new AppError('TIMEOUT');
        }
        throw new AppError('NETWORK');
      }

      if (response.status === 401 || response.status === 403) {
        throw new AppError('KEY_REJECTED', response.status);
      }
      if (response.status === 429) throw new AppError('RATE_LIMITED', 429);
      if (!response.ok) throw new AppError('API_ERROR', response.status);

      const declaredLength = Number(
        response.headers && typeof response.headers.get === 'function'
          ? response.headers.get('content-length')
          : NaN,
      );
      if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
        throw new AppError('BAD_RESPONSE', response.status);
      }

      const payload = await readJsonCapped(response, maxResponseBytes, controller.signal);
      const models = normalizeModels(payload);
      return { models, fetchedAt: new Date().toISOString() };
    } finally {
      clearTimeout(timer);
    }
  }

  return { listModels };
}

module.exports = {
  API_BASE,
  AppError,
  isValidKeyShape,
  isValidModelId,
  maskKey,
  normalizeModels,
  createTokenRouterClient,
  toTagList,
};
