'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildProfileHealthReport, buildHealthArchive } = require('../src/main/profileHealth');
const { crc32, createZip } = require('../src/main/zip');

const healthyComponents = {
  claude: { found: true, version: '2.1.0' },
  uv: { found: true, version: '0.9.5' },
  litellm: { found: true, healthy: true, issues: [] },
};

function readStoredZip(buffer) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const crc = buffer.readUInt32LE(offset + 14);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const start = offset + 30 + nameLen + extraLen;
    const data = buffer.subarray(start, start + size);
    entries.push({ name, method, crc, data });
    offset = start + size;
  }
  assert.equal(buffer.readUInt32LE(offset), 0x02014b50, 'central directory follows stored entries');
  return entries;
}

test('health report combines files, components and proxy state', () => {
  const report = buildProfileHealthReport({
    appVersion: '1.3.0',
    generatedAt: '2026-12-26T08:00:00.000Z',
    profile: { displayName: 'DeepSeek', modelId: 'deepseek/x', mode: 'proxy', port: 4321 },
    maintenance: { status: 'outdated', templateVersion: 1, currentTemplate: 2, counts: { outdated: 1, modified: 0, missing: 0 } },
    components: healthyComponents,
    proxy: { state: 'running', code: 'OK' },
  });
  assert.equal(report.schema, 1);
  assert.equal(report.overall, 'warn');
  assert.equal(report.summary.ok >= 4, true);
  const files = report.checks.find((c) => c.id === 'files');
  assert.equal(files.state, 'warn');
  assert.match(files.detail, /шаблон 1, актуален 2/);
  assert.equal(report.checks.find((c) => c.id === 'proxy').state, 'ok');
  assert.equal(report.profile.port, 4321);
});

test('health report marks broken proxy/components as errors and direct mode ignores LiteLLM', () => {
  const broken = buildProfileHealthReport({
    profile: { mode: 'proxy', port: 4321 },
    maintenance: { status: 'current', templateVersion: 2 },
    components: { claude: { found: true }, uv: { found: false }, litellm: { found: true, healthy: false, issues: ['a2a_missing'] } },
    proxy: { state: 'foreign', code: 'PORT_IN_USE' },
    logFailure: 'LITELLM_MISSING',
  });
  assert.equal(broken.overall, 'error');
  assert.equal(broken.checks.find((c) => c.id === 'litellm').state, 'error');
  assert.match(broken.checks.find((c) => c.id === 'litellm').detail, /a2a_missing/);
  assert.equal(broken.checks.find((c) => c.id === 'proxy').state, 'error');
  assert.equal(broken.checks.find((c) => c.id === 'proxy-log').state, 'warn');

  const direct = buildProfileHealthReport({
    profile: { mode: 'direct', port: 0 },
    maintenance: { status: 'current', templateVersion: 2 },
    components: { claude: { found: true }, uv: { found: false }, litellm: { found: false, healthy: false } },
    proxy: null,
  });
  assert.equal(direct.checks.find((c) => c.id === 'litellm').state, 'info');
  assert.equal(direct.checks.some((c) => c.id === 'proxy'), false);
  assert.equal(direct.overall, 'ok');
});

test('health archive is a valid stored ZIP and redacts secrets from every entry', () => {
  const report = buildProfileHealthReport({
    generatedAt: '2026-12-26T08:00:00.000Z',
    profile: { mode: 'direct' },
    maintenance: { status: 'current', templateVersion: 2 },
    components: healthyComponents,
  });
  const key = 'sk-abcdef0123456789abcdef0123456789';
  const archive = buildHealthArchive({
    report,
    diagnosticsText: 'diag ' + key + ' Bearer abcdefghijklmnop',
    proxyLog: 'Authorization: Bearer ' + key + '\nproxy started',
  });
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  const entries = readStoredZip(archive);
  assert.deepEqual(entries.map((e) => e.name), ['health-report.json', 'diagnostics.txt', 'proxy.log']);
  for (const entry of entries) {
    assert.equal(entry.method, 0);
    assert.equal(crc32(entry.data), entry.crc);
    const text = entry.data.toString('utf8');
    assert.equal(text.includes(key), false, entry.name + ' must not contain the API key');
    assert.equal(text.includes('abcdefghijklmnop'), false, entry.name + ' must not contain a bearer token');
  }
  assert.deepEqual(JSON.parse(entries[0].data.toString('utf8')), report);
  assert.match(entries[2].data.toString('utf8'), /proxy started/);
  const withoutLog = readStoredZip(buildHealthArchive({ report, diagnosticsText: 'ok', proxyLog: '   ' }));
  assert.deepEqual(withoutLog.map((e) => e.name), ['health-report.json', 'diagnostics.txt']);
});

test('zip writer handles UTF-8 content, zero entries and CRCs', () => {
  const data = Buffer.from('отчёт без секретов', 'utf8');
  const zip = createZip([{ name: 'a.txt', data }], { now: new Date('2026-12-26T08:00:00Z') });
  const entries = readStoredZip(zip);
  assert.equal(entries[0].data.toString('utf8'), 'отчёт без секретов');
  assert.equal(entries[0].crc, crc32(data));
  const empty = createZip([]);
  assert.equal(empty.readUInt32LE(0), 0x06054b50);
});
