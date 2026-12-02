'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BADGE_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4'];

class ProfileManager {
  constructor(userDataDir) {
    this.userDataDir = userDataDir;
    this.baseDir = path.join(userDataDir, 'profiles');
    this.stateFile = path.join(userDataDir, 'active-profile.json');
    fs.mkdirSync(this.baseDir, { recursive: true });
    this._ensureDefaultProfile();
  }

  _readJson(filePath, fallback) {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return fallback; }
  }

  _writeJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  _ensureDefaultProfile() {
    const existing = this.listProfiles();
    if (existing.length === 0) {
      const created = this.createProfile({ name: 'Default', badgeColor: '#3b82f6' });
      // Migrate legacy userData/sessions.json on first upgrade
      const legacySessions = path.join(this.userDataDir, 'sessions.json');
      if (fs.existsSync(legacySessions)) {
        const old = this._readJson(legacySessions, []);
        if (Array.isArray(old) && old.length > 0) {
          this.saveSessions(created.id, old);
        }
      }
      this.setActiveProfile(created.id);
    }
  }

  getProfileDir(profileId) {
    const safeId = path.basename(String(profileId || ''));
    if (!safeId) throw new Error('Invalid profile id');
    return path.join(this.baseDir, safeId);
  }

  getKeysDir(profileId) {
    const dir = path.join(this.getProfileDir(profileId), 'keys');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  listProfiles() {
    if (!fs.existsSync(this.baseDir)) return [];
    return fs.readdirSync(this.baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => this._readJson(path.join(this.baseDir, d.name, 'profile.json'), null))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getActiveProfileId() {
    const state = this._readJson(this.stateFile, {});
    if (state.activeProfileId && fs.existsSync(path.join(this.baseDir, path.basename(state.activeProfileId), 'profile.json'))) {
      return state.activeProfileId;
    }
    const all = this.listProfiles();
    if (!all.length) this._ensureDefaultProfile();
    return this.listProfiles()[0].id;
  }

  setActiveProfile(profileId) {
    const dir = this.getProfileDir(profileId);
    if (!fs.existsSync(path.join(dir, 'profile.json'))) throw new Error('Profile not found');
    this._writeJson(this.stateFile, { activeProfileId: profileId });
    return this.getActiveProfile();
  }

  getActiveProfile() {
    const id = this.getActiveProfileId();
    return this._readJson(path.join(this.getProfileDir(id), 'profile.json'), null);
  }

  createProfile({ name, badgeColor }) {
    const cleanName = String(name || '').trim().slice(0, 80);
    if (!cleanName) throw new Error('Profile name is required');
    const id = `prof_${crypto.randomBytes(6).toString('hex')}`;
    const dir = this.getProfileDir(id);
    fs.mkdirSync(path.join(dir, 'keys'), { recursive: true, mode: 0o700 });
    const now = new Date().toISOString();
    const color = badgeColor || BADGE_COLORS[this.listProfiles().length % BADGE_COLORS.length];
    const meta = { id, name: cleanName, badgeColor: color, createdAt: now, updatedAt: now };
    this._writeJson(path.join(dir, 'profile.json'), meta);
    this._writeJson(path.join(dir, 'sessions.json'), []);
    this._writeJson(path.join(dir, 'history.json'), []);
    return meta;
  }

  renameProfile(profileId, newName) {
    const cleanName = String(newName || '').trim().slice(0, 80);
    if (!cleanName) throw new Error('Profile name is required');
    const metaPath = path.join(this.getProfileDir(profileId), 'profile.json');
    const meta = this._readJson(metaPath, null);
    if (!meta) throw new Error('Profile not found');
    meta.name = cleanName;
    meta.updatedAt = new Date().toISOString();
    this._writeJson(metaPath, meta);
    return meta;
  }

  deleteProfile(profileId) {
    const all = this.listProfiles();
    if (all.length <= 1) throw new Error('Cannot delete the only remaining profile');
    const dir = this.getProfileDir(profileId);
    fs.rmSync(dir, { recursive: true, force: true });
    if (this.getActiveProfileId() === profileId) {
      const remaining = this.listProfiles();
      this.setActiveProfile(remaining[0].id);
    }
    return true;
  }

  getSessions(profileId = this.getActiveProfileId()) {
    return this._readJson(path.join(this.getProfileDir(profileId), 'sessions.json'), []);
  }

  saveSessions(profileId, sessions) {
    const dir = this.getProfileDir(profileId);
    this._writeJson(path.join(dir, 'sessions.json'), sessions);
    this._touch(profileId);
  }

  getHistory(profileId = this.getActiveProfileId()) {
    return this._readJson(path.join(this.getProfileDir(profileId), 'history.json'), []);
  }

  appendHistory(profileId, entry) {
    const cmd = String(entry && entry.command || '').trim();
    if (!cmd) return;
    const dir = this.getProfileDir(profileId);
    const list = this.getHistory(profileId);
    list.push({
      id: crypto.randomBytes(6).toString('hex'),
      timestamp: new Date().toISOString(),
      protocol: entry.protocol || 'ssh',
      sessionName: String(entry.sessionName || '').slice(0, 120),
      target: String(entry.target || '').slice(0, 255),
      command: cmd.slice(0, 2048)
    });
    this._writeJson(path.join(dir, 'history.json'), list.slice(-5000));
    this._touch(profileId);
  }

  clearHistory(profileId = this.getActiveProfileId()) {
    this._writeJson(path.join(this.getProfileDir(profileId), 'history.json'), []);
    this._touch(profileId);
  }

  getProfileBundle(profileId = this.getActiveProfileId()) {
    const dir = this.getProfileDir(profileId);
    const meta = this._readJson(path.join(dir, 'profile.json'), null);
    if (!meta) throw new Error('Profile not found');
    return {
      meta,
      sessions: this.getSessions(profileId),
      history: this.getHistory(profileId),
      keysDir: this.getKeysDir(profileId)
    };
  }

  _touch(profileId) {
    const metaPath = path.join(this.getProfileDir(profileId), 'profile.json');
    const meta = this._readJson(metaPath, null);
    if (meta) {
      meta.updatedAt = new Date().toISOString();
      this._writeJson(metaPath, meta);
    }
  }
}

module.exports = { ProfileManager };
