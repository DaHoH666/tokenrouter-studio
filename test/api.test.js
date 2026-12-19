'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  API_BASE,
  AppError,
  isValidKeyShape,
  isValidModelId,
  maskKey,
  normalizeModels,
  createTokenRouterClient,
} = require('../src/main/tokenrouter');

const KEY = 'sk-test-key-1234567890abcdef';

function jsonResponse(status, payload) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (payload instanceof Error) throw payload;
      return payload;
    },
  };
}

function clientWith(handler, extra = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { client: createTokenRouterClient({ fetchImpl, ...extra }), calls };
}

test('isValidKeyShape accepts realistic keys and rejects junk', () => {
  assert.equal(isValidKeyShape(KEY), true);
  assert.equal(isValidKeyShape('a'.repeat(8)), true);
  assert.equal(isValidKeyShape('short'), false);
  assert.equal(isValidKeyShape('has space inside'), false);
  assert.equal(isValidKeyShape('key\nnewline'), false);
  assert.equal(isValidKeyShape(''), false);
  assert.equal(isValidKeyShape(null), false);
  assert.equal(isValidKeyShape('ключ-юникод-123'), false);
});

test('isValidModelId rejects traversal and control characters', () => {
  assert.equal(isValidModelId('deepseek/deepseek-v4.1-flash-1214-free'), true);
  assert.equal(isValidModelId('meta-llama/llama-3.1-8b:free'), true);
  assert.equal(isValidModelId('../etc/passwd'), false);
  assert.equal(isValidModelId('a/../../b'), false);
  assert.equal(isValidModelId('model with space'), false);
  assert.equal(isValidModelId('model\nrm -rf'), false);
  assert.equal(isValidModelId(''), false);
});

test('maskKey hides everything but the last four characters', () => {
  assert.equal(maskKey('sk-secret-abcdef'), 'sk-••••••••cdef');
  assert.equal(maskKey('abc'), 'sk-••••••••');
  assert.equal(maskKey(''), '');
  assert.equal(maskKey(undefined), '');
});

test('normalizeModels sorts recommended then free, flags models, drops bad rows', () => {
  const models = normalizeModels({
    data: [
      { id: 'openai/gpt-4o-mini', owned_by: 'openai' },
      { id: 'deepseek/deepseek-v4.1-flash-1214-free', supported_endpoint_types: ['anthropic'] },
      { id: 'qwen/qwen3-coder-free', tags: 'fast, code' },
      { id: 'bad/id with space' },
      { id: '../evil' },
      { id: 'qwen/qwen3-coder-free' },
      null,
      { id: 'anthropic/claude-sonnet', tags: ['vision'] },
    ],
  });
  assert.deepEqual(
    models.map((m) => m.id),
    [
      'deepseek/deepseek-v4.1-flash-1214-free',
      'qwen/qwen3-coder-free',
      'anthropic/claude-sonnet',
      'openai/gpt-4o-mini',
    ],
  );
  const recommended = models[0];
  assert.equal(recommended.isRecommended, true);
  assert.equal(recommended.isFree, true);
  assert.equal(recommended.provider, 'deepseek');
  assert.deepEqual(recommended.endpoints, ['anthropic']);
  assert.equal(models[1].isFree, true);
  assert.deepEqual(models[1].tags, ['fast', 'code']);
  assert.equal(models[2].isFree, false);
  assert.equal(models[2].provider, 'anthropic');
});

test('normalizeModels rejects malformed payloads', () => {
  assert.throws(() => normalizeModels(null), (error) => error.code === 'BAD_RESPONSE');
  assert.throws(() => normalizeModels({ object: 'list' }), (error) => error.code === 'BAD_RESPONSE');
  assert.deepEqual(normalizeModels([]), []);
});

test('normalizeModels treats :free suffix as free and still rejects embedded free words', () => {
  const models = normalizeModels({
    data: [
      { id: 'meta-llama/llama-3.1-8b:free' },
      { id: 'meta-llama/llama-3.1-8b-free' },
      { id: 'free/model' },
      { id: 'vendor/freedom-7b' },
      { id: 'vendor/freeway' },
      { id: 'openai/gpt-4o-mini' },
    ],
  });
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.equal(byId.get('meta-llama/llama-3.1-8b:free').isFree, true);
  assert.equal(byId.get('meta-llama/llama-3.1-8b-free').isFree, true);
  assert.equal(byId.get('free/model').isFree, true);
  assert.equal(byId.get('vendor/freedom-7b').isFree, false);
  assert.equal(byId.get('vendor/freeway').isFree, false);
  assert.equal(byId.get('openai/gpt-4o-mini').isFree, false);
});

test('normalizeModels enforces structural limits on dense payloads', () => {
  const data = [];
  for (let i = 0; i < 6000; i++) data.push({ id: `vendor/model-${i}` });
  data.push({ id: 'vendor/huge', tags: Array.from({ length: 500 }, (_, i) => `tag${i}`), supported_endpoint_types: Array.from({ length: 200 }, (_, i) => `ep${i}`), owned_by: 'o'.repeat(5000) });
  data.push({ id: 'vendor/long-tags', tags: Array.from({ length: 40 }, () => 'x'.repeat(500)) });
  const models = normalizeModels({ data });
  assert.ok(models.length <= 2000, `expected capped list, got ${models.length}`);
  assert.equal(models.some((m) => m.id === 'vendor/huge'), false);
  const longTags = normalizeModels({ data: [{ id: 'v/m', tags: Array.from({ length: 40 }, () => 'x'.repeat(500)) }] })[0];
  assert.equal(longTags.tags.length, 32);
  assert.ok(longTags.tags.every((tag) => tag.length <= 64));
  const huge = normalizeModels({ data: [data[6000]] })[0];
  assert.equal(huge.tags.length, 32);
  assert.equal(huge.endpoints.length, 16);
  assert.ok(huge.endpoints.every((e) => e.length <= 64));
  assert.equal(huge.ownedBy.length, 128);
  const noTags = normalizeModels({ data: [{ id: 'v/m', tags: 'a,b;c|d', supported_endpoint_types: ['anthropic', 42, '', 'x'.repeat(200)] }] })[0];
  assert.deepEqual(noTags.tags, ['a', 'b', 'c', 'd']);
  assert.equal(noTags.endpoints.length, 2);
  assert.equal(noTags.endpoints[1].length, 64);
});

test('listModels calls /v1/models with bearer key and no Origin header', async () => {
  const { client, calls } = clientWith(() =>
    jsonResponse(200, { data: [{ id: 'deepseek/deepseek-v4.1-flash-1214-free' }] }),
  );
  const result = await client.listModels(KEY);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_BASE}/v1/models`);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.headers.Origin, undefined);
  assert.ok(calls[0].init.headers['User-Agent']);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].isRecommended, true);
  assert.ok(typeof result.fetchedAt === 'string');
});

test('listModels maps HTTP failures to stable error codes without leaking the key', async () => {
  const cases = [
    [401, 'KEY_REJECTED', 401],
    [403, 'KEY_REJECTED', 403],
    [429, 'RATE_LIMITED', 429],
    [500, 'API_ERROR', 500],
    [503, 'API_ERROR', 503],
  ];
  for (const [status, code, expectedStatus] of cases) {
    const { client } = clientWith(() => jsonResponse(status, {}));
    await assert.rejects(
      () => client.listModels(KEY),
      (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, code);
        assert.equal(error.status, expectedStatus);
        assert.equal(String(error.message).includes(KEY), false);
        assert.equal(JSON.stringify(error).includes(KEY), false);
        return true;
      },
    );
  }
});

test('listModels rejects responses with an oversized content-length before parsing', async () => {
  let parsed = false;
  const response = {
    status: 200,
    ok: true,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(50 * 1024 * 1024) : null) },
    async json() {
      parsed = true;
      return { data: [] };
    },
  };
  const { client } = clientWith(() => response);
  await assert.rejects(() => client.listModels(KEY), (error) => error.code === 'BAD_RESPONSE');
  assert.equal(parsed, false);
});

test('listModels rejects non-finite content-length only via body parsing', async () => {
  const response = {
    status: 200,
    ok: true,
    headers: { get: () => 'not-a-number' },
    async json() {
      return { data: [{ id: 'deepseek/deepseek-v4.1-flash-1214-free' }] };
    },
  };
  const { client } = clientWith(() => response);
  const result = await client.listModels(KEY);
  assert.equal(result.models.length, 1);
});

test('listModels reports BAD_RESPONSE when JSON cannot be parsed', async () => {
  const { client } = clientWith(() => jsonResponse(200, new SyntaxError('bad json')));
  await assert.rejects(() => client.listModels(KEY), (error) => error.code === 'BAD_RESPONSE');
});

test('listModels reports NETWORK when fetch rejects', async () => {
  const { client } = clientWith(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(
    () => client.listModels(KEY),
    (error) => error.code === 'NETWORK' && !String(error.message).includes(KEY),
  );
});

test('listModels reports TIMEOUT when the request exceeds the timeout', async () => {
  const { client } = clientWith(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const abortError = new Error('aborted');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      }),
    { timeoutMs: 20 },
  );
  await assert.rejects(() => client.listModels(KEY), (error) => error.code === 'TIMEOUT');
});

test('listModels rejects malformed keys before any network request', async () => {
  const { client, calls } = clientWith(() => jsonResponse(200, { data: [] }));
  await assert.rejects(() => client.listModels('bad key'), (error) => error.code === 'INVALID_KEY_FORMAT');
  assert.equal(calls.length, 0);
});

function streamResponse(status, chunks) {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelled = false;
  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json() {
        throw new Error('json() must not be called when a body stream is present');
      },
      body: {
        getReader() {
          return {
            async read() {
              if (index >= chunks.length) return { done: true, value: undefined };
              const value = typeof chunks[index] === 'string' ? encoder.encode(chunks[index]) : chunks[index];
              index += 1;
              return { done: false, value };
            },
            async cancel() {
              cancelled = true;
            },
          };
        },
      },
    },
    wasCancelled: () => cancelled,
  };
}

test('listModels parses streamed response bodies with size enforcement', async () => {
  const payload = JSON.stringify({ data: [{ id: 'deepseek/deepseek-v4.1-flash-1214-free' }] });
  const stream = streamResponse(200, [payload.slice(0, 12), payload.slice(12)]);
  const { client } = clientWith(() => stream.response);
  const result = await client.listModels(KEY);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].id, 'deepseek/deepseek-v4.1-flash-1214-free');

  const broken = streamResponse(200, ['{not json']);
  const { client: brokenClient } = clientWith(() => broken.response);
  await assert.rejects(() => brokenClient.listModels(KEY), (error) => error.code === 'BAD_RESPONSE');
});

test('listModels aborts streamed bodies larger than maxResponseBytes', async () => {
  const stream = streamResponse(200, [new Uint8Array(40).fill(32), new Uint8Array(40).fill(32)]);
  const { client } = clientWith(() => stream.response, { maxResponseBytes: 64 });
  await assert.rejects(
    () => client.listModels(KEY),
    (error) => error.code === 'BAD_RESPONSE' && !String(error.message).includes(KEY),
  );
  assert.equal(stream.wasCancelled(), true);
});

test('listModels keeps the timeout active while reading the response body', async () => {
  let capturedSignal = null;
  const response = {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: {
      getReader() {
        return {
          read() {
            return new Promise((_resolve, reject) => {
              capturedSignal.addEventListener('abort', () => {
                const abortError = new Error('aborted');
                abortError.name = 'AbortError';
                reject(abortError);
              });
            });
          },
          cancel() {},
        };
      },
    },
  };
  const { client } = clientWith(
    (_url, init) => {
      capturedSignal = init.signal;
      return response;
    },
    { timeoutMs: 20 },
  );
  await assert.rejects(() => client.listModels(KEY), (error) => error.code === 'TIMEOUT');
});
