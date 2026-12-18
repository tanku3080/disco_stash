// Pure logic: presence message formatting + diffing. No I/O, unit-tested.

export function callPageLink(callPageBaseUrl, roomId) {
  return `${callPageBaseUrl.replace(/\/+$/, '')}/?room_id=${encodeURIComponent(roomId)}`;
}

const escapeHtml = (s) => String(s)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

/** Unique display labels, one per MXID (multi-device joins collapse). */
export function participantLabels(participants = []) {
  const seen = new Set();
  const labels = [];
  for (const p of participants) {
    const key = p.mxid || p.memberName;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    labels.push(p.displayName || p.mxid || p.memberName);
  }
  return labels;
}

/**
 * Message content for the "🔊 通話中" notice (design §5). The link is the
 * Element X entry point (external browser, standalone call page).
 */
export function formatPresenceMessage({ participants = [], link }) {
  const labels = participantLabels(participants);
  const names = labels.join(', ');
  const body = `🔊 通話中: ${names}\n参加する: ${link}`;
  const formattedBody = `🔊 通話中: ${escapeHtml(names)}<br>`
    + `参加する: <a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`;
  return {
    msgtype: 'm.notice',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: formattedBody,
  };
}

export function formatEndedMessage() {
  return { msgtype: 'm.notice', body: '🔇 通話終了' };
}

/**
 * Decide what to do for one room.
 * prev: { eventId, body } | null  (what the bot last posted, from state file)
 * presence: { active, participants }
 * Returns { action: 'post'|'edit'|'end'|'none', content? }
 *  - post: call started, no live message
 *  - edit: participants changed
 *  - end:  call ended; edit the live message to 通話終了 (design §5),
 *          after which the caller clears prev so the next call posts fresh
 */
export function diffPresence(prev, presence, link) {
  if (!presence?.active) {
    return prev?.eventId
      ? { action: 'end', content: formatEndedMessage() }
      : { action: 'none' };
  }
  const content = formatPresenceMessage({ participants: presence.participants, link });
  if (!prev?.eventId) return { action: 'post', content };
  if (prev.body !== content.body) return { action: 'edit', content };
  return { action: 'none' };
}

/** Wrap content as an m.replace edit of `eventId`. */
export function editContent(eventId, content) {
  return {
    msgtype: 'm.notice',
    body: `* ${content.body}`,
    ...(content.formatted_body
      ? { format: 'org.matrix.custom.html', formatted_body: `* ${content.formatted_body}` }
      : {}),
    'm.new_content': content,
    'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
  };
}

/**
 * Extract ban/leave actions from a /sync response.
 * Returns [{roomId, mxid, membership}] for m.room.member events where the
 * target user was banned or left (design §4.3: force-remove from SkyWay).
 * The bot's own membership changes are ignored.
 */
export function extractRemovals(syncResponse, botUserId) {
  const removals = [];
  const joined = syncResponse?.rooms?.join || {};
  for (const [roomId, room] of Object.entries(joined)) {
    const events = room?.timeline?.events || [];
    for (const ev of events) {
      if (ev.type !== 'm.room.member') continue;
      const membership = ev.content?.membership;
      if (membership !== 'ban' && membership !== 'leave') continue;
      const target = ev.state_key;
      if (!target || target === botUserId) continue;
      removals.push({ roomId, mxid: target, membership });
    }
  }
  return removals;
}
