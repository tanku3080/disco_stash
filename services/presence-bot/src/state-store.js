import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Persisted bot state: { syncToken, messages: { [roomId]: {eventId, body} } }
 * Surviving restarts avoids duplicate 通話中 messages and replaying old
 * ban events.
 */
export class StateStore {
  constructor({ filePath = null, logger = null } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.state = { syncToken: null, messages: {} };
    this.saveQueue = Promise.resolve();
  }

  async load() {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.state = { syncToken: parsed.syncToken ?? null, messages: parsed.messages || {} };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger?.warn('bot state load failed; starting empty', { error: err.message });
      }
    }
  }

  save() {
    if (!this.filePath) return Promise.resolve();
    const snapshot = JSON.stringify(this.state, null, 2);
    this.saveQueue = this.saveQueue.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      await writeFile(tmp, snapshot, 'utf8');
      await rename(tmp, this.filePath);
    }).catch((err) => this.logger?.error('bot state save failed', { error: err.message }));
    return this.saveQueue;
  }

  setSyncToken(token) {
    this.state.syncToken = token;
    void this.save();
  }

  getMessage(roomId) {
    return this.state.messages[roomId] || null;
  }

  setMessage(roomId, message) {
    if (message) this.state.messages[roomId] = message;
    else delete this.state.messages[roomId];
    void this.save();
  }
}
