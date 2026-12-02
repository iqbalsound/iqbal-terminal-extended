'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAGIC = Buffer.from('IUK1', 'ascii');
const VERSION = 0x01;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const PBKDF2_ITERATIONS = 600000;

function deriveKey(passphrase, salt) {
  return crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), salt, PBKDF2_ITERATIONS, 32, 'sha256');
}

function computeChecksums(buffer) {
  return {
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    md5: crypto.createHash('md5').update(buffer).digest('hex')
  };
}

/**
 * Exports a user profile (metadata, SSH/Telnet/COM sessions, command history, and all used SSH keys)
 * to an AES-256-GCM encrypted .iuk file and returns its path + SHA-256 & MD5 checksums.
 */
function exportProfileToIuk({ profileManager, profileId, passphrase, outputFilePath, includeSecrets = true, decryptSecret }) {
  if (!passphrase || passphrase.length < 6) {
    throw new Error('Encryption passphrase must be at least 6 characters.');
  }

  const bundle = profileManager.getProfileBundle(profileId);
  const keysPayload = {}; // bundledName -> base64 content
  const pathToBundledName = new Map();

  // 1. Collect all files already inside profile's keys/ folder
  if (fs.existsSync(bundle.keysDir)) {
    for (const fileName of fs.readdirSync(bundle.keysDir)) {
      const fullPath = path.join(bundle.keysDir, fileName);
      if (fs.statSync(fullPath).isFile()) {
        keysPayload[fileName] = fs.readFileSync(fullPath).toString('base64');
        pathToBundledName.set(path.resolve(fullPath), fileName);
      }
    }
  }

  // 2. Collect every private key referenced by saved SSH sessions (even if stored outside profile dir)
  const portableSessions = bundle.sessions.map((s) => {
    const copy = { ...s };
    if (includeSecrets && typeof decryptSecret === 'function') {
      if (copy.pw) copy.plainPassword = decryptSecret(copy.pw);
      if (copy.pp) copy.plainPassphrase = decryptSecret(copy.pp);
    }
    delete copy.pw;
    delete copy.pp;

    if (copy.keyPath) {
      const resolved = path.resolve(copy.keyPath);
      if (pathToBundledName.has(resolved)) {
        copy.keyFileName = pathToBundledName.get(resolved);
      } else if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        let candidate = path.basename(resolved);
        let counter = 1;
        while (keysPayload[candidate]) {
          const ext = path.extname(path.basename(resolved));
          const stem = path.basename(resolved, ext);
          candidate = `${stem}_${counter++}${ext}`;
        }
        keysPayload[candidate] = fs.readFileSync(resolved).toString('base64');
        pathToBundledName.set(resolved, candidate);
        copy.keyFileName = candidate;
      }
      delete copy.keyPath;
    }
    return copy;
  });

  const payloadJson = JSON.stringify({
    format: 'iqbal-terminal-extended-iuk',
    version: VERSION,
    exportedAt: new Date().toISOString(),
    meta: bundle.meta,
    sessions: portableSessions,
    history: bundle.history,
    keys: keysPayload
  });

  const compressed = zlib.gzipSync(Buffer.from(payloadJson, 'utf8'));
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const finalPath = outputFilePath.toLowerCase().endsWith('.iuk') ? outputFilePath : `${outputFilePath}.iuk`;
  const fileBuffer = Buffer.concat([
    MAGIC,
    Buffer.from([VERSION]),
    salt,
    iv,
    authTag,
    ciphertext
  ]);

  fs.writeFileSync(finalPath, fileBuffer);
  const { sha256, md5 } = computeChecksums(fileBuffer);

  return {
    filePath: finalPath,
    sizeBytes: fileBuffer.length,
    sha256,
    md5,
    profileName: bundle.meta.name,
    counts: {
      sessions: portableSessions.length,
      history: bundle.history.length,
      keys: Object.keys(keysPayload).length
    }
  };
}

/**
 * Verifies integrity and decrypts an .iuk archive onto any PC running iqbal-terminal-extended,
 * restoring keys with 0600 permissions and rebinding session keyPath values to the local profile directory.
 */
function importProfileFromIuk({ profileManager, iukFilePath, passphrase, customProfileName, encryptSecret }) {
  if (!iukFilePath || !fs.existsSync(iukFilePath)) {
    throw new Error('Selected .iuk file does not exist.');
  }
  if (!passphrase) {
    throw new Error('Decryption passphrase is required.');
  }

  const fileBuffer = fs.readFileSync(iukFilePath);
  const checksums = computeChecksums(fileBuffer);

  const minHeader = MAGIC.length + 1 + SALT_LEN + IV_LEN + TAG_LEN;
  if (fileBuffer.length <= minHeader || !fileBuffer.subarray(0, 4).equals(MAGIC)) {
    throw new Error('Invalid .iuk file: unrecognized header.');
  }
  if (fileBuffer[4] !== VERSION) {
    throw new Error(`Unsupported .iuk version: ${fileBuffer[4]}`);
  }

  let offset = 5;
  const salt = fileBuffer.subarray(offset, offset + SALT_LEN); offset += SALT_LEN;
  const iv = fileBuffer.subarray(offset, offset + IV_LEN); offset += IV_LEN;
  const authTag = fileBuffer.subarray(offset, offset + TAG_LEN); offset += TAG_LEN;
  const ciphertext = fileBuffer.subarray(offset);

  const key = deriveKey(passphrase, salt);
  let decrypted;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (_) {
    throw new Error('Decryption failed: wrong passphrase or corrupted .iuk file.');
  }

  const parsed = JSON.parse(zlib.gunzipSync(decrypted).toString('utf8'));
  const existingNames = new Set(profileManager.listProfiles().map((p) => p.name.toLowerCase()));
  let targetName = (customProfileName || (parsed.meta && parsed.meta.name) || 'Imported Profile').trim();
  if (existingNames.has(targetName.toLowerCase())) {
    targetName = `${targetName} (Imported)`;
  }

  const created = profileManager.createProfile({
    name: targetName,
    badgeColor: (parsed.meta && parsed.meta.badgeColor) || '#10b981'
  });

  const targetKeysDir = profileManager.getKeysDir(created.id);
  const keysObj = parsed.keys || {};
  for (const [fileName, base64Data] of Object.entries(keysObj)) {
    const safeName = path.basename(fileName);
    if (!safeName) continue;
    const destPath = path.join(targetKeysDir, safeName);
    fs.writeFileSync(destPath, Buffer.from(base64Data, 'base64'), { mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(destPath, 0o600);
    }
  }

  const restoredSessions = (parsed.sessions || []).map((s) => {
    const copy = { ...s, id: crypto.randomUUID() };
    if (copy.keyFileName) {
      copy.keyPath = path.join(targetKeysDir, path.basename(copy.keyFileName));
      delete copy.keyFileName;
    }
    if (typeof encryptSecret === 'function') {
      if (copy.plainPassword) copy.pw = encryptSecret(copy.plainPassword);
      if (copy.plainPassphrase) copy.pp = encryptSecret(copy.plainPassphrase);
    }
    delete copy.plainPassword;
    delete copy.plainPassphrase;
    return copy;
  });

  profileManager.saveSessions(created.id, restoredSessions);
  const targetDir = profileManager.getProfileDir(created.id);
  fs.writeFileSync(path.join(targetDir, 'history.json'), JSON.stringify(parsed.history || [], null, 2), { mode: 0o600 });

  profileManager.setActiveProfile(created.id);

  return {
    profile: created,
    checksums,
    counts: {
      sessions: restoredSessions.length,
      history: (parsed.history || []).length,
      keys: Object.keys(keysObj).length
    }
  };
}

module.exports = { exportProfileToIuk, importProfileFromIuk, computeChecksums };
