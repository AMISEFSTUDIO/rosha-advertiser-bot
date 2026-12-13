// Legacy advertiser deposits (`adv_deposits`), kept reachable for admins if pending rows exist.

import { NETWORKS } from '../core/adtypes.js';
import { esc, fa, faDateTime, fullName } from '../core/format.js';
import { USER_MAIN, transferLegs } from '../core/ledger_rules.js';
import { formatUsdt } from '../core/money.js';
import { audit } from './audit.js';
import { all, get, run } from './db.js';
import * as ledger from './ledger.js';
import { getByTgId } from './users.js';

export const ADV_DEP_STATUS = {
  pending: '⏳ در انتظار تایید',
  approved: '✅ تایید شده',
  rejected: '⛔️ رد شده',
};

export function getAdvDeposit(id) {
  return get('SELECT * FROM adv_deposits WHERE id = :id', { id: Number(id) });
}

export async function countPendingAdvDeposits() {
  const row = await get(`SELECT count(*) AS n FROM adv_deposits WHERE status = 'pending'`);
  return Number(row?.n || 0);
}

export function listPendingAdvDeposits({ limit = 6, offset = 0 } = {}) {
  return all(
    `SELECT * FROM adv_deposits WHERE status = 'pending' ORDER BY id ASC LIMIT :l OFFSET :o`,
    { l: limit + 1, o: offset },
  );
}

export async function approveAdvDeposit(io, id, adminTgId, actualAmount = null) {
  const dep = await getAdvDeposit(id);
  if (!dep) return 'missing';
  const amount = actualAmount !== null && actualAmount > 0 ? actualAmount : Number(dep.amount);
  const res = await run(
    `UPDATE adv_deposits SET status = 'approved', amount = :amt, reviewed_by = :a, updated_at = unixepoch()
     WHERE id = :id AND status = 'pending'`,
    { id: dep.id, amt: amount, a: adminTgId },
  );
  if (res.rowsAffected !== 1) return 'not_pending';
  try {
    const ext = await ledger.systemAccountId(`external:${dep.network}`);
    const main = await ledger.userAccountId(Number(dep.user_id), USER_MAIN);
    await ledger.post({
      kind: 'deposit',
      legs: transferLegs(ext, main, amount),
      idempotencyKey: `adv-dep:${dep.id}`,
      description: `واریز تبلیغ‌دهنده #${dep.id}`,
      meta: { adv_deposit_id: dep.id, admin_tg_id: adminTgId, txid: dep.txid },
    });
  } catch (e) {
    if (!(e instanceof ledger.DuplicateTransaction)) {
      await run(`UPDATE adv_deposits SET status = 'pending', amount = :orig WHERE id = :id`, { id: dep.id, orig: Number(dep.amount) });
      throw e;
    }
  }
  await audit(adminTgId, 'deposit_approve', `adv_deposit:${dep.id}`, 'pending', { status: 'approved', amount });
  await io.trySend(
    Number(dep.tg_id),
    `🎉 <b>کیف پول شما شارژ شد</b>\n\n💵 <b>${formatUsdt(amount)}</b> (واریز #${fa(dep.id)}) به موجودی‌تان اضافه شد.`,
  );
  return 'ok';
}

export async function rejectAdvDeposit(io, id, adminTgId, reason = '') {
  const dep = await getAdvDeposit(id);
  if (!dep) return 'missing';
  const cleanReason = String(reason || '').trim().slice(0, 300);
  const res = await run(
    `UPDATE adv_deposits SET status = 'rejected', note = :note, reviewed_by = :a, updated_at = unixepoch()
     WHERE id = :id AND status = 'pending'`,
    { id: dep.id, a: adminTgId, note: cleanReason },
  );
  if (res.rowsAffected !== 1) return 'not_pending';
  await audit(adminTgId, 'deposit_reject', `adv_deposit:${dep.id}`, 'pending', 'rejected', cleanReason);
  await io.trySend(
    Number(dep.tg_id),
    `⛔️ <b>درخواست واریز #${fa(dep.id)} تایید نشد</b>\n\n` +
      (cleanReason ? `📝 دلیل: ${esc(cleanReason)}\n\n` : 'تراکنش در شبکه پیدا نشد یا با اطلاعات ثبت‌شده مطابقت نداشت.\n') +
      'در صورت نیاز با پشتیبانی تماس بگیرید.',
  );
  return 'ok';
}

export async function advDepositCard(dep) {
  const u = await getByTgId(Number(dep.tg_id));
  const net = NETWORKS[dep.network]?.label || dep.network;
  const explorer = dep.network === 'tron'
    ? `https://tronscan.org/#/transaction/${esc(dep.txid)}`
    : dep.network === 'bep20'
      ? `https://bscscan.com/tx/${esc(dep.txid)}`
      : null;
  return (
    `💵 <b>واریز #${fa(dep.id)}</b>  •  ${ADV_DEP_STATUS[dep.status] || esc(dep.status)}\n\n` +
    `👤 ${esc(u ? fullName(u) : String(dep.tg_id))}  (<code>${dep.tg_id}</code>)\n` +
    `💰 ${formatUsdt(Number(dep.amount))}\n` +
    `🔗 ${esc(net)}\n` +
    `🧾 <code>${esc(dep.txid)}</code>` +
    (explorer ? `\n🔍 <a href="${explorer}">بررسی در اکسپلورر</a>` : '') +
    (dep.note ? `\n📝 دلیل: ${esc(dep.note)}` : '') +
    `\n🕒 ${faDateTime(Number(dep.created_at))}`
  );
}
