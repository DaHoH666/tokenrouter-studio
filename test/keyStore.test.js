'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createKeyStore } = require('../src/main/keyStore');

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from('enc:' + Buffer.from(String(value), 'utf8').toString('base64'), 'utf8'),
    decryptString: (buffer) => {
      const text = buffer.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('corrupt blob');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
}

test('keyStore saves, loads and clears the encrypted key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-keystore-'));
  try {
    const store = createKeyStore({ userDataDir: dir, safeStorage: fakeSafeStorage(true) });
    assert.equal(store.available(), true);
    assert.equal(store.load(), null);
    assert.equal(store.save('sk-test-secret-value'), true);
    const raw = fs.readFileSync(path.join(dir, 'credentials.bin'), 'utf8');
    assert.equal(raw.includes('sk-test-secret-value'), false, 'credentials.bin must not hold plaintext');
    assert.equal(store.load(), 'sk-test-secret-value');
    assert.equal(store.clear(), true);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);
    assert.equal(store.clear(), true, 'clearing an absent file is a success');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keyStore stays unavailable without safeStorage and survives encrypt/decrypt failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-keystore-'));
  try {
    const unavailable = createKeyStore({ userDataDir: dir, safeStorage: fakeSafeStorage(false) });
    assert.equal(unavailable.available(), false);
    assert.equal(unavailable.save('sk-test-secret-value'), false);
    assert.equal(unavailable.load(), null);
    assert.equal(unavailable.clear(), true);
    assert.equal(fs.existsSync(path.join(dir, 'credentials.bin')), false);

    const throwing = createKeyStore({
      userDataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: () => {
          throw new Error('nope');
        },
        decryptString: () => {
          throw new Error('nope');
        },
      },
    });
    assert.equal(throwing.save('sk-test-secret-value'), false);
    fs.writeFileSync(path.join(dir, 'credentials.bin'), 'garbage', 'utf8');
    assert.equal(throwing.load(), null);
    assert.equal(throwing.clear(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keyStore clear reports failure while the credentials file stays on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-keystore-'));
  try {
    const store = createKeyStore({ userDataDir: dir, safeStorage: fakeSafeStorage(true) });
    const file = path.join(dir, 'credentials.bin');
    // A directory at the credentials path cannot be removed with unlinkSync,
    // so the file still exists afterwards and clear() must not claim success.
    fs.mkdirSync(file);
    assert.equal(store.clear(), false);
    assert.equal(fs.existsSync(file), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
