'use strict';
// Master-password encryption for the browser version, where Electron's
// OS-keychain safeStorage isn't available. Exposes the same interface as
// safeStorage so Store works unchanged.
//   key  = scrypt(masterPassword, salt)    (N=2^15, r=8, p=1)
//   blob = iv(12) | tag(16) | AES-256-GCM ciphertext

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const CHECK = 'league-account-manager-vault-check';

class Vault {
  constructor(dir) {
    this.file = path.join(dir, 'vault.json');
    fs.mkdirSync(dir, { recursive: true });
    this.meta = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : null;
    this.key = null;
  }

  isInitialized() { return !!this.meta; }
  isUnlocked() { return !!this.key; }

  derive(password, salt) {
    return crypto.scryptSync(password.normalize('NFKC'), salt, 32, SCRYPT);
  }

  create(password) {
    if (this.meta) throw new Error('Vault already exists');
    if (!password || password.length < 8) throw new Error('Use at least 8 characters');
    const salt = crypto.randomBytes(16);
    this.key = this.derive(password, salt);
    this.meta = { version: 1, salt: salt.toString('base64'), check: this.encryptString(CHECK).toString('base64') };
    fs.writeFileSync(this.file, JSON.stringify(this.meta, null, 2), { mode: 0o600 });
  }

  unlock(password) {
    if (!this.meta) throw new Error('No vault yet');
    const key = this.derive(password || '', Buffer.from(this.meta.salt, 'base64'));
    try {
      this.key = key;
      if (this.decryptString(Buffer.from(this.meta.check, 'base64')) !== CHECK) throw new Error();
    } catch {
      this.key = null;
      throw new Error('Wrong master password');
    }
  }

  lock() { this.key = null; }

  // ---- safeStorage-compatible interface ----
  isEncryptionAvailable() { return this.isUnlocked(); }
  getSelectedStorageBackend() { return 'master password (AES-256-GCM)'; }

  encryptString(plain) {
    if (!this.key) throw new Error('Vault is locked');
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }

  decryptString(buf) {
    if (!this.key) throw new Error('Vault is locked');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  }
}

module.exports = { Vault };
