import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { memberNamePrefix } from './names.js';

/**
 * Call presence state, in memory + persisted to a JSON file.
 *
 * Shape:
 * {
 *   rooms: {   // keyed by Matrix room ID
 *     [roomId]: {
 *       roomName,                 // SkyWay room name
 *       participants: {           // keyed by SkyWay member name
 *         [memberName]: { memberName, memberId, mxid, displayName, joinedAt }
 *       },
 *       knownMembers: {           // memberName -> {mxid, displayName, lastIssuedAt}
 *       },
 *       updatedAt
 *     }
 *   }
 * }
 * knownMembers is recorded at token issuance so webhook events (which only
 * carry member name/metadata) and ban removal can resolve MXIDs, and so a
 * banned user's every session can be force-removed.
 */
export class PresenceStore {
  constructor({ filePath = null, logger = null } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.state = { rooms: {} };
    this.saveQueue = Promise.resolve();
  }

  async load() {
    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.rooms) this.state = parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger?.warn('presence state load failed; starting empty', { error: err.message });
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
    }).catch((err) => {
      this.logger?.error('presence state save failed', { error: err.message });
    });
    return this.saveQueue;
  }

  room(roomId, roomName) {
    let r = this.state.rooms[roomId];
    if (!r) {
      r = { roomName, participants: {}, knownMembers: {}, updatedAt: null };
      this.state.rooms[roomId] = r;
    }
    if (roomName) r.roomName = roomName;
    return r;
  }

  roomIdBySkywayName(roomName) {
    for (const [roomId, r] of Object.entries(this.state.rooms)) {
      if (r.roomName === roomName) return roomId;
    }
    return null;
  }

  recordIssuedMember(roomId, roomName, memberName, { mxid, displayName }) {
    const r = this.room(roomId, roomName);
    r.knownMembers[memberName] = {
      mxid, displayName: displayName ?? null, lastIssuedAt: new Date().toISOString(),
    };
    r.updatedAt = new Date().toISOString();
    void this.save();
  }

  /**
   * Resolve identity for a webhook member. The server-side issuance record
   * (knownMembers) is authoritative for mxid/displayName: client-supplied
   * metadata is untrusted (a participant could claim someone else's MXID)
   * and is kept separately as displayMetadata only. Without an issuance
   * record the member is unidentified (mxid null) rather than trusting
   * metadata.
   */
  resolveMember(roomId, memberName, metadata) {
    const known = this.state.rooms[roomId]?.knownMembers?.[memberName];
    let meta = null;
    if (typeof metadata === 'string' && metadata) {
      try { meta = JSON.parse(metadata); } catch { /* free-form metadata */ }
    }
    return {
      mxid: known?.mxid || null,
      displayName: known?.displayName || null,
      displayMetadata: meta
        ? { mxid: meta.mxid ?? null, displayName: meta.displayName ?? null }
        : null,
    };
  }

  memberJoined(roomId, roomName, { memberName, memberId = null, metadata = null, at = null }) {
    const r = this.room(roomId, roomName);
    const info = this.resolveMember(roomId, memberName, metadata);
    r.participants[memberName] = {
      memberName,
      memberId,
      mxid: info.mxid,
      displayName: info.displayName,
      displayMetadata: info.displayMetadata,
      joinedAt: at || new Date().toISOString(),
    };
    r.updatedAt = new Date().toISOString();
    void this.save();
    return this.presence(roomId);
  }

  memberLeft(roomId, roomName, memberName) {
    const r = this.room(roomId, roomName);
    delete r.participants[memberName];
    r.updatedAt = new Date().toISOString();
    void this.save();
    return this.presence(roomId);
  }

  roomClosed(roomId, roomName) {
    const r = this.room(roomId, roomName);
    r.participants = {};
    r.updatedAt = new Date().toISOString();
    void this.save();
    return this.presence(roomId);
  }

  /**
   * Reconcile with SkyWay findRoom result (webhooks may be lost/duplicated).
   * `members` is [{id, name, metadata}].
   */
  reconcile(roomId, roomName, members) {
    const r = this.room(roomId, roomName);
    const next = {};
    for (const m of members || []) {
      if (!m?.name) continue;
      const prev = r.participants[m.name];
      const info = this.resolveMember(roomId, m.name, m.metadata);
      next[m.name] = {
        memberName: m.name,
        memberId: m.id ?? prev?.memberId ?? null,
        mxid: info.mxid,
        displayName: info.displayName,
        displayMetadata: info.displayMetadata,
        joinedAt: prev?.joinedAt || new Date().toISOString(),
      };
    }
    r.participants = next;
    r.updatedAt = new Date().toISOString();
    void this.save();
    return this.presence(roomId);
  }

  /** All member names ever issued to `mxid` in this room (for ban removal). */
  memberNamesForMxid(roomId, mxid) {
    const r = this.state.rooms[roomId];
    const names = new Set();
    if (r) {
      for (const [name, info] of Object.entries(r.knownMembers)) {
        if (info.mxid === mxid) names.add(name);
      }
      for (const p of Object.values(r.participants)) {
        if (p.mxid === mxid) names.add(p.memberName);
      }
    }
    // Also match by deterministic prefix in case state was lost.
    const prefix = `${memberNamePrefix(mxid)}-`;
    if (r) {
      for (const name of Object.keys(r.participants)) {
        if (name.startsWith(prefix)) names.add(name);
      }
    }
    return [...names];
  }

  presence(roomId) {
    const r = this.state.rooms[roomId];
    const participants = r
      ? Object.values(r.participants).sort((a, b) => String(a.joinedAt).localeCompare(String(b.joinedAt)))
      : [];
    return {
      roomId,
      roomName: r?.roomName ?? null,
      active: participants.length > 0,
      participantCount: participants.length,
      participants,
      updatedAt: r?.updatedAt ?? null,
    };
  }

  allPresence() {
    return Object.keys(this.state.rooms).map((roomId) => this.presence(roomId));
  }

  knownRoomIds() {
    return Object.keys(this.state.rooms);
  }
}
