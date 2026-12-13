// Advertiser order (campaign) lifecycle & ledger integration.
//
// Supports both:
//   - Request-backed / admin-created campaigns (`budget = 0`, price agreed externally with coordinator)
//   - Paid orders (`budget > 0`: main -> locked -> revenue + refund rest + referral commission)
//
// Uses the unified double-entry ledger (services/ledger.js).

import { AD_TYPES, JOIN_TYPES, MODE_LABEL, ORDER_STATUS, SLOTS } from '../core/adtypes.js';
import { bar, esc, fa, faDateTime } from '../core/format.js';
import { USER_LOCKED, USER_MAIN, transferLegs } from '../core/ledger_rules.js';
import { formatUsdt, orderTotal, percentOf } from '../core/money.js';
import { all, get, parseJson, run } from './db.js';
import * as ledger from './ledger.js';
import { getSetting } from './settings.js';
import { getById, getByTgId } from './users.js';

export const getOrder = (id) => get('SELECT * FROM campaigns WHERE id = :id', { id: Number(id) });

export const metaOf = (o) => parseJson(o && o.meta, {}) || {};

async function postOnce(args) {
  try {
    await ledger.post(args);
    return true;
  } catch (e) {
    if (e instanceof ledger.DuplicateTransaction) return false;
    throw e;
  }
}

/** What `delivered` units cost, capped at the order (same rounding as the budget). */
export function chargeTotal(o, delivered) {
  const qty = Number(o.quantity);
  const d = Math.max(0, Math.min(Number(delivered) || 0, qty));
  if (d >= qty) return Number(o.budget);
  return Math.min(Number(o.budget), orderTotal(Number(o.unit_price), d, Number(o.per || 1)));
}

/**
 * Create an advertiser order/campaign.
 * If `budget > 0`, reserves `budget` from main -> locked (status pending).
 * If `budget === 0` (e.g. coordinator-agreed campaign), marks `initialStatus` (default 'active') with no ledger hold.
 */
export async function createOrder({
  userId, tgId, adType, target, title = '', quantity, unitPrice = 0, budget = null,
  note = '', guarantee = 0, guaranteeDays = 0, grade = '', startsAt = 0, endsAt = 0,
  meta = {}, requestId = null, initialStatus = null,
}) {
  const per = AD_TYPES[adType]?.per || 1;
  const total = budget === null ? (unitPrice > 0 ? orderTotal(unitPrice, quantity, per) : 0) : Number(budget);
  const user = userId ? await getById(userId) : await getByTgId(tgId);
  if (!user) throw new Error('advertiser user not found');

  const ins = await run(
    `INSERT INTO campaigns (
       advertiser_user_id, user_tg_id, request_id, ad_type, status, title, target, note,
       quantity, unit_price, per, budget, guarantee, guarantee_days,
       grade, starts_at, ends_at, meta, updated_at
     ) VALUES (
       :uid, :tg, :rid, :t, 'draft', :ti, :tg_ref, :n,
       :q, :p, :per, :b, :g, :gd,
       :gr, :sa, :ea, :meta, unixepoch()
     ) RETURNING *`,
    {
      uid: user.id,
      tg: user.tg_id,
      rid: requestId,
      t: adType,
      ti: String(title || target || '').slice(0, 256),
      tg_ref: String(target || '').slice(0, 256),
      n: note || '',
      q: quantity,
      p: unitPrice,
      per,
      b: total,
      g: guarantee ? 1 : 0,
      gd: Number(guaranteeDays) || 0,
      gr: grade || '',
      sa: startsAt || 0,
      ea: endsAt || 0,
      meta: JSON.stringify(meta || {}),
    },
  );
  const id = Number(ins.rows[0].id);

  if (total > 0) {
    try {
      const mainAcc = await ledger.userAccountId(user.id, USER_MAIN);
      const lockedAcc = await ledger.userAccountId(user.id, USER_LOCKED);
      await ledger.post({
        kind: 'order_lock',
        legs: transferLegs(mainAcc, lockedAcc, total),
        idempotencyKey: `adv-lock:${id}`,
        description: `رزرو هزینه سفارش #${id}`,
        createdByUserId: user.id,
        meta: { order_id: id },
      });
    } catch (e) {
      await run(`UPDATE campaigns SET status = 'failed', updated_at = unixepoch() WHERE id = :id`, { id });
      throw e;
    }
  }

  const nextStatus = initialStatus || (total > 0 ? 'pending' : 'active');
  await run(`UPDATE campaigns SET status = :st, updated_at = unixepoch() WHERE id = :id AND status = 'draft'`, { id, st: nextStatus });
  return getOrder(id);
}

async function moveStatus(id, from, to, extra = '') {
  const ph = from.map((_, i) => `:f${i}`).join(', ');
  const params = { id: Number(id), to };
  from.forEach((s, i) => (params[`f${i}`] = s));
  const res = await run(
    `UPDATE campaigns SET status = :to, updated_at = unixepoch()${extra} WHERE id = :id AND status IN (${ph})`,
    params,
  );
  return res.rowsAffected === 1;
}

export const approveOrder = (id) => moveStatus(id, ['pending'], 'active');
export const pauseOrder = (id) => moveStatus(id, ['active'], 'paused');
export const resumeOrder = (id) => moveStatus(id, ['paused'], 'active');

/** Raise what the order has paid to `target` (micro-USDT, capped at budget): locked -> revenue. */
export async function chargeTo(id, target, actorTgId = null) {
  const o = await getOrder(id);
  if (!o || Number(o.budget) <= 0) return 0;
  const from = Number(o.charged);
  const amount = Math.min(Number(target), Number(o.budget)) - from;
  if (amount <= 0) return 0;
  const key = `adv-charge:${o.id}:${from}`;
  const lockedAcc = await ledger.userAccountId(Number(o.advertiser_user_id), USER_LOCKED);
  const revenueAcc = await ledger.systemAccountId('platform:revenue');
  let paid = amount;
  const fresh = await postOnce({
    kind: 'order_charge',
    legs: transferLegs(lockedAcc, revenueAcc, amount),
    idempotencyKey: key,
    description: `هزینه سفارش #${o.id}`,
    meta: { order_id: o.id, admin_tg_id: actorTgId },
  });
  if (!fresh) {
    const row = await get(
      `SELECT COALESCE(SUM(e.amount), 0) AS amt FROM ledger_txs t
       JOIN ledger_entries e ON e.tx_id = t.id
       WHERE t.idempotency_key = :k AND e.account_id = :a`,
      { k: key, a: revenueAcc },
    );
    paid = row ? Number(row.amt) : 0;
  }
  await run(`UPDATE campaigns SET charged = :to, updated_at = unixepoch() WHERE id = :id AND charged = :from`, {
    id: o.id, from, to: from + paid,
  });
  return paid;
}

export async function setDelivered(id, delivered, actorTgId = null) {
  const o = await getOrder(id);
  if (!o || !['active', 'paused'].includes(o.status)) return { ok: false, error: 'inactive' };
  if (delivered < Number(o.delivered)) return { ok: false, error: 'decrease' };
  await run(
    `UPDATE campaigns SET delivered = :d, updated_at = unixepoch() WHERE id = :id AND status IN ('active', 'paused')`,
    { d: delivered, id: Number(id) },
  );
  const charged = await chargeTo(id, chargeTotal(o, delivered), actorTgId);
  return { ok: true, charged };
}

export function refundableAmount(o) {
  const owed = Math.max(Number(o.charged || 0), chargeTotal(o, o.delivered));
  return Math.max(0, Number(o.budget) - owed);
}

async function refundRest(id, actorTgId) {
  const o = await getOrder(id);
  const rest = Math.max(0, Number(o.budget) - Number(o.charged));
  if (rest > 0) {
    const lockedAcc = await ledger.userAccountId(Number(o.advertiser_user_id), USER_LOCKED);
    const mainAcc = await ledger.userAccountId(Number(o.advertiser_user_id), USER_MAIN);
    await postOnce({
      kind: 'order_refund',
      legs: transferLegs(lockedAcc, mainAcc, rest),
      idempotencyKey: `adv-refund:${id}`,
      description: `بازگشت باقیمانده سفارش #${id}`,
      meta: { order_id: id, admin_tg_id: actorTgId },
    });
  }
  return rest;
}

async function payCommission(o, actorTgId) {
  const charged = Number(o.charged);
  if (charged <= 0) return { commission: 0, referrerId: null, referrerTgId: null };
  const user = await getById(Number(o.advertiser_user_id));
  if (!user || !user.referrer_id) return { commission: 0, referrerId: null, referrerTgId: null };
  const referrer = await getById(Number(user.referrer_id));
  if (!referrer) return { commission: 0, referrerId: null, referrerTgId: null };
  const commission = percentOf(charged, await getSetting('referral.percent'));
  if (commission > 0) {
    const revenueAcc = await ledger.systemAccountId('platform:revenue');
    const refMain = await ledger.userAccountId(referrer.id, USER_MAIN);
    await postOnce({
      kind: 'ref_commission',
      legs: transferLegs(revenueAcc, refMain, commission),
      idempotencyKey: `adv-refcom:${o.id}`,
      description: `پورسانت سفارش #${o.id}`,
      meta: { order_id: o.id, admin_tg_id: actorTgId },
    });
  }
  return { commission, referrerId: referrer.id, referrerTgId: referrer.tg_id };
}

async function finish(id, { status, from, actor = null, reason = '', chargeAll = false, spent = null, extra = '' }) {
  const before = await getOrder(id);
  if (!before) return null;
  const sets = chargeAll ? `${extra}, delivered = MAX(delivered, quantity)` : extra;
  if (!(await moveStatus(id, from, status, sets))) return null;
  if (reason) await run('UPDATE campaigns SET admin_note = :r WHERE id = :id', { r: reason.slice(0, 300), id: Number(id) });
  const target = chargeAll ? Number(before.budget) : spent !== null ? spent : chargeTotal(before, before.delivered);
  await chargeTo(id, target, actor);
  const refunded = await refundRest(id, actor);
  const order = await getOrder(id);
  const ref = status === 'done' ? await payCommission(order, actor) : { commission: 0, referrerId: null, referrerTgId: null };
  return { ...order, order, refunded, spent: Number(order.charged), ...ref };
}

export const refundOrder = (id, { status, from, actor, reason = '' }) => finish(id, { status, from, actor, reason });
export const completeOrder = (id, actor = null) => finish(id, { status: 'done', from: ['active', 'paused'], actor, chargeAll: true });
export const closeOrder = (id, actor = null) => finish(id, { status: 'done', from: ['active', 'paused'], actor });

export async function finishTgAds(id, spent, report, actor) {
  const o = await getOrder(id);
  if (!o || o.ad_type !== 'tg_ads') return null;
  const meta = { ...metaOf(o), report: String(report).slice(0, 3000), spent };
  await run(`UPDATE campaigns SET meta = :m WHERE id = :id AND status = 'active'`, { m: JSON.stringify(meta), id: o.id });
  return finish(id, { status: 'done', from: ['active'], actor, spent, extra: ', delivered = 1' });
}

export const canCancel = (o) => o.status === 'pending' || (JOIN_TYPES.includes(o.ad_type) && ['active', 'paused'].includes(o.status));
export const canPause = (o) => [...JOIN_TYPES, 'view'].includes(o.ad_type) && ['active', 'paused'].includes(o.status);

export function ordersOf(tgId, { limit, offset }) {
  return all(
    `SELECT * FROM campaigns WHERE user_tg_id = :t AND status <> 'draft' ORDER BY id DESC LIMIT :l OFFSET :o`,
    { t: tgId, l: limit + 1, o: offset },
  );
}

export async function ordersByStatus(status, { limit, offset }) {
  const statuses = status === 'active' ? ['active', 'paused'] : [status];
  const ph = statuses.map((_, i) => `:s${i}`).join(', ');
  const params = { l: limit + 1, o: offset };
  statuses.forEach((s, i) => (params[`s${i}`] = s));
  return all(`SELECT * FROM campaigns WHERE status IN (${ph}) ORDER BY id ASC LIMIT :l OFFSET :o`, params);
}

export async function openOrderCounts() {
  const [po, ao] = await Promise.all([
    get(`SELECT count(*) AS n FROM campaigns WHERE status = 'pending'`),
    get(`SELECT count(*) AS n FROM campaigns WHERE status IN ('active', 'paused')`),
  ]);
  return { pending: Number(po?.n || 0), active: Number(ao?.n || 0) };
}

export function typeLines(o) {
  const m = metaOf(o);
  const ad = AD_TYPES[o.ad_type] || { label: o.ad_type, emoji: '' };
  const qty = Number(o.quantity);
  const delivered = Number(o.delivered);
  const lines = [];
  const started = ['active', 'paused', 'done'].includes(o.status) || delivered > 0;
  if (JOIN_TYPES.includes(o.ad_type)) {
    lines.push(`🎯 کانال: ${esc(o.target)}`);
    lines.push(`👥 تعداد: <b>${fa(qty)}</b> عضو${Number(o.unit_price) ? ` • هر عضو ${formatUsdt(Number(o.unit_price))}` : ''}`);
  } else if (o.ad_type === 'view') {
    lines.push(`📝 پست: ${esc(o.target)}`);
    lines.push(`👁 تعداد: <b>${fa(qty)}</b> بازدید • گرید ${esc(o.grade || '—')}${Number(o.unit_price) ? ` • هر ۱۰۰۰ بازدید ${formatUsdt(Number(o.unit_price))}` : ''}`);
    if (m.post && m.post.mode) lines.push(`📤 انتشار: ${MODE_LABEL[m.post.mode] || esc(m.post.mode)}`);
  } else if (o.ad_type === 'daily') {
    lines.push(`📝 پست: ${esc(o.target)}`);
    lines.push(`🗓 ${SLOTS[m.slot] || ''} • گرید ${esc(o.grade || '—')}`);
    if (Number(o.starts_at)) lines.push(`⏰ ${faDateTime(Number(o.starts_at))} تا ${faDateTime(Number(o.ends_at))}`);
    lines.push(`📢 تعداد کانال: <b>${fa(qty)}</b>${Number(o.unit_price) ? ` • هر کانال ${formatUsdt(Number(o.unit_price))}` : ''}`);
    if (m.post && m.post.mode) lines.push(`📤 انتشار: ${MODE_LABEL[m.post.mode] || esc(m.post.mode)}`);
  } else if (o.ad_type === 'proxy') {
    lines.push(`📢 کانال: ${esc(o.target)}`);
    lines.push(`🛡 ${fa(m.thousands || 0)} هزار کانکشن • ${fa(m.hours || 0)} ساعت`);
    if (Number(o.starts_at)) lines.push(`⏰ شروع: ${faDateTime(Number(o.starts_at))}`);
  } else if (o.ad_type === 'tg_ads') {
    lines.push(`🔗 لینک: ${esc(m.link || o.target)}`);
    if (m.text) lines.push(`📝 متن: <i>${esc(m.text)}</i>`);
    if (m.audience) lines.push(`🎯 مخاطب: ${esc(m.audience)}`);
  } else {
    lines.push(`🎯 مقصد: ${esc(o.target)}`, `🔢 تعداد: <b>${fa(qty)}</b>`);
  }
  if (started && ['member', 'uploader', 'view', 'daily'].includes(o.ad_type)) {
    lines.push(`📈 پیشرفت: ${bar(delivered, qty)} (${fa(delivered)} از ${fa(qty)})`);
  }
  return lines;
}

export function orderCard(o, { forAdmin = false, owner = null } = {}) {
  const ad = AD_TYPES[o.ad_type] || { label: o.ad_type, emoji: '' };
  const lines = [`🧾 <b>سفارش #${fa(o.id)}</b>  ${ad.emoji || ''} ${ad.label}`, '┈┈┈┈┈┈┈┈┈┈┈┈', ...typeLines(o)];
  if (Number(o.budget) > 0) lines.push(`💰 بودجه: <b>${formatUsdt(Number(o.budget))}</b>`);
  if (Number(o.charged) > 0) lines.push(`💸 هزینه‌شده: ${formatUsdt(Number(o.charged))}`);
  if (Number(o.guarantee) && Number(o.guarantee_days) > 0) lines.push(`🛡 ضمانت ریزش: ${fa(o.guarantee_days)} روز`);
  if (Number(o.refills) > 0) {
    const doneRefill = Number(o.refills) - Number(o.refill_due || 0);
    lines.push(`♻️ جبران ریزش: ${fa(doneRefill)} از ${fa(o.refills)}`);
  }
  lines.push(`📍 وضعیت: <b>${ORDER_STATUS[o.status] || esc(o.status)}</b>`);
  if (o.request_id) lines.push(`🔗 مرتبط با درخواست #${fa(o.request_id)}`);
  if (o.note) lines.push(`📝 توضیحات: ${esc(o.note)}`);
  if (o.admin_note) lines.push(`💬 پیام مدیریت: ${esc(o.admin_note)}`);
  lines.push(`🕒 ثبت: ${faDateTime(Number(o.created_at))}`);
  if (forAdmin && owner) lines.push(`👤 سفارش‌دهنده: ${esc(owner)}  (<code>${o.user_tg_id}</code>)`);
  return lines.join('\n');
}
