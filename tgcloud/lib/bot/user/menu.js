// Start, help, support, profile (with the notification switch), referral and /id.

import { InputFile } from 'sdk';
import { WELCOME_PNG_BASE64 } from '../../assets/welcome.js';
import { atUsername, esc, fa, faDate, fullName, usdtFa } from '../../core/format.js';
import { kvGet, kvSet } from '../../services/kv.js';
import { approvedOf, tierOf } from '../../services/media.js';
import { countUserRequests } from '../../services/requests.js';
import { getSetting } from '../../services/settings.js';
import { countReferrals, setNotify, setReferrer, setSourceOnce } from '../../services/users.js';
import { balances } from '../../services/wallet.js';
import { botUsername } from '../../tg/io.js';
import { B, T, hint, ikb, mainKb, msg, quote, row, steps, title } from '../ui.js';
import { myRequests, startRequest } from './requests.js';

export async function showMain(c, text = T.BACK_TO_MAIN) {
  await c.reply(text, { reply_markup: mainKb(c.isAdmin) });
}

// ---------------------------------------------------------------- start

const BANNER_KEY = 'welcome.file_id';

function decodeBase64(s) {
  if (typeof atob === 'function') return Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = s.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let o = 0;
  for (const ch of clean) {
    buf = ((buf << 6) | abc.indexOf(ch)) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return out;
}

/** Brand banner + caption. The photo is uploaded once, then reused by its Telegram file_id. */
async function sendWelcome(c, caption, markup) {
  try {
    const cached = await kvGet(BANNER_KEY);
    const photo = cached || new InputFile(decodeBase64(WELCOME_PNG_BASE64), 'welcome.png', { type: 'image/png' });
    const sent = await c.io.call('sendPhoto', { chat_id: c.chatId, photo, caption, parse_mode: 'HTML', reply_markup: markup });
    const sizes = sent?.photo;
    const fileId = Array.isArray(sizes) && sizes.length ? sizes[sizes.length - 1].file_id : null;
    if (!cached && fileId) await kvSet(BANNER_KEY, fileId);
  } catch (e) {
    console.warn('welcome banner failed', e?.message || e);
    await c.reply(caption, { reply_markup: markup });
  }
}

/**
 * Deep links, for brand-new users only:
 *   ?start=ref_<tg_id>  attaches a referrer
 *   ?start=src_<code>   records which of our posts brought them (first touch)
 */
async function attachStart(c, args) {
  if (!c.isNew || !args) return false;
  if (/^(?:pub_|adv_)?ref_\d{3,15}$/.test(args)) {
    const idStr = args.startsWith('pub_') || args.startsWith('adv_') ? args.slice(8) : args.slice(4);
    const ok = await setReferrer(c.user, Number(idStr));
    if (ok) await setSourceOnce(c.user, args.startsWith('pub_') ? 'adsrosha' : args.startsWith('adv_') ? 'roshaagency' : 'referral');
    return ok;
  }
  if (args.startsWith('src_')) await setSourceOnce(c.user, args.slice(4));
  else if (args.startsWith('pub_')) await setSourceOnce(c.user, 'adsrosha');
  else if (args.startsWith('adv_')) await setSourceOnce(c.user, 'roshaagency');
  return false;
}

async function start(c, args) {
  await c.clearState();
  const referred = await attachStart(c, args);
  const name = esc(c.from.first_name || 'دوست');
  const caption = msg(
    `<b>سلام ${name}، به شبکه روشا خوش آمدید 👋</b>`,
    'تبلیغ کانال و کسب‌وکار در تلگرام یا کسب درآمد تتری از کانال و ربات خودتان — هر دو در همین‌جا.',
    steps(
      '🚀 تبلیغ‌دهنده: از «ثبت درخواست تبلیغ» سفارش بدهید و با کارشناس هماهنگ کنید',
      '🔥 نمایش‌دهنده: از «رسانه‌های من» و «تبلیغ‌های فعال» لینک بگیرید و درآمد بسازید',
      '💸 درآمد و پورسانت را از «امور مالی» به تتر یا ترون برداشت کنید',
    ),
    referred ? '🤝 با لینک دعوت یکی از دوستانتان عضو شدید.' : null,
  );
  await sendWelcome(c, caption, mainKb(c.isAdmin));
  if (args === 'adv_new') return startRequest(c);
  if (args === 'adv_requests') return myRequests(c);
  if (args === 'pub_ads') {
    return c.reply('🔥 برای مشاهده تبلیغ‌های فعال و دریافت لینک اختصاصی روی دکمه زیر بزنید:', {
      reply_markup: ikb([[['🔥 تبلیغ‌های فعال', 'ah']]]),
    });
  }
}

// ---------------------------------------------------------------- help, support

export function helpText() {
  return msg(
    title('📖', 'راهنمای روشا'),
    msg(
      '<b>🚀 برای تبلیغ‌دهندگان</b>',
      steps(
        `«${B.NEW_REQUEST}» را بزنید، یوزرنیم یا لینک کانال را بفرستید و نوع تبلیغ (ممبری، ویویی، آپلودری، تلگرام ادز یا پروکسی) را انتخاب کنید.`,
        'قیمت بر اساس نوع تبلیغ و موضوع کانال با کارشناس روشا هماهنگ می‌شود.',
        `وضعیت درخواست‌ها را از «${B.MY_REQUESTS}» ببینید.`,
      ),
    ),
    msg(
      '<b>📡 برای نمایش‌دهندگان</b>',
      steps(
        `از «${B.MEDIA}» کانال یا رباتتان را ثبت کنید. برای کانال، اول این ربات را ادمین کنید.`,
        'بعد از تایید، از «🔥 تبلیغ‌های فعال» لینک اختصاصی یا پست را بگیرید و در کانالتان منتشر کنید.',
        `درآمد بعد از دوره نگهداری آزاد می‌شود و از «${B.FINANCE}» ← «${B.WITHDRAW}» به تتر یا ترون دریافت می‌کنید.`,
      ),
      quote('اگر عضوی لفت بدهد، درآمد آن عضو برمی‌گردد و ممکن است جریمه داشته باشد.'),
    ),
    msg('<b>⌨️ دستورها</b>', ['/start شروع و منوی اصلی', '/new ثبت درخواست تبلیغ', '/requests درخواست‌های من', '/cancel لغو عملیات جاری', '/id آیدی عددی شما', '/help همین راهنما'].join('\n')),
  );
}

export async function support(c) {
  const username = await getSetting('support.username');
  if (!username) {
    await c.reply(msg(title('🎧', 'پشتیبانی'), 'پشتیبانی به‌زودی فعال می‌شود.'));
    return;
  }
  await c.reply(
    msg(
      title('🎧', 'پشتیبانی'),
      `سؤال یا مشکلی دارید؟ به @${esc(username)} پیام بدهید.`,
      row('🆔 آیدی شما برای پیگیری', `<code>${c.user.tg_id}</code>`, ''),
      quote('پاسخ‌گویی همه‌روزه'),
    ),
    { reply_markup: ikb([[{ text: '💬 گفتگو با پشتیبانی', url: `https://t.me/${username}`, style: 'primary' }]]) },
  );
}

// ---------------------------------------------------------------- profile

async function profileView(c) {
  const u = c.user;
  const [refs, tier, active, reqs, bal] = await Promise.all([
    countReferrals(u), tierOf(u), approvedOf(u.id), countUserRequests(u.tg_id), balances(u.id),
  ]);
  const on = u.notify;
  return {
    text: msg(
      title('👤', 'پروفایل'),
      [
        row('نام', esc(fullName(u)), '🙂'),
        row('یوزرنیم', esc(atUsername(u.username)), '🔗'),
        row('آیدی عددی', `<code>${u.tg_id}</code>`, '🆔'),
        row('سطح', `<b>${esc(tier || '—')}</b>`, '⭐️'),
        row('رسانه‌های فعال', fa(active.length), '🗂'),
        row('درخواست‌های تبلیغ', fa(reqs), '📋'),
        row('دعوت‌شده‌ها', fa(refs), '🤝'),
        row('قابل برداشت', usdtFa(bal.main), '💰'),
        row('عضویت از', faDate(u.created_at), '📅'),
        row('اطلاعیه‌های ربات', on ? 'روشن' : 'خاموش', on ? '🔔' : '🔕'),
      ].join('\n'),
      u.is_founding ? '🏅 <b>نمایش‌دهنده مؤسس روشا</b>' : null,
    ),
    extra: { reply_markup: ikb([[[on ? '🔕 خاموش کردن اطلاعیه‌ها' : '🔔 روشن کردن اطلاعیه‌ها', 'uS:notify']]]) },
  };
}

async function profile(c) {
  const v = await profileView(c);
  await c.reply(v.text, v.extra);
}

async function toggleNotify(c) {
  c.user.notify = !c.user.notify;
  await setNotify(c.user.id, c.user.notify);
  await c.toast(c.user.notify ? '🔔 اطلاعیه‌ها روشن شد' : '🔕 اطلاعیه‌ها خاموش شد');
  const v = await profileView(c);
  await c.show(v.text, v.extra);
}

// ---------------------------------------------------------------- referral

export async function referral(c) {
  const [username, count, pct] = await Promise.all([botUsername(c.io), countReferrals(c.user), getSetting('referral.percent')]);
  const link = `https://t.me/${username}?start=ref_${c.user.tg_id}`;
  const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent('با این لینک عضو روشا شو 👇')}`;
  const pctLine = Number(pct) > 0
    ? `از خرید تبلیغ یا درآمد دوستانی که دعوت می‌کنید، <b>${fa(pct)}٪</b> پورسانت می‌گیرید.`
    : null;
  await c.reply(
    msg(
      title('🤝', 'دعوت دوستان'),
      pctLine,
      row('دعوت‌شده‌ها', fa(count), '👥'),
      `🔗 لینک اختصاصی شما:\n<code>${esc(link)}</code>`,
      quote('لینک را لمس کنید تا کپی شود.'),
    ),
    { reply_markup: ikb([[{ text: '📤 اشتراک‌گذاری لینک', url: share, style: 'primary' }]]) },
  );
}

async function myId(c) {
  await c.reply(msg(title('🆔', 'آیدی شما'), `<code>${c.user.tg_id}</code>`, hint('روی عدد بزنید تا کپی شود.')));
}

export function register(r) {
  r.command('start', (c, args) => start(c, args));
  r.command('menu', (c) => showMain(c));
  r.command('help', (c) => c.reply(helpText(), { reply_markup: mainKb(c.isAdmin) }));
  r.command('id', myId);
  r.button(B.HELP, (c) => c.reply(helpText()));
  r.button(B.SUPPORT, support);
  r.button(B.PROFILE, profile);
  r.button(B.REFERRAL, referral);
  r.callback('uS', (c, [what]) => (what === 'notify' ? toggleNotify(c) : c.toast()));
  r.callback('sup', async (c) => {
    await c.toast();
    return support(c);
  });
}
