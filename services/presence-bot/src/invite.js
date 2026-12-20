import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

// Admin-only "!invite" command: asks the root invite-issuer process (via
// request files in a shared directory) to mint a one-time registration
// token with mas-cli, then DMs the token to the admin. The bot itself
// cannot read the MAS config, hence the file handoff.
export function extractInviteCommands(syncResponse, adminMxid) {
  const commands = [];
  if (!adminMxid) return commands;
  const joined = syncResponse?.rooms?.join || {};
  for (const [roomId, room] of Object.entries(joined)) {
    for (const ev of room?.timeline?.events || []) {
      if (ev.type !== 'm.room.message') continue;
      if (ev.sender !== adminMxid) continue;
      const body = typeof ev.content?.body === 'string' ? ev.content.body.trim() : '';
      if (body === '!invite' || body === '！invite') {
        commands.push({ roomId, eventId: ev.event_id });
      }
    }
  }
  return commands;
}

export function generateInviteToken() {
  return 'disco-' + randomBytes(18).toString('base64url');
}

export async function requestInviteToken({ dir, token, timeoutMs = 60000, pollMs = 1000 }) {
  await mkdir(dir, { recursive: true });
  const id = randomBytes(8).toString('hex');
  const reqPath = path.join(dir, `req-${id}.json`);
  const resPath = path.join(dir, `res-${id}.json`);
  await writeFile(reqPath, JSON.stringify({ token }), { mode: 0o600 });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      try {
        const res = JSON.parse(await readFile(resPath, 'utf8'));
        if (res.ok) return token;
        throw new Error(res.error || 'invite issuer failed');
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error('invite issuer timed out');
  } finally {
    await unlink(reqPath).catch(() => {});
    await unlink(resPath).catch(() => {});
  }
}
