// Advertising requests (lead capture). Advertisers submit requests; admins coordinate price
// and can also launch a matching network campaign directly inside the unified bot.

import { REQUEST_STATUS, REQUEST_TYPES } from '../core/adtypes.js';
import { bar, esc, fa, faDateTime } from '../core/format.js';
import { all, get, run } from './db.js';
import { getById } from './users.js';

export { REQUEST_STATUS, REQUEST_TYPES };

export function typeLabel(code) {
  const t = REQUEST_TYPES[code];
  return t ? `${t.emoji} ${t.label}` : esc(code);
}

export async function createRequest({ userId, tgId, adType, target, title = '', category = '', note = '' }) {
  if (!REQUEST_TYPES[adType]) throw new Error(`unknown ad type ${adType}`);
  const ins = await run(
    `INSERT INTO requests (user_id, tg_id, ad_type, target, title, category, note, status)
     VALUES (:u, :t, :ad, :g, :ti, :c, :n, 'new') RETURNING *`,
    { u: userId, t: tgId, ad: adType, g: target, ti: title, c: category, n: note },
  );
  return ins.rows?.[0] || null;
}

export async function getRequest(id) {
  return get('SELECT * FROM requests WHERE id = :id', { id: Number(id) });
}

export async function userRequests(tgId, limit = 10) {
  return all(
    `SELECT r.*, nc.status AS camp_status, nc.delivered AS camp_delivered, nc.quota AS camp_quota
     FROM requests r
     LEFT JOIN net_campaigns nc ON nc.id = r.net_campaign_id
     WHERE r.tg_id = :t
     ORDER BY r.id DESC LIMIT :l`,
    { t: tgId, l: limit },
  );
}

export async function countUserRequests(tgId) {
  const row = await get('SELECT count(*) AS n FROM requests WHERE tg_id = :t', { t: tgId });
  return Number(row?.n || 0);
}

export async function requestsByStatus(statuses, { limit, offset }) {
  const params = { l: limit + 1, o: offset };
  statuses.forEach((s, i) => (params[`s${i}`] = s));
  return all(
    `SELECT r.*, nc.status AS camp_status, nc.delivered AS camp_delivered, nc.quota AS camp_quota
     FROM requests r
     LEFT JOIN net_campaigns nc ON nc.id = r.net_campaign_id
     WHERE r.status IN (${statuses.map((_, i) => `:s${i}`).join(', ')})
     ORDER BY r.id DESC LIMIT :l OFFSET :o`,
    params,
  );
}

export async function requestsByUser(tgId, { limit = 10, offset = 0 } = {}) {
  return all(
    `SELECT r.*, nc.status AS camp_status, nc.delivered AS camp_delivered, nc.quota AS camp_quota
     FROM requests r
     LEFT JOIN net_campaigns nc ON nc.id = r.net_campaign_id
     WHERE r.tg_id = :t ORDER BY r.id DESC LIMIT :l OFFSET :o`,
    { t: tgId, l: limit + 1, o: offset },
  );
}

export async function countByStatus() {
  const rows = await all('SELECT status, count(*) AS n FROM requests GROUP BY status');
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

export async function setRequestStatus(id, status, adminTgId) {
  if (!REQUEST_STATUS[status]) throw new Error(`unknown status ${status}`);
  const res = await run(
    'UPDATE requests SET status = :s, handled_by = :a, updated_at = unixepoch() WHERE id = :id RETURNING *',
    { s: status, a: adminTgId, id: Number(id) },
  );
  return res.rows?.[0] || null;
}

export async function linkRequestCampaign(id, { orderId = null, netCampaignId = null }) {
  const res = await run(
    `UPDATE requests
     SET order_id = COALESCE(:oid, order_id),
         net_campaign_id = COALESCE(:nid, net_campaign_id),
         status = CASE WHEN status = 'new' THEN 'talking' ELSE status END,
         updated_at = unixepoch()
     WHERE id = :id RETURNING *`,
    { id: Number(id), oid: orderId, nid: netCampaignId },
  );
  return res.rows?.[0] || null;
}

/** When a linked campaign finishes, mark an open request as done automatically. */
export async function completeLinkedRequest(netCampaignId = null, orderId = null) {
  if (netCampaignId == null && orderId == null) return null;
  const res = await run(
    `UPDATE requests SET status = 'done', updated_at = unixepoch()
     WHERE status IN ('new', 'talking')
       AND ((:nid IS NOT NULL AND net_campaign_id = :nid) OR (:oid IS NOT NULL AND order_id = :oid))
     RETURNING *`,
    { nid: netCampaignId, oid: orderId },
  );
  return res.rows?.[0] || null;
}

/** "@name (id)" of the user who invited this one (by internal users.id), or null. */
export async function referrerLabelByUserId(referrerUserId) {
  if (!referrerUserId) return null;
  const ref = await getById(Number(referrerUserId));
  if (!ref) return null;
  const name = ref.username ? `@${esc(ref.username)}` : esc(ref.first_name || 'کاربر');
  return `${name} (<code>${ref.tg_id}</code>)`;
}

/** Card of one request; `owner` (admin view) adds who sent it. */
export function requestCard(r, { owner = null, referrer = null, campaign = null } = {}) {
  const cleanTarget = String(r.target || '').replace(/^@/, '').toLowerCase();
  const titleSuffix = r.title && r.title.toLowerCase() !== cleanTarget ? ` (${esc(r.title)})` : '';
  const lines = [
    `📄 <b>درخواست #${fa(r.id)}</b>`,
    '',
    `🏷 نوع تبلیغ: <b>${typeLabel(r.ad_type)}</b>`,
    `📢 کانال: ${esc(r.target)}${titleSuffix}`,
    r.category ? `🗂 دسته کانال: ${esc(r.category)}` : null,
    r.note ? `📝 توضیحات: ${esc(r.note)}` : null,
    owner ? `👤 درخواست‌دهنده: ${owner}` : null,
    referrer ? `🤝 معرف: ${referrer}` : null,
    `📌 وضعیت: ${REQUEST_STATUS[r.status] || esc(r.status)}`,
    campaign ? `📣 کمپین شبکه #${fa(campaign.id)}: ${bar(campaign.delivered, campaign.quota)} (${fa(campaign.delivered)}/${fa(campaign.quota)})` : null,
    `🕒 ثبت: ${faDateTime(Number(r.created_at))}`,
  ];
  return lines.filter((l) => l !== null).join('\n');
}
