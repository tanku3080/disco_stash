import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

// Moderator-or-above "!invite" command: asks the root invite-issuer process (via
// request files in a shared directory) to mint a one-time registration
// token with mas-cli, then DMs the token to the admin. The bot itself
// cannot read the MAS config, hence the file handoff.
export function extractInviteCommands(syncResponse, botUserId) {
  const commands = [];
  const joined = syncResponse?.rooms?.join || {};
  for (const [roomId, room] of Object.entries(joined)) {
    for (const ev of room?.timeline?.events || []) {
      if (ev.type !== 'm.room.message') continue;
      if (!ev.sender || ev.sender === botUserId) continue;
      const body = typeof ev.content?.body === 'string' ? ev.content.body.trim() : '';
      if (body === '!invite' || body === '！invite') {
        commands.push({ roomId, eventId: ev.event_id, sender: ev.sender });
      }
    }
  }
  return commands;
}

// Moderator is power level 50, administrator 100 in Matrix rooms.
export function powerLevelOf(powerLevels, mxid) {
  if (!powerLevels) return 0;
  const users = powerLevels.users || {};
  if (typeof users[mxid] === 'number') return users[mxid];
  return typeof powerLevels.users_default === 'number' ? powerLevels.users_default : 0;
}

export const INVITE_MIN_POWER_LEVEL = 50;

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

export function inviteGuideMessage(token, serverName) {
  return [
    '招待トークン（1回限り・7日有効）:',
    token,
    '',
    '【初めての導入方法】',
    'Discordの代わりに「Element X」というアプリを使います。',
    '',
    '■ iPhoneの人',
    '1. App Storeで「Element X」をインストール',
    '   https://apps.apple.com/us/app/element-x-secure-chat-call/id1631335820',
    '2. アプリを開いて「アカウントを作成」',
    `3. ホームサーバーを matrix.org から ${serverName} に変更`,
    '4. ユーザー名とパスワードを決めて、上の招待トークンを入力',
    '',
    '■ Androidの人',
    '1. Google Playで「Element X」をインストール',
    '   https://play.google.com/store/apps/details?id=io.element.android.x',
    '2. アプリを開いて「アカウントを作成」',
    `3. ホームサーバーを matrix.org から ${serverName} に変更`,
    '4. ユーザー名とパスワードを決めて、上の招待トークンを入力',
    '',
    '■ PCの人',
    `ブラウザで https://${serverName}/ を開いて「アカウントを作成」。`,
    'ホームサーバーは自動で入ります。招待トークンを入力してください。',
    '',
    '登録できたら、ユーザー名を管理者に教えてください。部屋に招待します。',
    '通話は部屋の「通話中」メッセージのリンクから参加できます。',
  ].join('\n');
}
