// Admin: advertiser requests inbox (new / talking / archive), status transitions,
// per-user request history, and direct conversion into a publisher network campaign.

import { PAGE_SIZE } from '../../config.js';
import { REQUEST_STATUS } from '../../core/adtypes.js';
import { esc, fa, faDate, fullName, num } from '../../core/format.js';
import { audit } from '../../services/audit.js';
import { get } from '../../services/db.js';
import { getCampaign } from '../../services/network.js';
import {
  countByStatus,
  getRequest,
  referrerLabelByUserId,
  requestCard,
  requestsByStatus,
  requestsByUser,
  setRequestStatus,
  typeLabel,
} from '../../services/requests.js';
import { getById, getByTgId } from '../../services/users.js';
import { DANGER, PRIMARY, SUCCESS, ikb, msg, pagerRow, row, title } from '../ui.js';
import { startCampaignFromRequest } from './network.js';
import { backHome } from './panel.js';

const BUCKETS = {
  n: { title: '📥 درخواست‌های جدید', statuses: ['new'] },
  t: { title: '🤝 در حال هماهنگی', statuses: ['talking'] },
  x: { title: '🗄 بایگانی درخواست‌ها', statuses: ['done', 'closed'] },
};

const USER_STATUS_TEXT = {
  talking: 'کارشناس روشا در حال هماهنگی درخواست شماست. 🤝',
  done: 'درخواست شما انجام شد. از اعتمادتان ممنونیم 🌱',
  closed: 'درخواست شما بسته شد. برای درخواست تازه، «🚀 ثبت درخواست تبلیغ» را بزنید.',
};

async function requestList(c, [bucket = 'n', page = '0']) {
  const key = BUCKETS[bucket] ? bucket : 'n';
  const b = BUCKETS[key];
  const counts = await countByStatus();
  const total = b.statuses.reduce((sum, st) => sum + Number(counts[st] || 0), 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const rows = await requestsByStatus(b.statuses, { limit: PAGE_SIZE, offset: p * PAGE_SIZE });
  const list = rows.slice(0, PAGE_SIZE);

  const lines = [];
  for (const r of list) {
    const campInfo = r.net_campaign_id ? ` · 📣 ${fa(r.camp_delivered || 0)}/${fa(r.camp_quota || 0)}` : '';
    lines.push(
      `<b>#${fa(r.id)}</b> | ${typeLabel(r.ad_type)} | ${esc(r.target)}\n` +
        `      ${r.category ? `🗂 ${esc(r.category)} · ` : ''}🕒 ${faDate(Number(r.created_at))}${key === 'x' ? ` · ${REQUEST_STATUS[r.status] || esc(r.status)}` : ''}${campInfo}`,
    );
  }

  const tabs = [
    [`📥 جدید (${fa(counts.new || 0)})`, 'Arl:n:0', key === 'n' ? PRIMARY : undefined],
    [`🤝 هماهنگی (${fa(counts.talking || 0)})`, 'Arl:t:0', key === 't' ? PRIMARY : undefined],
    [`🗄 بایگانی (${fa((counts.done || 0) + (counts.closed || 0))})`, 'Arl:x:0', key === 'x' ? PRIMARY : undefined],
  ];

  await c.toast();
  await c.show(
    msg(title(b.title.slice(0, 2), b.title.slice(3)), lines.length ? lines.join('\n\n') : 'موردی نیست. ✨'),
    {
      reply_markup: ikb([
        tabs,
        ...list.map((r) => [[`🔎 درخواست #${fa(r.id)}`, `Arv:${r.id}`]]),
        pagerRow(`Arl:${key}`, p, pages),
        [backHome],
      ]),
    },
  );
}

export async function requestView(c, id, { prefix = '' } = {}) {
  const r = await getRequest(id);
  if (!r) return c.toast('درخواست پیدا نشد.', true);
  const [owner, camp] = await Promise.all([
    getById(Number(r.user_id)),
    r.net_campaign_id ? getCampaign(Number(r.net_campaign_id)) : Promise.resolve(null),
  ]);
  const who = owner?.username
    ? `@${esc(owner.username)}`
    : `<a href="tg://user?id=${r.tg_id}">${esc(fullName(owner) || String(r.tg_id))}</a>`;
  const referrer = owner ? await referrerLabelByUserId(owner.referrer_id) : null;

  const bucket = r.status === 'new' ? 'n' : r.status === 'talking' ? 't' : 'x';
  const rows = [];
  if (r.status !== 'talking') rows.push([['🤝 در حال هماهنگی', `Ars:${id}:talking`, PRIMARY]]);
  if (!r.net_campaign_id && ['member', 'uploader', 'view', 'daily'].includes(r.ad_type)) {
    rows.push([['🚀 ساخت کمپین در شبکه', `Arc:${id}`, SUCCESS]]);
  } else if (r.net_campaign_id) {
    rows.push([['📣 مشاهده کمپین شبکه', `Acv:${r.net_campaign_id}`]]);
  }
  const finishRow = [];
  if (r.status !== 'done') finishRow.push(['✅ انجام شد', `Ars:${id}:done`, SUCCESS]);
  if (r.status !== 'closed') finishRow.push(['✖️ بستن', `Ars:${id}:closed`, DANGER]);
  if (finishRow.length) rows.push(finishRow);
  if (owner?.username) rows.push([{ text: '💬 پیام به درخواست‌دهنده', url: `https://t.me/${owner.username}` }]);
  rows.push([['👤 پرونده کاربر', `Au:${r.tg_id}`], ['🔙 لیست', `Arl:${bucket}:0`]]);
  rows.push([backHome]);

  await c.toast();
  await c.show((prefix ? `${prefix}\n\n` : '') + requestCard(r, { owner: `${who} (<code>${r.tg_id}</code>)`, referrer, campaign: camp }), {
    reply_markup: ikb(rows),
  });
}

async function setStatus(c, [id, status]) {
  const reqId = Number(id);
  if (!REQUEST_STATUS[status]) return c.toast();
  const before = await getRequest(reqId);
  if (!before) return c.toast('درخواست پیدا نشد.', true);
  if (before.status === status) return c.toast('همین وضعیت را دارد.');
  const r = await setRequestStatus(reqId, status, c.from.id);
  await audit(c.from.id, 'request_status', `request:${reqId}`, before.status, status);
  await c.toast(REQUEST_STATUS[status]);
  if (USER_STATUS_TEXT[status]) {
    await c.io.trySend(Number(r.tg_id), `📋 <b>درخواست #${fa(reqId)}</b>\n\n${USER_STATUS_TEXT[status]}`);
  }
  return requestView(c, reqId);
}

async function userRequestList(c, [tgId, page = '0']) {
  const u = await getByTgId(Number(tgId));
  if (!u) return c.toast('کاربر پیدا نشد', true);
  const cnt = await get('SELECT count(*) AS n FROM requests WHERE tg_id = :t', { t: u.tg_id });
  const total = Number(cnt?.n || 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  const rows = await requestsByUser(u.tg_id, { limit: PAGE_SIZE, offset: p * PAGE_SIZE });
  const list = rows.slice(0, PAGE_SIZE);
  const lines = list.map((r) => `<b>#${fa(r.id)}</b> · ${typeLabel(r.ad_type)} · ${esc(r.target)} — ${REQUEST_STATUS[r.status] || esc(r.status)}`);
  await c.toast();
  await c.show(
    msg(
      title('📋', `درخواست‌های ${esc(fullName(u))}`),
      row('تعداد کل', num(total)),
      lines.length ? lines.join('\n') : 'درخواستی ثبت نشده.',
    ),
    {
      reply_markup: ikb([
        ...list.map((r) => [[`🔎 درخواست #${fa(r.id)}`, `Arv:${r.id}`]]),
        pagerRow(`Aru:${u.tg_id}`, p, pages),
        [['👤 پرونده کاربر', `Au:${u.tg_id}`], backHome],
      ]),
    },
  );
}

export function register(r) {
  r.callback('Arl', requestList);
  r.callback('Arv', (c, [id]) => requestView(c, Number(id)));
  r.callback('Ars', setStatus);
  r.callback('Aru', userRequestList);
  r.callback('Arc', (c, [id]) => startCampaignFromRequest(c, Number(id)));
}
