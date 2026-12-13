// Advertiser's saved target channels (distinct from publisher `media`).

import { BotApiError } from 'sdk';
import { all, get, run } from './db.js';

export function listAdvChannels(tgId) {
  return all('SELECT * FROM adv_channels WHERE tg_id = :t ORDER BY id DESC', { t: tgId });
}

export function getAdvChannel(id, tgId) {
  return get('SELECT * FROM adv_channels WHERE id = :id AND tg_id = :t', { id: Number(id), t: tgId });
}

export async function saveAdvChannel({ userId, tgId, username, title = '', chatId = null }) {
  const clean = String(username || '').replace(/^@/, '').toLowerCase();
  if (!clean) return null;
  const res = await run(
    `INSERT INTO adv_channels (user_id, tg_id, username, title, chat_id)
     VALUES (:u, :t, :un, :ti, :cid)
     ON CONFLICT (tg_id, username) DO UPDATE SET
       title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE adv_channels.title END,
       chat_id = COALESCE(excluded.chat_id, adv_channels.chat_id)
     RETURNING *`,
    { u: userId, t: tgId, un: clean, ti: String(title || '').slice(0, 128), cid: chatId },
  );
  return res.rows?.[0] || null;
}

export async function deleteAdvChannel(id, tgId) {
  const res = await run('DELETE FROM adv_channels WHERE id = :id AND tg_id = :t', { id: Number(id), t: tgId });
  return Boolean(res.rowsAffected);
}

/** Look up a public channel via Bot API. Returns { username, title, id } or null. */
export async function lookupPublicChannel(io, username) {
  try {
    const clean = String(username || '').replace(/^@/, '');
    if (!clean) return null;
    const chat = await io.call('getChat', { chat_id: `@${clean}` });
    if (!chat || (chat.type !== 'channel' && chat.type !== 'supergroup')) return null;
    return { username: (chat.username || clean).toLowerCase(), title: chat.title || clean, id: Number(chat.id) };
  } catch (e) {
    if (e instanceof BotApiError) return null;
    return null;
  }
}
