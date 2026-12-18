import { createHash, randomBytes } from 'node:crypto';

// Naming rules from skyway-call-design.md §4.2:
//   SkyWay Room name   = "disco-" + first 24 hex chars of SHA-256(Matrix room ID)
//   SkyWay Member name = first 16 hex chars of SHA-256(MXID) + "-" + session short ID
// Both satisfy SkyWay's name charset (a-zA-Z0-9-._%*) and 1..128 length limit.

export function sha256Hex(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex');
}

export function skywayRoomName(matrixRoomId) {
  return `disco-${sha256Hex(matrixRoomId).slice(0, 24)}`;
}

export function memberNamePrefix(mxid) {
  return sha256Hex(mxid).slice(0, 16);
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function isValidSessionId(v) {
  return typeof v === 'string' && SESSION_ID_RE.test(v);
}

export function skywayMemberName(mxid, sessionId) {
  const sid = isValidSessionId(sessionId)
    ? sessionId
    : randomBytes(4).toString('hex'); // 8 hex chars
  return `${memberNamePrefix(mxid)}-${sid}`;
}

// Matrix IDs: room "!local:server", user "@local:server". Server part may
// contain a port. Keep validation permissive but reject whitespace/control.
const ROOM_ID_RE = /^![^\s:]+:[^\s]+$/;
const MXID_RE = /^@[^\s:]+:[^\s]+$/;

export const isValidRoomId = (v) => typeof v === 'string' && v.length <= 255 && ROOM_ID_RE.test(v);
export const isValidMxid = (v) => typeof v === 'string' && v.length <= 255 && MXID_RE.test(v);
