import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

// Minimal HS256 JWT signing with node:crypto (no external dependency).
// SkyWay Auth Token / Admin Auth Token are HS256 JWTs signed with the
// application secret key (see README for official doc links).

const b64url = (input) =>
  Buffer.from(input).toString('base64url');

export function signHs256Jwt(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

export function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('malformed JWT');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

/**
 * Build a SkyWay Auth Token (version 3) scoped to exactly one room and one
 * member, with SFU publish/subscribe. Least privilege vs. the official
 * sample: the backend creates the room server-side (findOrCreateRoom)
 * before issuing, so room methods are empty — no "create", no room
 * "updateMetadata", no "close" (one participant cannot close the room for
 * everyone; the backend closes empty rooms via the Room API). Speech
 * transcription (stt) is explicitly disabled; it is not used.
 */
export function createSkywayAuthToken({
  appId, secretKey, roomName, memberName,
  ttlSeconds = 7200, nowSeconds = Math.floor(Date.now() / 1000),
  maxSubscribersLimit = 10, noiseCancelling = false,
}) {
  const payload = {
    jti: randomUUID(),
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
    version: 3,
    scope: {
      appId,
      turn: { enabled: true },
      analytics: { enabled: false },
      noiseCancelling: { enabled: Boolean(noiseCancelling) },
      rooms: [
        {
          id: '*',
          name: roomName,
          methods: [],
          stt: { enabled: false },
          sfu: { enabled: true, maxSubscribersLimit },
          member: {
            id: '*',
            name: memberName,
            methods: ['publish', 'subscribe', 'updateMetadata'],
          },
        },
      ],
    },
  };
  return { token: signHs256Jwt(payload, secretKey), payload };
}

/** SkyWay Admin Auth Token for the Room API (exp must be <= iat + 3 days). */
export function createSkywayAdminToken({
  appId, secretKey, ttlSeconds = 3600,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  return signHs256Jwt(
    { iat: nowSeconds, jti: randomUUID(), exp: nowSeconds + ttlSeconds, appId },
    secretKey,
  );
}

/**
 * Verify a SkyWay Webhook signature per official docs:
 *   signature = hex(HMAC-SHA256(signingSecret, rawBody + timestampHeader))
 * Headers: X-SkyWay-Signature (hex), X-SkyWay-Request-Timestamp (seconds).
 */
export function verifyWebhookSignature({
  signingSecret, rawBody, timestamp, signature,
  toleranceSeconds = 300, nowMs = Date.now(),
}) {
  if (!signingSecret || !timestamp || !signature) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return false;
  if (toleranceSeconds != null && Math.abs(nowMs - tsNum * 1000) > toleranceSeconds * 1000) {
    return false;
  }
  const expectedHex = createHmac('sha256', signingSecret)
    .update(`${rawBody}${String(timestamp)}`)
    .digest('hex');
  const expected = Buffer.from(expectedHex, 'hex');
  let received;
  try { received = Buffer.from(String(signature), 'hex'); } catch { return false; }
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

export function timingSafeStringEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}
