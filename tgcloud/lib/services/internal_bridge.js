// Direct in-process bridge from the Advertiser side (`campaigns` / `requests`) to the
// Publisher Network (`net_campaigns`). Replaces Bot-to-Bot Telegram messages inside the unified bot.

import { BotApiError } from 'sdk';
import { run } from './db.js';
import { upsertCampaign } from './network.js';
import { getOrder, metaOf } from './orders.js';
import { linkRequestCampaign } from './requests.js';

const NETWORK_TYPES = ['member', 'uploader', 'view', 'daily'];
const NET_STATUS = {
  active: 'running',
  paused: 'paused',
  done: 'done',
  canceled: 'cancelled',
  rejected: 'cancelled',
};

function usernameOf(o) {
  const meta = metaOf(o);
  if (meta.username) return String(meta.username).replace(/^@/, '');
  const m = /^(?:@|https?:\/\/t\.me\/)([A-Za-z][A-Za-z0-9_]{3,31})\/?$/i.exec(String(o.target || '').trim());
  return m ? m[1] : null;
}

export function campaignPayload(o) {
  const meta = metaOf(o);
  const quota = Number(o.quantity) + (['member', 'uploader'].includes(o.ad_type) ? Number(o.refills || 0) : 0);
  const iso = (t) => (Number(t) ? new Date(Number(t) * 1000).toISOString() : null);
  return {
    id: Number(o.id),
    request_id: o.request_id ? Number(o.request_id) : null,
    ad_type: o.ad_type,
    title: String(o.title || o.note || o.target || `#${o.id}`).slice(0, 256),
    unit_price: Number(o.unit_price),
    quota,
    status: NET_STATUS[o.status] || 'paused',
    grade: o.grade || null,
    meta,
    chat_id: Number(meta.chat_id || 0),
    username: usernameOf(o),
    starts_at: iso(o.starts_at),
    ends_at: iso(o.ends_at),
  };
}

async function resolveChat(p, io = null) {
  if (Number(p.chat_id) || !p.username) return p;
  try {
    const clean = String(p.username).replace(/^@/, '');
    const chat = io ? await io.call('getChat', { chat_id: `@${clean}` }) : null;
    if (chat) return { ...p, chat_id: Number(chat.id), title: p.title || chat.title };
  } catch (e) {
    if (!(e instanceof BotApiError)) throw e;
    console.warn(`internal bridge: cannot resolve @${p.username}: ${e.description || e.message}`);
  }
  return p;
}

async function logInternal(path, result) {
  try {
    await run('INSERT INTO bridge_log (dir, path, result, created_at) VALUES (:d, :p, :r, unixepoch())', {
      d: 'int',
      p: String(path || '').slice(0, 64),
      r: String(result || '').slice(0, 300),
    });
    await run('DELETE FROM bridge_log WHERE id <= (SELECT MAX(id) FROM bridge_log) - 500');
  } catch (e) {
    console.warn('internal bridge log failed', e?.message || e);
  }
}

/** Sync an advertiser order (`campaigns`) directly to `net_campaigns` inside the same bot. */
export async function syncOrder(orderId, io = null) {
  const o = await getOrder(orderId);
  if (!o || !NETWORK_TYPES.includes(o.ad_type) || !(o.status in NET_STATUS)) return null;
  if (['rejected', 'canceled'].includes(o.status) && !metaOf(o).synced) return null;
  const payload = await resolveChat(campaignPayload(o), io);
  const camp = await upsertCampaign(payload);
  if (!metaOf(o).synced) {
    await run(`UPDATE campaigns SET meta = json_set(meta, '$.synced', 1) WHERE id = :id`, { id: o.id });
  }
  if (o.request_id && camp) {
    await linkRequestCampaign(o.request_id, { orderId: o.id, netCampaignId: camp.id });
  }
  await logInternal('/internal/campaign/upsert', `order ${o.id} -> net ${camp?.id ?? 'none'} chat ${camp?.chat_id ?? 0} ${camp?.status ?? ''}`);
  return camp;
}

/** Keep a linked `campaigns` order in sync when an admin pauses/resumes/cancels a `net_campaigns` row. */
export async function syncNetworkStatus(netCamp) {
  if (!netCamp || netCamp.ext_id == null) return;
  const map = { paused: 'paused', running: 'active', cancelled: 'canceled', done: 'done' };
  const st = map[netCamp.status];
  if (!st) return;
  await run(`UPDATE campaigns SET status = :s, updated_at = unixepoch() WHERE id = :id AND status IN ('active', 'paused')`, {
    s: st,
    id: Number(netCamp.ext_id),
  });
}
