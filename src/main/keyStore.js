'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Optional encrypted storage for the TokenRouter API key.
 * Uses the OS keychain / DPAPI via Electron safeStorage. Plaintext never
 * touches the disk; the file holds only the encrypted blob.
 */
function createKeyStore({ userDataDir, safeStorage }) {
  const file = path.join(userDataDir, 'credentials.bin');

  function available() {
    try {
      return Boolean(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  function save(key) {
    if (!available()) return false;
    try {
      const encrypted = safeStorage.encryptString(String(key));
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(file, encrypted, { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }

  function load() {
    try {
      if (!available() || !fs.existsSync(file)) return null;
      const text = safeStorage.decryptString(fs.readFileSync(file));
      return typeof text === 'string' && text.length > 0 ? text : null;
    } catch {
      return null;
    }
  }

  /**
   * Removes the stored credentials file and verifies it is gone. Returns true
   * only when no credentials file remains on disk, so callers never report a
   * successful "forget" while the encrypted key is still there.
   */
  function clear() {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return !fs.existsSync(file);
    } catch {
      return false;
    }
  }

  return { available, save, load, clear };
}

module.exports = { createKeyStore };
