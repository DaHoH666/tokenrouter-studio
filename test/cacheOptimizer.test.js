'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'resources', 'cache_optimizer.py'), 'utf8');

function functionBody(name) {
  const start = source.indexOf(`def ${name}(`);
  assert.ok(start >= 0, `${name} must be defined`);
  const lines = source.slice(start).split('\n');
  let end = lines.length;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] && !lines[i].startsWith(' ') && !lines[i].startsWith('\t') && !lines[i].startsWith('#') && lines[i].trim() !== '') {
      end = i;
      break;
    }
  }
  return lines.slice(0, end).join('\n');
}

test('cache optimizer persists only hash fingerprints of conversations', () => {
  assert.match(source, /def _segment_hash\(text: str\) -> str:/);
  assert.match(source, /hashlib\.sha256/);
  const fingerprint = functionBody('_fingerprint');
  assert.match(fingerprint, /_segment_hash\(seg\), len\(seg\)/);
  const lastLoader = functionBody('_load_last');
  assert.match(lastLoader, /entry\[0\], entry\[1\]/, 'legacy or malformed entries are rewritten to hash/length pairs');
  assert.equal(lastLoader.includes('value.get("text")'), false, 'no plaintext field survives loading');
  assert.equal(lastLoader.includes('value["text"]'), false, 'no plaintext field survives loading');
  assert.match(lastLoader, /out\[key\] = \{\s*"ts": float\(value\["ts"\]\),\s*"length":/);
  assert.match(source, /MAX_CONVERSATIONS = 64/);
  assert.match(source, /MAX_FINGERPRINT_SEGMENTS = 1024/);
});

test('cache optimizer record never writes conversation text', () => {
  const recordStart = source.indexOf('    def _record(self, record: dict, hit: int, miss: int) -> None:');
  assert.ok(recordStart > 0, '_record must be defined');
  const recordBody = source.slice(recordStart);
  assert.match(recordBody, /last\[key\] = \{"ts": value\.get\("ts", 0\), "length": value\.get\("length", 0\), "segments": fingerprint\}/);
  assert.equal(recordBody.includes('"segments": segments'), false);
  assert.equal(recordBody.includes('"text":'), false);
  assert.equal(recordBody.includes('"messages":'), false);
  // The record dict itself carries only statistics.
  const statsBlock = recordBody.slice(recordBody.indexOf('record = {'), recordBody.indexOf('try:'));
  for (const forbidden of ['messages', 'prompt', 'content', 'segments', 'text']) {
    assert.equal(statsBlock.includes(`"${forbidden}"`), false, `record must not include ${forbidden}`);
  }
});

test('cache optimizer writes atomically under a cross-process lock and never raises from hooks', () => {
  const atomic = functionBody('_atomic_write_json');
  assert.match(atomic, /tempfile\.mkstemp/);
  assert.match(atomic, /os\.fsync/);
  assert.match(atomic, /os\.replace/);
  assert.match(atomic, /0o600/);
  const lock = functionBody('_state_lock');
  assert.match(lock, /msvcrt/);
  assert.match(lock, /fcntl/);
  const logStart = source.indexOf('    async def async_log_success_event(');
  const logBody = source.slice(logStart);
  assert.match(logBody, /except \(OSError, ValueError, TypeError, AttributeError, KeyError\):/);
});

test('cache optimizer aggregates totals, sources and per-profile buckets without secrets', () => {
  assert.match(source, /def _read_summary\(\) -> dict:/);
  assert.match(source, /summary\["by_source"\]/);
  assert.match(source, /summary\["by_profile"\]/);
  assert.match(source, /TR_STUDIO_PROFILE_ID/);
  assert.match(source, /_active_profile_id\(\)/);
  assert.match(source, /_PROFILE_ID_RE = re\.compile\(r\"\^trp_\[a-f0-9\]\{24\}\$\"\)/);
  assert.match(source, /_MAX_PROFILES = 64/);
  const recordStart = source.indexOf('    def _record(self, record: dict, hit: int, miss: int) -> None:');
  const recordBody = source.slice(recordStart);
  assert.equal(recordBody.includes('TR_STUDIO_PROFILE_ID='), false, 'no key/env value is persisted in cache records');
  assert.match(recordBody, /summary\["by_source"\]\[source\]/);
  assert.match(recordBody, /summary\["by_profile"\]\[profile_id\]/);
  assert.match(recordBody, /_bump_bucket\(profile\["by_source"\]\[source\]/);
});
