// Admin & legacy support for old paid advertiser orders (`campaigns`) and `adv_deposits`.
// Reached from admin home only when pending/active records still exist, or via legacy callbacks.

import { LIMITS, PAGE_SIZE } from '../../config.js';
import { AD_TYPES, JOIN_TYPES } from '../../core/adtypes.js';
import { parseIntStrict } from '../../core/digits.js';
import { esc, fa, fullName } from '../../core/format.js';
import { MoneyError, formatUsdt, parseUsdt } from '../../core/money.js';
import { advDepositCard, approveAdvDeposit, countPendingAdvDeposits, getAdvDeposit, listPendingAdvDeposits, rejectAdvDeposit } from '../../services/adv_deposits.js';
import { audit } from '../../services/audit.js';
import { notifyOrderDone } from '../../services/campaign_events.js';
import { get } from '../../services/db.js';
import { syncOrder } from '../../services/internal_bridge.js';
import {
  approveOrder,
  closeOrder,
  completeOrder,
  finishTgAds,
  getOrder,
  metaOf,
  openOrderCounts,
  orderCard,
  ordersByStatus,
  ordersOf,
  pauseOrder,
  refundOrder,
  resumeOrder,
  setDelivered,
} from '../../services/orders.js';
import { getById } from '../../services/users.js';
import { B, DANGER, SUCCESS, T, cancelKb, ikb, mainKb, msg, pagerRow, title } from '../ui.js';
import { backHome } from './panel.js';

// ---------------------------------------------------------------- orders list & card

async function orderList(c, [status = 'pending', page = '0']) {
  const st = status === 'active' ? 'active' : 'pending';
  const where = st === 'active' ? `status IN ('active', 'paused')` : `status = 'pending'`;
  const cnt = await get(`SELECT count(*) AS n FROM campaigns WHERE ${where}`);
  const total = Number(cnt?.n || 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const rows = await ordersByStatus(st, { limit: PAGE_SIZE, offset: p * PAGE_SIZE });
  const list = rows.slice(0, PAGE_SIZE);

  const head = st === 'pending' ? 'سفارش‌های قدیمی در انتظار تایید' : 'سفارش‌های قدیمی در حال اجرا';
  const lines = list.map(
    (o) =>
      `#${fa(o.id)}  ${esc((AD_TYPES[o.ad_type] || { label: o.ad_type }).label)}  •  ${fa(o.quantity)}  •  ${formatUsdt(Number(o.budget))}\n` +
      `      🎯 ${esc(o.target)}   👤 <code>${o.user_tg_id}</code>`,
  );
  await c.toast();
  await c.show(msg(title(st === 'pending' ? '🧾' : '🟢', head), lines.length ? lines.join('\n\n') : 'موردی نیست. ✨'), {
    reply_markup: ikb([
      ...list.map((o) => [[`🔎 سفارش #${fa(o.id)}`, `Ao:${o.id}`]]),
      pagerRow(`Aol:${st}`, p, pages),
      [backHome],
    ]),
  });
}

async function orderAdminView(c, id, { prefix = '', send = false } = {}) {
  const o = await getOrder(id);
  if (!o) return send ? c.reply('سفارش پیدا نشد.') : c.toast('سفارش پیدا نشد.', true);
  const owner = await getById(Number(o.advertiser_user_id));
  const counted = [...JOIN_TYPES, 'view', 'daily'].includes(o.ad_type);
  const rows = [];

  if (o.status === 'pending') {
    rows.push([['✅ تایید و شروع', `Aoa:${id}`, SUCCESS], ['⛔️ رد و بازگشت وجه', `Aor:${id}`, DANGER]]);
  } else if (o.status === 'active' && o.ad_type === 'tg_ads') {
    rows.push([['📣 ثبت هزینه واقعی و گزارش', `Atga:${id}`, SUCCESS]]);
    rows.push([['⛔️ لغو و بازگشت وجه', `Aoc:${id}`, DANGER]]);
  } else if (o.status === 'active') {
    rows.push([counted ? ['📈 ثبت پیشرفت', `Aop:${id}`] : null, ['✅ تکمیل سفارش', `Aod:${id}`, SUCCESS]].filter(Boolean));
    if (counted) rows.push([['🏁 پایان با تحویل فعلی و برگشت باقی‌مانده', `Aocl:${id}`]]);
    rows.push([['⏸ توقف', `Aops:${id}`], ['⛔️ لغو و بازگشت وجه', `Aoc:${id}`, DANGER]]);
  } else if (o.status === 'paused') {
    rows.push([['▶️ ادامه', `Aors:${id}`, SUCCESS], ['✅ تکمیل سفارش', `Aod:${id}`]]);
    if (counted) rows.push([['🏁 پایان با تحویل فعلی و برگشت باقی‌مانده', `Aocl:${id}`]]);
    rows.push([['⛔️ لغو و بازگشت وجه', `Aoc:${id}`, DANGER]]);
  }

  if (metaOf(o).post) rows.push([['📝 مشاهده پست تبلیغ', `Aopst:${id}`]]);
  rows.push([['⚙️ تنظیمات کمپین', `As:campaign:${id}`], ['👤 سفارش‌دهنده', `Au:${o.user_tg_id}`]]);
  rows.push([['🔄 بروزرسانی', `Ao:${id}`], ['🔙 لیست', ['active', 'paused'].includes(o.status) ? 'Aol:active:0' : 'Aol:pending:0']]);

  const text = (prefix ? `${prefix}\n\n` : '') + orderCard(o, { forAdmin: true, owner: owner ? fullName(owner) : String(o.user_tg_id) });
  await c.toast();
  if (send) return c.reply(text, { reply_markup: ikb(rows) });
  return c.show(text, { reply_markup: ikb(rows) });
}

// ---------------------------------------------------------------- order actions

async function onApprove(c, [id]) {
  const oid = Number(id);
  if (!(await approveOrder(oid))) return c.toast('این سفارش دیگر در انتظار نیست.', true);
  const o = await getOrder(oid);
  await audit(c.from.id, 'order_approve', `order:${oid}`, 'pending', 'active');
  await syncOrder(oid, c.io);
  await c.toast('✅ تایید شد');
  await c.io.trySend(
    Number(o.user_tg_id),
    `🟢 <b>سفارش #${fa(oid)} تایید شد و در حال اجراست!</b>\n\nپیشرفت را از دکمه زیر دنبال کنید.`,
    { reply_markup: ikb([[['📋 مشاهده سفارش', `o:v:${oid}`]]]) },
  );
  return orderAdminView(c, oid);
}

async function onComplete(c, id, { partial = false, res = null, send = false } = {}) {
  res = res || (partial ? await closeOrder(id, c.from.id) : await completeOrder(id, c.from.id));
  if (!res) return send ? c.reply('⚠️ فقط سفارش در حال اجرا قابل تکمیل است.') : c.toast('فقط سفارش در حال اجرا قابل تکمیل است.', true);
  await audit(c.from.id, partial ? 'order_close' : 'order_complete', `order:${id}`, 'active', 'done');
  await syncOrder(id, c.io);
  await c.toast('✅ تکمیل شد');
  await notifyOrderDone(res, c.io);
  return orderAdminView(c, id, { send });
}

async function askReject(c, id, from) {
  const o = await getOrder(id);
  if (!o || !from.includes(o.status)) return c.toast('وضعیت سفارش تغییر کرده است.', true);
  await c.toast();
  await c.setState('admin.order.reject', { id, from });
  await c.reply(`⛔️ <b>رد/لغو سفارش #${fa(id)}</b>\n\nدلیل را بنویسید (برای کاربر ارسال می‌شود) یا بدون دلیل ادامه دهید:`, {
    reply_markup: cancelKb('دلیل رد/لغو'),
  });
  await c.reply('👇 یا بدون ذکر دلیل تایید کنید:', {
    reply_markup: ikb([[['⏭ بدون دلیل', `Aorj:${id}`]]]),
  });
}

async function doReject(c, id, from, reason, { send = true } = {}) {
  await c.clearState();
  const status = from.includes('active') ? 'canceled' : 'rejected';
  const o = await refundOrder(id, { status, from, actor: c.from.id, reason });
  if (!o) return c.reply('⚠️ وضعیت سفارش تغییر کرده؛ کاری انجام نشد.', { reply_markup: mainKb(true) });
  await audit(c.from.id, 'order_refund', `order:${id}`, from, status, reason);
  await syncOrder(id, c.io);
  await c.io.trySend(
    Number(o.user_tg_id),
    `⛔️ <b>سفارش #${fa(id)} ${status === 'rejected' ? 'رد شد' : 'لغو شد'}</b>\n\n` +
      (reason ? `💬 دلیل: ${esc(reason)}\n\n` : '') +
      `↩️ مبلغ ${formatUsdt(o.refunded)} به کیف پول شما برگشت.`,
  );
  if (send) await c.reply('✅ انجام شد و وجه برگشت.', { reply_markup: mainKb(true) });
  return orderAdminView(c, id, { prefix: '✅ انجام شد و وجه برگشت.', send: true });
}

async function onPause(c, [id]) {
  const oid = Number(id);
  if (!(await pauseOrder(oid))) return c.toast('فقط سفارش فعال قابل توقف است.', true);
  await audit(c.from.id, 'order_pause', `order:${oid}`, 'active', 'paused');
  await syncOrder(oid, c.io);
  await c.toast('⏸ متوقف شد');
  return orderAdminView(c, oid);
}

async function onResume(c, [id]) {
  const oid = Number(id);
  if (!(await resumeOrder(oid))) return c.toast('فقط سفارش متوقف قابل ادامه است.', true);
  await audit(c.from.id, 'order_resume', `order:${oid}`, 'paused', 'active');
  await syncOrder(oid, c.io);
  await c.toast('▶️ ادامه پیدا کرد');
  return orderAdminView(c, oid);
}

async function onProgressPrompt(c, [id]) {
  const oid = Number(id);
  const o = await getOrder(oid);
  if (!o || !['active', 'paused'].includes(o.status)) return c.toast('فقط سفارش فعال.', true);
  await c.toast();
  await c.setState('admin.order.prog', { id: oid });
  return c.reply(`📈 تعداد انجام‌شده سفارش #${fa(oid)} را بفرستید (از ${fa(o.quantity)}).\nالان: ${fa(o.delivered)}`, {
    reply_markup: cancelKb('تعداد انجام‌شده'),
  });
}

async function onProgressText(c) {
  let n;
  try {
    n = parseIntStrict(c.message.text || '');
  } catch {
    return c.reply('⚠️ تعداد تحویل‌شده را به عدد بفرستید.');
  }
  if (n < 0) return c.reply('⚠️ عدد منفی مجاز نیست.');
  const oid = Number(c.data.id);
  const o = await getOrder(oid);
  const res = await setDelivered(oid, n, c.from.id);
  if (!res.ok && res.error === 'decrease') return c.reply(`⚠️ کمتر از مقدار قبلی (${fa(o.delivered)}) نمی‌شود. دوباره بفرستید:`);
  await c.clearState();
  if (!res.ok) return c.reply('⚠️ این سفارش دیگر فعال نیست.', { reply_markup: mainKb(true) });
  await c.io.trySend(
    Number(o.user_tg_id),
    `📈 <b>پیشرفت سفارش #${fa(oid)}</b>\n\n${fa(n)} از ${fa(o.quantity)} انجام شد.`,
    { reply_markup: ikb([[['📋 مشاهده سفارش', `o:v:${oid}`]]]) },
  );
  await c.reply('✅ پیشرفت ثبت شد.', { reply_markup: mainKb(true) });
  const hintText = n >= Number(o.quantity) ? '✅ تعداد کامل شد؛ می‌توانید سفارش را تکمیل کنید.' : '✅ ثبت شد.';
  return orderAdminView(c, oid, { prefix: hintText, send: true });
}

async function onTgAdsPrompt(c, [id]) {
  const oid = Number(id);
  const o = await getOrder(oid);
  if (!o || o.ad_type !== 'tg_ads' || o.status !== 'active') return c.toast('فقط سفارش تلگرام ادز در حال اجرا.', true);
  await c.toast();
  await c.setState('admin.order.tga_amt', { id: oid });
  return c.reply(`📣 هزینه واقعی سفارش #${fa(oid)} را به تتر بفرستید (حداکثر ${formatUsdt(Number(o.budget))}).\nباقی بودجه به تبلیغ‌دهنده برمی‌گردد.`, {
    reply_markup: cancelKb('مبلغ به USDT'),
  });
}

async function onTgAdsAmt(c) {
  let spent;
  try {
    spent = parseUsdt(c.message.text || '');
  } catch (e) {
    if (e instanceof MoneyError) return c.reply(`⚠️ ${esc(e.message)}. مبلغ را دوباره بفرستید:`);
    throw e;
  }
  const o = await getOrder(c.data.id);
  if (!o || spent > Number(o.budget)) return c.reply(`⚠️ هزینه نمی‌تواند بیشتر از بودجه (${formatUsdt(Number(o?.budget || 0))}) باشد.`);
  await c.setState('admin.order.tga_rep', { ...c.data, spent });
  return c.reply('📄 گزارش کمپین را بنویسید (برای تبلیغ‌دهنده نمایش داده می‌شود):', { reply_markup: cancelKb('گزارش کمپین') });
}

async function onTgAdsRep(c) {
  const text = String(c.message.text || '').trim();
  if (text.length < 3) return c.reply('گزارش را کامل‌تر بنویسید.');
  const { id, spent } = c.data;
  await c.clearState();
  const res = await finishTgAds(id, spent, text, c.from.id);
  if (!res) return c.reply('⚠️ این سفارش دیگر در حال اجرا نیست.', { reply_markup: mainKb(true) });
  await c.reply('✅ گزارش ثبت و سفارش تکمیل شد.', { reply_markup: mainKb(true) });
  return onComplete(c, id, { res, send: true });
}

async function onShowPost(c, [id]) {
  const o = await getOrder(Number(id));
  const p = o && metaOf(o).post;
  if (!p) return c.toast('پستی ثبت نشده.', true);
  await c.toast();
  try {
    await c.io.call('copyMessage', { chat_id: c.chatId, from_chat_id: p.chat_id || p.store_chat_id, message_id: p.message_id || p.store_msg_id });
  } catch {
    return c.reply('⚠️ پست در دسترس نیست (احتمالاً تبلیغ‌دهنده آن را حذف کرده).');
  }
}

async function searchPrompt(c) {
  await c.toast();
  await c.setState('admin.order.lookup', {});
  return c.reply('🎯 شماره سفارش قدیمی را به عدد بفرستید:', { reply_markup: cancelKb('مثلاً 12') });
}

async function searchOrder(c) {
  let id;
  try {
    id = parseIntStrict(c.message.text || '');
  } catch {
    return c.reply('⚠️ شماره سفارش را به عدد بفرستید.');
  }
  if (!(await getOrder(id))) return c.reply('🔍 سفارش پیدا نشد. شماره را بررسی کنید:');
  await c.clearState();
  await c.reply(`🔎 سفارش #${fa(id)}:`, { reply_markup: mainKb(true) });
  return orderAdminView(c, id, { send: true });
}

// ---------------------------------------------------------------- adv deposits (legacy)

async function depositList(c, [page = '0']) {
  const total = await countPendingAdvDeposits();
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const rows = await listPendingAdvDeposits({ limit: PAGE_SIZE, offset: p * PAGE_SIZE });
  const list = rows.slice(0, PAGE_SIZE);
  const lines = list.map((d) => `#${fa(d.id)}  •  ${formatUsdt(Number(d.amount))}  •  ${String(d.network).toUpperCase()}  •  👤 <code>${d.tg_id}</code>`);
  await c.toast();
  await c.show(msg(title('💵', 'واریزهای قدیمی در انتظار بررسی'), lines.length ? lines.join('\n') : 'موردی نیست. ✨'), {
    reply_markup: ikb([
      ...list.map((d) => [[`🔎 واریز #${fa(d.id)}`, `Adv:${d.id}`]]),
      pagerRow('Adp', p, pages),
      [backHome],
    ]),
  });
}

async function depositView(c, id, { prefix = '', send = false } = {}) {
  const d = await getAdvDeposit(id);
  if (!d) return send ? c.reply('واریز پیدا نشد.') : c.toast('واریز پیدا نشد.', true);
  const rows =
    d.status === 'pending'
      ? [
          [['✅ تایید و شارژ', `Adva:${id}`, SUCCESS]],
          [['✏️ تایید با مبلغ دیگر', `Advm:${id}`], ['⛔️ رد', `Advr:${id}`, DANGER]],
        ]
      : [];
  rows.push([['👤 پرونده کاربر', `Au:${d.tg_id}`], ['🔙 لیست', 'Adp:0']]);
  const text = (prefix ? `${prefix}\n\n` : '') + (await advDepositCard(d));
  await c.toast();
  if (send) return c.reply(text, { reply_markup: ikb(rows) });
  return c.show(text, { reply_markup: ikb(rows) });
}

async function depositDecide(c, id, approve, { actualAmount = null, reason = '', send = false } = {}) {
  const res = approve
    ? await approveAdvDeposit(c.io, id, c.from.id, actualAmount)
    : await rejectAdvDeposit(c.io, id, c.from.id, reason);
  if (res === 'missing') return send ? c.reply('واریز پیدا نشد.') : c.toast('واریز پیدا نشد.', true);
  if (res === 'not_pending') {
    if (!send) await c.toast('این واریز قبلاً بررسی شده.', true);
    return depositView(c, id, { send });
  }
  await c.toast(approve ? '✅ شارژ شد' : '⛔️ رد شد');
  return depositView(c, id, {
    prefix: approve ? '✅ تایید شد و کیف پول کاربر شارژ شد.' : '⛔️ رد شد و به کاربر اطلاع داده شد.',
    send,
  });
}

// ---------------------------------------------------------------- user read-only legacy order callbacks

async function userOrderCallback(c, [action, arg]) {
  if (action === 'v') {
    const o = await getOrder(Number(arg));
    if (!o || Number(o.user_tg_id) !== c.from.id) return c.toast(T.EXPIRED, true);
    await c.toast();
    return c.show(orderCard(o), { reply_markup: ikb([[['📋 درخواست‌های من', 'r:list']]]) });
  }
  if (action === 'list') {
    const rows = await ordersOf(c.from.id, { limit: PAGE_SIZE, offset: 0 });
    await c.toast();
    if (!rows.length) return c.reply('برای ثبت تبلیغ تازه، «🚀 ثبت درخواست تبلیغ» را بزنید.', { reply_markup: ikb([[['📋 درخواست‌های من', 'r:list']]]) });
    return c.reply(
      rows.slice(0, PAGE_SIZE).map((o) => `#${fa(o.id)} · ${esc((AD_TYPES[o.ad_type] || { label: o.ad_type }).label)} · ${esc(o.target)}`).join('\n'),
      { reply_markup: ikb([...rows.slice(0, PAGE_SIZE).map((o) => [[`🔎 سفارش #${fa(o.id)}`, `o:v:${o.id}`]]), [['📋 درخواست‌های من', 'r:list']]]) },
    );
  }
  return c.toast('این بخش به «🚀 ثبت درخواست تبلیغ» منتقل شده است.', true);
}

// ---------------------------------------------------------------- command /orders

async function ordersCmd(c) {
  const counts = await openOrderCounts();
  return c.reply(
    msg(
      title('🧾', 'سفارش‌های قدیمی'),
      `⏳ در انتظار تایید: <b>${fa(counts.pending)}</b>\n🟢 در حال اجرا: <b>${fa(counts.active)}</b>`,
    ),
    {
      reply_markup: ikb([
        [['⏳ در انتظار تایید', 'Aol:pending:0'], ['🟢 در حال اجرا', 'Aol:active:0']],
        [['🔎 جستجو با شماره سفارش', 'Aos']],
        [backHome],
      ]),
    },
  );
}

export function register(r) {
  r.command('orders', ordersCmd, { admin: true });
  r.callback('Aol', orderList);
  r.callback('Ao', (c, [id]) => orderAdminView(c, Number(id)));
  r.callback('Aoa', onApprove);
  r.callback('Aor', (c, [id]) => askReject(c, Number(id), ['pending']));
  r.callback('Aoc', (c, [id]) => askReject(c, Number(id), ['active', 'paused']));
  r.callback('Aorj', async (c, [id]) => {
    const data = await c.claimState('admin.order.reject');
    if (!data || Number(data.id) !== Number(id)) return c.toast(T.EXPIRED, true);
    await c.toast();
    return doReject(c, Number(id), data.from, '', { send: false });
  });
  r.callback('Aops', onPause);
  r.callback('Aors', onResume);
  r.callback('Aod', (c, [id]) => onComplete(c, Number(id)));
  r.callback('Aocl', (c, [id]) => onComplete(c, Number(id), { partial: true }));
  r.callback('Aop', onProgressPrompt);
  r.callback('Atga', onTgAdsPrompt);
  r.callback('Aopst', onShowPost);
  r.callback('Aos', searchPrompt);

  r.state('admin.order.reject', async (c) => {
    const reason = String(c.message.text || '').trim().slice(0, LIMITS.reasonMaxLength);
    if (!reason) return c.reply('دلیل را به صورت متن بنویسید.');
    const data = await c.claimState('admin.order.reject');
    if (!data) return c.reply(T.EXPIRED, { reply_markup: mainKb(true) });
    return doReject(c, Number(data.id), data.from, reason, { send: true });
  }, { admin: true });
  r.state('admin.order.prog', onProgressText, { admin: true });
  r.state('admin.order.tga_amt', onTgAdsAmt, { admin: true });
  r.state('admin.order.tga_rep', onTgAdsRep, { admin: true });
  r.state('admin.order.lookup', searchOrder, { admin: true });

  // Legacy advertiser deposits
  r.callback('Adp', depositList);
  r.callback('Adv', (c, [id]) => depositView(c, Number(id)));
  r.callback('Adva', (c, [id]) => depositDecide(c, Number(id), true));
  r.callback('Advm', async (c, [id]) => {
    const did = Number(id);
    const d = await getAdvDeposit(did);
    if (!d) return c.toast('واریز پیدا نشد.', true);
    if (d.status !== 'pending') return c.toast('این واریز قبلاً بررسی شده.', true);
    await c.toast();
    await c.setState('admin.adv_dep.amt', { id: did });
    return c.reply(`✏️ مبلغ واقعی رسیده برای واریز #${fa(did)} را به USDT بفرستید:`, { reply_markup: cancelKb('مبلغ به USDT') });
  });
  r.callback('Advr', async (c, [id]) => {
    const did = Number(id);
    const d = await getAdvDeposit(did);
    if (!d) return c.toast('واریز پیدا نشد.', true);
    if (d.status !== 'pending') return c.toast('این واریز قبلاً بررسی شده.', true);
    await c.toast();
    await c.setState('admin.adv_dep.reason', { id: did });
    await c.reply(`⛔️ <b>رد واریز #${fa(did)}</b>\n\nدلیل رد را بنویسید:`, { reply_markup: cancelKb('دلیل رد') });
    return c.reply('👇 یا بدون دلیل رد کنید:', { reply_markup: ikb([[['⏭ بدون دلیل', `Advx:${did}`]]]) });
  });
  r.callback('Advx', async (c, [id]) => {
    const data = await c.claimState('admin.adv_dep.reason');
    if (!data || Number(data.id) !== Number(id)) return c.toast(T.EXPIRED, true);
    await c.toast();
    return depositDecide(c, Number(id), false, { reason: '' });
  });

  r.state('admin.adv_dep.amt', async (c) => {
    let amount;
    try {
      amount = parseUsdt(c.message.text || '', { allowZero: false });
    } catch (e) {
      if (e instanceof MoneyError) return c.reply(`⚠️ ${esc(e.message)}. دوباره بفرستید:`);
      throw e;
    }
    const data = await c.claimState('admin.adv_dep.amt');
    if (!data) return c.reply(T.EXPIRED, { reply_markup: mainKb(true) });
    await c.reply('✅ ثبت شد.', { reply_markup: mainKb(true) });
    return depositDecide(c, Number(data.id), true, { actualAmount: amount, send: true });
  }, { admin: true });

  r.state('admin.adv_dep.reason', async (c) => {
    const reason = String(c.message.text || '').trim().slice(0, LIMITS.reasonMaxLength);
    if (!reason) return c.reply('دلیل را به صورت متن بنویسید.');
    const data = await c.claimState('admin.adv_dep.reason');
    if (!data) return c.reply(T.EXPIRED, { reply_markup: mainKb(true) });
    await c.reply('⛔️ ثبت شد.', { reply_markup: mainKb(true) });
    return depositDecide(c, Number(data.id), false, { reason, send: true });
  }, { admin: true });

  // Read-only legacy advertiser order callbacks (`o:...`)
  r.callback('o', userOrderCallback);
}
