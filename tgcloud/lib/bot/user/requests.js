// Advertiser lead-capture flow inside the unified bot:
// channel/link -> ad type -> optional note -> contact team + admin notification.

import { LIMITS } from '../../config.js';
import { esc, fa, faDate } from '../../core/format.js';
import { parseTarget } from '../../core/targets.js';
import { adminIds } from '../../services/admins.js';
import { getAdvChannel, listAdvChannels, lookupPublicChannel, saveAdvChannel } from '../../services/adv_channels.js';
import { REQUEST_STATUS, REQUEST_TYPES, createRequest, referrerLabelByUserId, requestCard, typeLabel, userRequests } from '../../services/requests.js';
import { getSetting } from '../../services/settings.js';
import { B, DANGER, PRIMARY, SUCCESS, T, cancelKb, ikb, mainKb, msg, title } from '../ui.js';

/** Handle advertisers should message for pricing/coordination. */
export async function contactUsername() {
  return (await getSetting('request.contact')) || (await getSetting('support.username')) || '';
}

function contactButton(username) {
  return username ? [{ text: '💬 گفتگو با کارشناس روشا', url: `https://t.me/${username}` }] : null;
}

export async function startRequest(c) {
  await c.setState('rq.target', {});
  const saved = await listAdvChannels(c.from.id);
  const text = msg(
    title('🚀', 'ثبت درخواست تبلیغ'),
    '📢 یوزرنیم یا لینک <b>کانالتان</b> را بفرستید، یا یک پست از کانال را همین‌جا فوروارد کنید.' +
      (saved.length ? '\n<i>یا یکی از کانال‌های قبلی‌تان را از دکمه‌های زیر انتخاب کنید 👇</i>' : ''),
    '<i>مثال: @mychannel یا https://t.me/mychannel</i>',
  );
  await c.reply(text, { reply_markup: cancelKb('@mychannel یا لینک کانال') });
  if (saved.length) {
    const pickRows = saved.slice(0, 6).map((ch) => [[`📢 @${ch.username}${ch.title ? ` (${ch.title.slice(0, 20)})` : ''}`, `r:ch:${ch.id}`]]);
    await c.reply('⚡ انتخاب سریع از کانال‌های ذخیره‌شده:', {
      reply_markup: ikb([...pickRows, [['✖️ انصراف', 'r:x', DANGER]]]),
    });
  }
}

async function chooseType(c, data, { edit = false } = {}) {
  await c.setState('rq.type', data);
  const b = (code) => [`${REQUEST_TYPES[code].emoji} ${REQUEST_TYPES[code].label}`, `r:t:${code}`, code === 'member' ? SUCCESS : undefined];
  const name = data.title ? `${esc(data.title)} (${esc(data.target)})` : esc(data.target);
  const markup = ikb([[b('member')], [b('view'), b('uploader')], [b('tg_ads'), b('proxy')], [['✖️ انصراف', 'r:x', DANGER]]]);
  const text = `📢 ${name}\n\n🏷 <b>چه نوع تبلیغی می‌خواهید؟</b> 👇`;
  if (edit) return c.show(text, { reply_markup: markup });
  return c.reply(text, { reply_markup: markup });
}

async function askNote(c, data) {
  await c.setState('rq.note', data);
  await c.show(
    msg(
      typeLabel(data.type),
      '📝 <b>توضیحات (اختیاری)</b>\nاگر جزئیاتی هست که کارشناس باید بداند بنویسید؛ مثلاً تعداد، بودجه تقریبی یا زمان دلخواه.',
    ),
    { reply_markup: ikb([[['⏭ بدون توضیحات', 'r:skip']], [['✖️ انصراف', 'r:x', DANGER]]]) },
  );
}

async function submit(c, data, { edit = false } = {}) {
  if (data.username) {
    await saveAdvChannel({
      userId: c.user.id,
      tgId: c.from.id,
      username: data.username,
      title: data.title || '',
      chatId: data.chatId || null,
    });
  }
  const r = await createRequest({
    userId: c.user.id,
    tgId: c.from.id,
    adType: data.type,
    target: data.target,
    title: data.title || '',
    category: data.category || '',
    note: data.note || '',
  });
  const contact = await contactUsername();
  const confirmText = msg(
    title('✅', `درخواست #${fa(r.id)} ثبت شد`),
    contact
      ? `برای قیمت و هماهنگی، به کارشناس روشا پیام بدهید 👇\n👤 @${esc(contact)}\n\n<i>شماره درخواست (#${fa(r.id)}) را در پیامتان بنویسید تا سریع‌تر پیگیری شود.</i>`
      : 'کارشناس روشا به‌زودی برای قیمت و هماهنگی با شما تماس می‌گیرد.',
  );
  const confirmMarkup = ikb([contactButton(contact), [['📋 درخواست‌های من', 'r:list']]]);
  if (edit) {
    await c.show(confirmText, { reply_markup: confirmMarkup });
    await c.reply('برای ادامه از منوی زیر استفاده کنید 👇', { reply_markup: mainKb(c.isAdmin) });
  } else {
    await c.reply('✅ درخواست شما با موفقیت ثبت شد.', { reply_markup: mainKb(c.isAdmin) });
    await c.reply(confirmText, { reply_markup: confirmMarkup });
  }

  const who = c.user.username ? `@${esc(c.user.username)}` : `<a href="tg://user?id=${c.from.id}">${esc(c.user.first_name || c.from.id)}</a>`;
  const referrer = await referrerLabelByUserId(c.user.referrer_id);
  const card = msg('🆕 <b>درخواست تبلیغ جدید</b>', requestCard(r, { owner: `${who} (<code>${c.from.id}</code>)`, referrer }));
  const adminMarkup = ikb([
    [['🤝 در حال هماهنگی', `Ars:${r.id}:talking`, PRIMARY], ['🚀 ساخت کمپین در شبکه', `Arc:${r.id}`, SUCCESS]],
    [['✅ انجام شد', `Ars:${r.id}:done`, SUCCESS], ['✖️ بستن', `Ars:${r.id}:closed`, DANGER]],
    c.user.username ? [{ text: '💬 پیام به درخواست‌دهنده', url: `https://t.me/${c.user.username}` }] : null,
  ]);
  for (const adminId of await adminIds()) {
    await c.io.trySend(adminId, card, { reply_markup: adminMarkup });
  }
}

export async function myRequests(c) {
  const rows = await userRequests(c.from.id, 10);
  const contact = await contactUsername();
  if (!rows.length) {
    return c.reply(msg(title('📋', 'درخواست‌های من'), 'هنوز درخواستی ثبت نکرده‌اید.'), {
      reply_markup: ikb([[['🚀 ثبت اولین درخواست', 'r:new', SUCCESS]]]),
    });
  }
  const lines = [title('📋', 'درخواست‌های من'), ''];
  for (const r of rows) {
    const campNote = r.net_campaign_id ? ` | 📣 ${fa(r.camp_delivered || 0)}/${fa(r.camp_quota || 0)}` : '';
    lines.push(`<b>#${fa(r.id)}</b> | ${typeLabel(r.ad_type)} | ${esc(r.target)}`);
    lines.push(`      ${REQUEST_STATUS[r.status] || esc(r.status)}${campNote} | ${faDate(Number(r.created_at))}`);
  }
  if (contact) lines.push('', `💬 پیگیری: @${esc(contact)}`);
  await c.reply(lines.join('\n'), {
    reply_markup: ikb([contactButton(contact), [['🚀 درخواست جدید', 'r:new', SUCCESS]]]),
  });
}

async function onTargetState(c) {
  const m = c.message;
  let target = null;
  let username = null;
  let forwardTitle = '';
  let chatId = null;

  const origin = m.forward_origin;
  if (origin && origin.type === 'channel' && origin.chat) {
    username = origin.chat.username || null;
    if (!username) return c.reply('⚠️ این کانال خصوصی است. یوزرنیم کانال یا لینک دعوت آن را بفرستید.');
    target = `@${username}`;
    forwardTitle = origin.chat.title || '';
    chatId = Number(origin.chat.id) || null;
  } else {
    const t = parseTarget(m.text || '', 'any');
    if (!t.ok) return c.reply(`⚠️ ${t.error}`);
    target = t.value;
    username = t.username || null;
  }

  let channelTitle = forwardTitle;
  if (username) {
    const chat = await lookupPublicChannel(c.io, username);
    if (chat) {
      channelTitle = chat.title || channelTitle;
      chatId = chat.id || chatId;
      username = chat.username || username;
    }
  }
  return chooseType(c, { target, username, title: channelTitle, chatId });
}

async function onNoteState(c) {
  const note = String(c.message.text || '').trim();
  if (!note) return c.reply('✍️ توضیحات را بنویسید یا «⏭ بدون توضیحات» را بزنید.');
  if (note.length > LIMITS.noteMaxLength) return c.reply(`⚠️ توضیحات حداکثر ${fa(LIMITS.noteMaxLength)} کاراکتر باشد.`);
  const data = await c.claimState('rq.note');
  if (!data) return c.reply(T.EXPIRED, { reply_markup: mainKb(c.isAdmin) });
  return submit(c, { ...data, note }, { edit: false });
}

async function onCallback(c, [action, arg]) {
  switch (action) {
    case 'new':
      await c.toast();
      return startRequest(c);
    case 'ch': {
      if (c.state !== 'rq.target') return c.toast(T.EXPIRED, true);
      const ch = await getAdvChannel(Number(arg), c.from.id);
      if (!ch) return c.toast('کانال پیدا نشد.', true);
      await c.toast();
      return chooseType(c, { target: `@${ch.username}`, username: ch.username, title: ch.title || '', chatId: ch.chat_id || null }, { edit: true });
    }
    case 't': {
      if (!REQUEST_TYPES[arg]) return c.toast(T.EXPIRED, true);
      const data = await c.claimState('rq.type');
      if (!data) return c.toast(T.EXPIRED, true);
      await c.toast();
      return askNote(c, { ...data, type: arg });
    }
    case 'skip': {
      const data = await c.claimState('rq.note');
      if (!data) return c.toast(T.EXPIRED, true);
      await c.toast('✅ ثبت شد');
      return submit(c, { ...data, note: '' }, { edit: true });
    }
    case 'list':
      await c.toast();
      return myRequests(c);
    case 'x':
      await c.clearState();
      await c.toast('✖️ لغو شد');
      await c.show(T.CANCELLED);
      return c.reply(T.BACK_TO_MAIN, { reply_markup: mainKb(c.isAdmin) });
    default:
      return c.toast(T.EXPIRED, true);
  }
}

export function register(r) {
  r.command('new', startRequest);
  r.command('requests', myRequests);
  r.button(B.NEW_REQUEST, startRequest);
  r.button(B.MY_REQUESTS, myRequests);
  r.callback('r', onCallback);
  r.state('rq.target', onTargetState, { anyMessage: true });
  r.state('rq.type', (c) => c.reply('👆 لطفاً نوع تبلیغ را با دکمه‌های پیام بالا انتخاب کنید.'));
  r.state('rq.note', onNoteState);
}
