import { createServer } from 'node:http';
import { createSkywayAuthToken, verifyWebhookSignature, timingSafeStringEqual } from './jwt.js';
import {
  isValidMxid, isValidRoomId, isValidSessionId,
  skywayMemberName, skywayRoomName,
} from './names.js';
import { RateLimiter } from './rate-limit.js';
import { UpstreamError } from './matrix.js';
import { silentLogger } from './logger.js';

const MAX_BODY_BYTES = 16 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'request body must be a JSON object');
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

const sendError = (res, status, code, message, headers) =>
  sendJson(res, status, { error: { code, message } }, headers);

/**
 * deps: { matrix, skyway, presence (PresenceStore), logger?, now? }
 */
export function createApp(cfg, deps) {
  const logger = deps.logger || silentLogger;
  const ipLimiter = new RateLimiter({ limit: cfg.ipRateLimitPerMinute, windowMs: 60_000 });
  const tokenLimiter = new RateLimiter({ limit: cfg.tokenRateLimitPerHour, windowMs: 3_600_000 });

  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin || !cfg.allowedOrigins?.includes(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    };
  }

  async function handleToken(req, res) {
    const ip = req.socket.remoteAddress || 'unknown';
    const ipCheck = ipLimiter.check(ip);
    if (!ipCheck.allowed) {
      return sendError(res, 429, 'RATE_LIMITED', 'too many requests',
        { 'Retry-After': String(ipCheck.retryAfterSeconds), ...corsHeaders(req) });
    }
    const body = await readJson(req);
    const roomId = body.room_id ?? body.roomId;
    const openidToken = body.openid_token ?? body.openidToken;
    const masToken = body.mas_access_token ?? body.masAccessToken;
    const sessionId = body.session_id ?? body.sessionId;

    if (!isValidRoomId(roomId)) {
      throw new HttpError(400, 'BAD_ROOM_ID', 'room_id must be a Matrix room ID');
    }
    if (sessionId !== undefined && !isValidSessionId(sessionId)) {
      throw new HttpError(400, 'BAD_SESSION_ID', 'session_id must match [A-Za-z0-9_-]{1,32}');
    }
    const hasOpenId = typeof openidToken === 'string' && openidToken.length > 0 && openidToken.length <= 4096;
    const hasMas = typeof masToken === 'string' && masToken.length > 0 && masToken.length <= 8192;
    if (hasOpenId === hasMas) {
      throw new HttpError(400, 'BAD_CREDENTIAL',
        'provide exactly one of openid_token / mas_access_token');
    }

    // 1. Authenticate: Matrix OpenID token (widget + standalone) or MAS OIDC.
    const mxid = hasOpenId
      ? await deps.matrix.verifyOpenIdToken(openidToken)
      : await deps.matrix.verifyMasAccessToken(masToken);
    if (!mxid) throw new HttpError(401, 'UNAUTHORIZED', 'invalid or expired token');

    const tokenCheck = tokenLimiter.check(mxid);
    if (!tokenCheck.allowed) {
      return sendError(res, 429, 'RATE_LIMITED', 'token issuance rate limit exceeded',
        { 'Retry-After': String(tokenCheck.retryAfterSeconds), ...corsHeaders(req) });
    }

    // 2. Authorize: must currently be joined (ban/leave/invite all denied).
    //    Token refresh re-runs this, so banned users cannot renew.
    const membership = await deps.matrix.getMembership(roomId, mxid);
    if (membership !== 'join') {
      logger.info('token denied: not joined', { roomId, membership: membership ?? 'none' });
      throw new HttpError(403, 'NOT_A_MEMBER',
        membership === 'ban' ? 'user is banned from this room' : 'user is not joined to this room');
    }

    // 3. Ensure the SkyWay room exists, then issue a scoped short-lived token.
    const roomName = skywayRoomName(roomId);
    const memberName = skywayMemberName(mxid, sessionId);
    await deps.skyway.findOrCreateRoom(roomName);
    const profile = await deps.matrix.getProfile(mxid);
    const displayName = profile.displayName || mxid;
    const { token, payload } = createSkywayAuthToken({
      appId: cfg.skywayAppId,
      secretKey: cfg.skywaySecretKey,
      roomName,
      memberName,
      ttlSeconds: cfg.tokenTtlSeconds,
      noiseCancelling: cfg.skywayNoiseCancelling,
    });
    deps.presence.recordIssuedMember(roomId, roomName, memberName, { mxid, displayName });
    logger.info('token issued', { roomId, roomName });
    return sendJson(res, 200, {
      skywayToken: token,
      roomName,
      memberName,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      displayName,
      avatarUrl: profile.avatarUrl,
      // Client should set this JSON as the SkyWay member metadata so other
      // participants and the presence bot can show names.
      memberMetadata: JSON.stringify({ mxid, displayName, avatarUrl: profile.avatarUrl }),
    }, corsHeaders(req));
  }

  async function handleWebhook(req, res) {
    const rawBody = await readBody(req);
    // Signature verification is mandatory, including the URL verification
    // handshake: without a signing secret the webhook stays closed (503)
    // so forged notifications cannot alter presence state.
    if (!cfg.skywayWebhookSigningSecret) {
      throw new HttpError(503, 'NOT_CONFIGURED',
        'SKYWAY_WEBHOOK_SIGNING_SECRET is not set; webhook disabled');
    }
    const ok = verifyWebhookSignature({
      signingSecret: cfg.skywayWebhookSigningSecret,
      rawBody,
      timestamp: req.headers['x-skyway-request-timestamp'],
      signature: req.headers['x-skyway-signature'],
    });
    if (!ok) throw new HttpError(401, 'BAD_SIGNATURE', 'webhook signature verification failed');
    let event;
    try { event = JSON.parse(rawBody); } catch {
      throw new HttpError(400, 'BAD_JSON', 'webhook body must be JSON');
    }
    if (cfg.skywayAppId && event.appId && event.appId !== cfg.skywayAppId) {
      throw new HttpError(403, 'WRONG_APP', 'webhook appId does not match');
    }
    // URL verification handshake: echo the challenge as plain text.
    if (event.type === 'WEBHOOK_URL_VERIFICATION') {
      const challenge = event.data?.challenge;
      if (typeof challenge !== 'string') throw new HttpError(400, 'BAD_CHALLENGE', 'missing challenge');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(challenge);
    }

    const roomName = event.data?.room?.name;
    const roomId = roomName ? deps.presence.roomIdBySkywayName(roomName) : null;
    if (!roomName || !roomId) {
      // Unknown room (e.g. state lost): acknowledge so SkyWay stops retrying.
      logger.warn('webhook for unknown room ignored', { type: event.type });
      return sendJson(res, 200, { ok: true, ignored: true });
    }
    const member = event.data?.member;
    switch (event.type) {
      case 'ROOM_MEMBER_JOINED':
        if (member?.name) {
          deps.presence.memberJoined(roomId, roomName, {
            memberName: member.name, memberId: member.id ?? null,
            metadata: member.metadata ?? null, at: event.timestamp ?? null,
          });
        }
        break;
      case 'ROOM_MEMBER_LEFT': {
        if (member?.name) deps.presence.memberLeft(roomId, roomName, member.name);
        // LEFT carries the remaining members; trust it over our bookkeeping.
        const remaining = event.data?.room?.members;
        if (Array.isArray(remaining)) deps.presence.reconcile(roomId, roomName, remaining);
        if (cfg.closeEmptyRoom && !deps.presence.presence(roomId).active) {
          deps.skyway.closeRoom(roomName).catch((err) =>
            logger.warn('closeRoom failed', { roomName, error: err.message }));
        }
        break;
      }
      case 'ROOM_CLOSED':
        deps.presence.roomClosed(roomId, roomName);
        break;
      case 'ROOM_CREATED':
        deps.presence.room(roomId, roomName);
        break;
      default:
        break; // publish/subscribe/recording events: not needed for presence
    }
    logger.info('webhook processed', { type: event.type, roomId });
    return sendJson(res, 200, { ok: true });
  }

  function requireBackendSecret(req) {
    if (!cfg.backendSharedSecret) {
      throw new HttpError(503, 'NOT_CONFIGURED', 'BACKEND_SHARED_SECRET is not set');
    }
    if (!timingSafeStringEqual(req.headers['x-backend-secret'], cfg.backendSharedSecret)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'invalid backend secret');
    }
  }

  /** Force-remove every session of a user (or one member) from a call. */
  async function removeMember(roomId, { mxid = null, memberName = null } = {}) {
    const roomName = skywayRoomName(roomId);
    const names = memberName
      ? [memberName]
      : deps.presence.memberNamesForMxid(roomId, mxid);
    const results = [];
    for (const name of names) {
      const removed = await deps.skyway.removeMember(roomName, name);
      if (removed) deps.presence.memberLeft(roomId, roomName, name);
      results.push({ memberName: name, removed });
    }
    return { roomId, roomName, results };
  }

  async function handleRemoveMember(req, res) {
    requireBackendSecret(req);
    const body = await readJson(req);
    const roomId = body.room_id ?? body.roomId;
    const mxid = body.mxid ?? body.user_id ?? body.userId;
    const memberName = body.member_name ?? body.memberName;
    if (!isValidRoomId(roomId)) throw new HttpError(400, 'BAD_ROOM_ID', 'room_id must be a Matrix room ID');
    if (!memberName && !isValidMxid(mxid)) {
      throw new HttpError(400, 'BAD_USER', 'provide mxid or member_name');
    }
    if (memberName && (typeof memberName !== 'string' || !/^[A-Za-z0-9._%*-]{1,128}$/.test(memberName))) {
      throw new HttpError(400, 'BAD_MEMBER_NAME', 'invalid member_name');
    }
    const result = await removeMember(roomId, { mxid, memberName });
    logger.info('remove-member processed', { roomId, count: result.results.length });
    return sendJson(res, 200, result);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders(req));
        return res.end();
      }
      if (req.method === 'GET' && path === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/token') return await handleToken(req, res);
      if (req.method === 'POST' && path === '/webhook/skyway') return await handleWebhook(req, res);
      if (req.method === 'POST' && path === '/admin/remove-member') return await handleRemoveMember(req, res);
      if (req.method === 'GET' && path === '/presence') {
        requireBackendSecret(req);
        return sendJson(res, 200, { rooms: deps.presence.allPresence() });
      }
      const presenceMatch = /^\/presence\/(.+)$/.exec(path);
      if (req.method === 'GET' && presenceMatch) {
        requireBackendSecret(req);
        const roomId = decodeURIComponent(presenceMatch[1]);
        if (!isValidRoomId(roomId)) throw new HttpError(400, 'BAD_ROOM_ID', 'invalid room ID');
        return sendJson(res, 200, deps.presence.presence(roomId));
      }
      return sendError(res, 404, 'NOT_FOUND', 'not found');
    } catch (err) {
      if (err instanceof HttpError) {
        return sendError(res, err.status, err.code, err.message, corsHeaders(req));
      }
      if (err instanceof UpstreamError) {
        logger.error('upstream error', { path, error: err.message, upstreamStatus: err.upstreamStatus });
        return sendError(res, err.status || 502, 'UPSTREAM_ERROR', err.message, corsHeaders(req));
      }
      logger.error('unhandled error', { path, error: err?.message || String(err) });
      return sendError(res, 500, 'INTERNAL_ERROR', 'internal error', corsHeaders(req));
    }
  });

  return { server, removeMember };
}

/** Periodic findRoom reconciliation (webhooks can be lost/duplicated). */
export function startReconciler(cfg, deps, logger = silentLogger) {
  if (!cfg.reconcileIntervalMs) return () => {};
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // do not overlap reconciliations
    running = true;
    try {
    for (const roomId of deps.presence.knownRoomIds()) {
      try {
        const roomName = skywayRoomName(roomId);
        const room = await deps.skyway.findRoom(roomName);
        if (!room) {
          if (deps.presence.presence(roomId).active) deps.presence.roomClosed(roomId, roomName);
        } else {
          deps.presence.reconcile(roomId, roomName, room.members || []);
          // Re-verify Matrix membership for everyone still in the call:
          // a ban/leave whose webhook/bot path was lost must not leave a
          // non-member in the call. Identity comes from issuance records.
          for (const p of deps.presence.presence(roomId).participants) {
            if (!p.mxid) continue;
            try {
              const membership = await deps.matrix.getMembership(roomId, p.mxid);
              if (membership !== 'join') {
                logger.info('reconciler removing non-member from call',
                  { roomId, mxid: p.mxid, membership: membership ?? 'none' });
                const removed = await deps.skyway.removeMember(roomName, p.memberName);
                if (removed) deps.presence.memberLeft(roomId, roomName, p.memberName);
              }
            } catch (err) {
              logger.warn('reconciler membership check failed',
                { roomId, mxid: p.mxid, error: err.message });
            }
          }
        }
      } catch (err) {
        logger.warn('presence reconcile failed', { roomId, error: err.message });
      }
    }
    } finally { running = false; }
  }, cfg.reconcileIntervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Standby app used when required config (SkyWay keys, bot token, ...) is
 * not set yet: the process stays up (no supervisord restart loop) and
 * clearly reports the call feature as disabled instead of crash-looping.
 * /healthz answers 200 with callEnabled:false; everything else is 503.
 */
export function createDisabledApp(missing, logger = silentLogger) {
  logger.error('call feature disabled: missing required env vars', { missing });
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, callEnabled: false, missing });
    }
    return sendError(res, 503, 'CALL_DISABLED',
      `call feature is not configured (missing: ${missing.join(', ')})`);
  });
  return { server };
}
