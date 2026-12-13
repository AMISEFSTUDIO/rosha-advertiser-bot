// End-to-end tests for the merged Advertiser + Publisher functionality inside one serverless bot.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import * as mockDb from './sdk-mock/db.mjs';
import { api } from './sdk-mock/sdk.mjs';
import * as schema from '../tgcloud/schema.js';
import handleMessage from '../tgcloud/handlers/message.js';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import handleChatMember from '../tgcloud/handlers/chat_member.js';
import handleMyChatMember from '../tgcloud/handlers/my_chat_member.js';
import { B } from '../tgcloud/lib/bot/ui.js';
import { KEY_INDEX } from '../tgcloud/lib/core/settings_registry.js';
import { all, get, run } from '../tgcloud/lib/services/db.js';
import * as ledger from '../tgcloud/lib/services/ledger.js';
import * as orders from '../tgcloud/lib/services/orders.js';
import * as requests from '../tgcloud/lib/services/requests.js';
import * as users from '../tgcloud/lib/services/users.js';
import * as wallet from '../tgcloud/lib/services/wallet.js';

const BOT_ID = 9197665535;
const OWNER = { id: 814256165, first_name: 'AMISEF', username: 'Alferd_NobeL' };
const ADV = { id: 910000001, first_name: 'Reza', username: 'reza_adv' };
const PUB = { id: 910000002, first_name: 'Ali', username: 'ali_pub' };
const JOINER1 = 920000001;
const JOINER2 = 920000002;
const PUB_CHAN = { id: -1001111111111, type: 'channel', title: 'Ali Channel', username: 'alichan' };
const ADV_CHAN = { id: -1002222222222, type: 'channel', title: 'Adv Brand', username: 'advbrand' };

let updateId = 5000;
let msgId = 10;

function checkHtml(text) {
  const stack = [];
  for (const m of String(text).matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    const [, close, tag] = m;
    assert.ok(['b', 'i', 'code', 'a', 'u', 's', 'pre', 'blockquote'].includes(tag), `unsupported tag <${tag}>`);
    if (close) assert.equal(stack.pop(), tag, `unbalanced </${tag}>`);
    else stack.push(tag);
  }
  assert.equal(stack.length, 0);
  assert.ok(!/&(?!amp;|lt;|gt;|quot;)/.test(String(text).replace(/<[^>]+>/g, '')));
}

function checkCall(call) {
  const p = call.params;
  if (p.text !== undefined && call.method !== 'answerCallbackQuery') {
    assert.ok(String(p.text).length > 0 && String(p.text).length <= 4096);
    if (p.parse_mode === 'HTML') checkHtml(p.text);
  }
  if (p.caption !== undefined) {
    assert.ok(String(p.caption).length <= 1024);
    if (p.parse_mode === 'HTML') checkHtml(p.caption);
  }
  for (const row of p.reply_markup?.inline_keyboard || []) {
    for (const btn of row) {
      assert.ok(btn.text && btn.text.length <= 64, `button label too long: ${btn.text}`);
      if (btn.callback_data !== undefined) {
        assert.ok(Buffer.byteLength(btn.callback_data) <= 64, `callback_data too long: ${btn.callback_data}`);
      }
    }
  }
}

const since = (mark) => {
  const out = api.__calls.slice(mark);
  out.forEach(checkCall);
  return out;
};
const texts = (calls) => calls.map((c) => c.params.text || c.params.caption).filter(Boolean).join('\n---\n');
const toChat = (calls, id) => calls.filter((c) => c.params.chat_id === id);
const inlineData = (calls) => calls.flatMap((c) => (c.params.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data)).filter(Boolean);
const inlineTexts = (calls) => calls.flatMap((c) => (c.params.reply_markup?.inline_keyboard || []).flat().map((b) => b.text)).filter(Boolean);
const toast = (calls) => calls.find((c) => c.method === 'answerCallbackQuery')?.params.text || '';

async function send(from, text, extra = {}) {
  const mark = api.__calls.length;
  const message = { message_id: ++msgId, date: 1700000000, from, chat: { id: from.id, type: 'private' }, text, ...extra };
  await handleMessage(message, { update: { update_id: ++updateId, message } });
  return since(mark);
}

async function press(from, data) {
  const mark = api.__calls.length;
  const cb = { id: `cb${++updateId}`, from, data, message: { message_id: 900, chat: { id: from.id, type: 'private' }, date: 1700000000 } };
  await handleCallback(cb, { update: { update_id: updateId, callback_query: cb } });
  return since(mark);
}

async function memberJoin(chat, userId, linkName) {
  const upd = {
    chat: { id: chat.id, type: 'channel', title: chat.title },
    from: { id: userId, first_name: 'Joiner' },
    date: 1700000000,
    old_chat_member: { status: 'left', user: { id: userId, is_bot: false, first_name: 'Joiner' } },
    new_chat_member: { status: 'member', user: { id: userId, is_bot: false, first_name: 'Joiner' } },
    invite_link: {
      invite_link: `https://t.me/+${linkName}`,
      name: linkName,
      creator: { id: BOT_ID },
      is_primary: false,
      is_revoked: false,
      creates_join_request: false,
    },
  };
  await handleChatMember(upd, { update: { update_id: ++updateId, chat_member: upd } });
}

async function setSetting(key, raw) {
  await press(OWNER, `Ae:global:-:${KEY_INDEX[key]}`);
  const out = await send(OWNER, raw);
  assert.match(texts(out), /ذخیره شد/);
}

function setupMockApi() {
  const chats = {
    '@alichan': PUB_CHAN,
    [PUB_CHAN.id]: PUB_CHAN,
    '@advbrand': ADV_CHAN,
    [ADV_CHAN.id]: ADV_CHAN,
  };
  api.__on('getChat', (p) => chats[p.chat_id] || chats[String(p.chat_id).toLowerCase()] || api.__throw(400, 'Bad Request: chat not found'));
  api.__on('getChatMemberCount', () => 500);
  api.__on('getChatMember', (p) => {
    if (p.user_id === BOT_ID) return { status: 'administrator', can_invite_users: true, can_post_messages: true, user: { id: BOT_ID } };
    if (p.user_id === PUB.id && p.chat_id === PUB_CHAN.id) return { status: 'creator', user: { id: PUB.id } };
    return { status: 'left', user: { id: p.user_id } };
  });
  api.__on('createChatInviteLink', (p) => ({ invite_link: `https://t.me/+${p.name}`, creator: { id: BOT_ID } }));
}

beforeEach(async () => {
  mockDb.__reset(schema);
  api.__reset();
  setupMockApi();
  await send(OWNER, '/start');
  await setSetting('request.contact', 'rosha_coord');
  await setSetting('publisher.rate', 'تازه‌کار=0.01, معمولی=0.012, سینیور=0.015');
  await setSetting('hold.days', '0');
});

test('advertiser submits request (forward + channel save + quick pick), double skip prevented, admin launches internal campaign & auto-completes on joins', async () => {
  await send(PUB, '/start');
  await send(ADV, `/start adv_ref_${PUB.id}`);
  assert.equal((await users.getByTgId(ADV.id)).source, 'roshaagency');

  // 1. User forwards channel post -> picks member -> writes note
  await send(ADV, B.NEW_REQUEST);
  const step2 = await send(ADV, undefined, { forward_origin: { type: 'channel', chat: { id: ADV_CHAN.id, username: 'advbrand', title: 'Adv Brand' } } });
  assert.match(texts(step2), /چه نوع تبلیغی/);
  const step3 = await press(ADV, 'r:t:member');
  assert.match(texts(step3), /توضیحات/);

  // Double tap 'r:t:member' is ignored gracefully
  assert.match(toast(await press(ADV, 'r:t:member')), /منقضی/);

  const done = await send(ADV, '۲ عضو واقعی برای تست');
  assert.match(texts(done), /rosha_coord/);
  assert.match(texts(toChat(done, OWNER.id)), /درخواست تبلیغ جدید/);
  assert.match(texts(toChat(done, OWNER.id)), /معرف/);

  const reqs = await requests.userRequests(ADV.id, 5);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].target, '@advbrand');

  // 2. Second request offers saved @advbrand quick-pick and double r:skip creates only once
  const r2 = await send(ADV, '/new');
  const chBtn = inlineData(r2).find((x) => x.startsWith('r:ch:'));
  assert.ok(chBtn, 'saved channel quick-pick shown');
  await press(ADV, chBtn);
  await press(ADV, 'r:t:view');
  const skip1 = await press(ADV, 'r:skip');
  assert.match(toast(skip1), /ثبت شد/);
  const skip2 = await press(ADV, 'r:skip');
  assert.match(toast(skip2), /منقضی/);
  assert.equal(await requests.countUserRequests(ADV.id), 2);

  // 3. Admin views panel & stats -> launches internal network campaign from Request #1 via Arc:1
  const panel = await press(OWNER, 'Ah');
  assert.match(texts(panel), /مدیریت/);
  const arl = await press(OWNER, 'Arl:n:0');
  assert.match(texts(arl), /#۱/);
  await press(OWNER, 'Arv:1');
  const talking = await press(OWNER, 'Ars:1:talking');
  assert.match(texts(toChat(talking, ADV.id)), /در حال هماهنگی/);

  // Clicking Arc:1 sees bot is already admin in @advbrand -> jumps straight to quota!
  const arc = await press(OWNER, 'Arc:1');
  assert.match(texts(arc), /ربات در کانال ادمین است/);
  await send(OWNER, '2'); // quota
  await send(OWNER, '0.02'); // unit price
  const started = await press(OWNER, 'Acc:ok');
  assert.match(texts(toChat(started, ADV.id)), /کمپین درخواست #۱ شروع شد/);

  const reqAfterStart = await requests.getRequest(1);
  assert.ok(reqAfterStart.net_campaign_id);
  const netCamp = await get('SELECT * FROM net_campaigns WHERE id = :id', { id: reqAfterStart.net_campaign_id });
  assert.equal(netCamp.request_id, 1);
  assert.equal(netCamp.ext_id, null);

  // 4. Publisher registers media (+ category mdC:0), admin approves, publisher gets invite link, 2 joins complete quota & auto-mark request done!
  await send(PUB, B.MEDIA);
  await press(PUB, 'mdA:channel');
  await send(PUB, '@alichan');
  await press(PUB, 'mdC:0');
  await press(OWNER, 'Ama:1');
  await send(PUB, B.ACTIVE_ADS);
  const adsOut = await press(PUB, 'as:member');
  const linkBtn = inlineData(adsOut).find((x) => x.startsWith('lk:'));
  assert.ok(linkBtn);
  const gotLink = await press(PUB, linkBtn);
  const url = gotLink.map((c) => c.params.text).join('\n').match(/t\.me\/\+([^\s<]+)/);
  assert.ok(url);

  await memberJoin(ADV_CHAN, JOINER1, url[1]);
  const midReq = await requests.getRequest(1);
  assert.equal(midReq.status, 'talking');

  const markBeforeComplete = api.__calls.length;
  await memberJoin(ADV_CHAN, JOINER2, url[1]);
  const completionCalls = since(markBeforeComplete);
  const finalReq = await requests.getRequest(1);
  assert.equal(finalReq.status, 'done');
  assert.match(texts(toChat(completionCalls, ADV.id)), /تکمیل شد/);
  assert.equal((await all('SELECT * FROM outbox')).length, 0);

  // 5. My requests & Admin stats reflect updated request & block counts
  const myReqsOut = await send(ADV, B.MY_REQUESTS);
  assert.match(texts(myReqsOut), /انجام شد/);
  const statsOut = await press(OWNER, 'Ast');
  assert.match(texts(statsOut), /درخواست‌های تبلیغ/);
});

test('internal bridge syncs paid legacy orders (approve -> pause/resume -> joins -> auto-complete + refund/commission + ledger) without outbox', async () => {
  await send(PUB, '/start');
  await send(ADV, `/start ref_${PUB.id}`);
  const pubUser = await users.getByTgId(PUB.id);
  const advUser = await users.getByTgId(ADV.id);

  // Fund advertiser and revenue pool
  const ext = await ledger.systemAccountId('external:tron');
  const rev = await ledger.systemAccountId('platform:revenue');
  const advMain = await ledger.userAccountId(advUser.id, 'main');
  await ledger.post({ kind: 'deposit', legs: [{ accountId: ext, amount: -50_000_000 }, { accountId: advMain, amount: 50_000_000 }], idempotencyKey: 'test-fund' });
  await ledger.post({ kind: 'platform_fee', legs: [{ accountId: ext, amount: -10_000_000 }, { accountId: rev, amount: 10_000_000 }], idempotencyKey: 'test-rev' });
  await setSetting('referral.percent', '10');

  // Create a paid order ($2 total for 2 members @ $1 each)
  const order = await orders.createOrder({
    userId: advUser.id,
    tgId: ADV.id,
    adType: 'member',
    target: '@advbrand',
    title: 'Adv Brand',
    quantity: 2,
    unitPrice: 1_000_000,
    per: 1,
    budget: 2_000_000,
    meta: { chat_id: ADV_CHAN.id, username: 'advbrand' },
  });
  assert.equal((await wallet.balances(advUser.id)).locked, 2_000_000);

  // Admin panel shows pending legacy order button -> approves via Aoa
  const panelOut = await press(OWNER, 'Ah');
  assert.ok(inlineTexts(panelOut).some((t) => /سفارش قدیمی در انتظار/.test(t)));
  await press(OWNER, `Ao:${order.id}`);
  await press(OWNER, `Aoa:${order.id}`);

  const net = await get('SELECT * FROM net_campaigns WHERE ext_id = :e', { e: order.id });
  assert.ok(net, 'internal syncOrder created net_campaigns row');
  assert.equal(net.status, 'running');
  assert.equal((await all('SELECT * FROM outbox')).length, 0);

  // Pause via net campaign -> syncNetworkStatus pauses order too
  await press(OWNER, `Acs:${net.id}:paused`);
  assert.equal((await orders.getOrder(order.id)).status, 'paused');
  await press(OWNER, `Acs:${net.id}:running`);
  assert.equal((await orders.getOrder(order.id)).status, 'active');

  // Publisher delivers 2 joins -> in-process campaign_events charges & completes order + pays referral commission
  await send(PUB, B.MEDIA);
  await press(PUB, 'mdA:channel');
  await send(PUB, '@alichan');
  await press(PUB, 'mdC:0');
  await press(OWNER, 'Ama:1');
  await send(PUB, B.ACTIVE_ADS);
  const adsList = await press(PUB, 'as:member');
  const lkBtn = inlineData(adsList).find((x) => x.startsWith('lk:'));
  const gotLink = await press(PUB, lkBtn);
  const m = gotLink.map((c) => c.params.text).join('\n').match(/t\.me\/\+([^\s<]+)/);
  await memberJoin(ADV_CHAN, JOINER1, m[1]);
  await memberJoin(ADV_CHAN, JOINER2, m[1]);

  const finished = await orders.getOrder(order.id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.charged, 2_000_000);
  assert.equal((await wallet.balances(advUser.id)).locked, 0);
  // Referrer PUB earned 2 publisher join payouts (2 * 10_000 = 20_000) + 10% referral commission (200_000) = 220_000!
  assert.equal((await wallet.balances(pubUser.id)).main, 220_000);
  assert.equal((await all('SELECT * FROM outbox')).length, 0);
});

test('my_chat_member tracks blocked users and broadcast skips them + legacy buttons & admin ACL', async () => {
  await send(PUB, '/start');
  await send(ADV, '/start');

  // Legacy advertiser button & retired callbacks & ?start=adv_new
  assert.match(texts(await send(ADV, '🚀 ثبت سفارش جدید')), /ثبت درخواست تبلیغ/);
  await send(ADV, '/cancel');
  assert.match(texts(await send(ADV, '📋 سفارش‌های من')), /درخواست‌های من/);
  assert.match(toast(await press(ADV, 'd:start')), /ثبت درخواست تبلیغ/);
  assert.match(texts(await press(ADV, 'uFr')), /🧾 <b>درخواست‌های من<\/b>/);

  // Deep link ?start=adv_new opens new request wizard directly
  assert.match(texts(await send(ADV, '/start adv_new')), /ثبت درخواست تبلیغ/);
  await send(ADV, '/cancel');

  // Legacy adv_deposit approval flow
  const advUser = await users.getByTgId(ADV.id);
  const ext = await ledger.systemAccountId('external:tron');
  const dep = await run(
    `INSERT INTO adv_deposits (user_id, tg_id, network, amount, txid, status) VALUES (:u, :t, 'tron', 5000000, 'abcd', 'pending') RETURNING *`,
    { u: advUser.id, t: ADV.id },
  );
  const depId = dep.rows[0].id;
  assert.ok(inlineTexts(await press(OWNER, 'Ah')).some((t) => /واریز قدیمی در انتظار/.test(t)));
  await press(OWNER, `Adv:${depId}`);
  const appDep = await press(OWNER, `Adva:${depId}`);
  assert.match(texts(toChat(appDep, ADV.id)), /شارژ شد/);
  assert.equal((await wallet.balances(advUser.id)).main, 5_000_000);

  // Non-admin ACL for all new admin routes
  for (const data of ['Arl:n:0', 'Arv:1', 'Ars:1:done', 'Arc:1', 'Aol:pending:0', 'Ao:1', 'Adp:0']) {
    assert.match(toast(await press(ADV, data)), /فقط برای ادمین/);
  }
  assert.match(texts(await send(ADV, '/orders')), /منو به‌روز شد/);

  // ADV blocks bot -> broadcast skips ADV
  await handleMyChatMember({ chat: { id: ADV.id, type: 'private' }, new_chat_member: { status: 'kicked' } });
  assert.equal((await users.getByTgId(ADV.id)).blocked, true);

  await press(OWNER, 'Ab');
  const draft = await send(OWNER, 'اطلاعیه تستی');
  const abs = inlineData(draft).find((x) => x.startsWith('Abs:'));
  const sent = await press(OWNER, abs);
  const recipients = sent.filter((c) => c.method === 'copyMessage').map((c) => c.params.chat_id);
  assert.ok(!recipients.includes(ADV.id));
  assert.ok(recipients.includes(PUB.id));

  // ADV unblocks -> blocked resets to 0
  await handleMyChatMember({ chat: { id: ADV.id, type: 'private' }, new_chat_member: { status: 'member' } });
  assert.equal((await users.getByTgId(ADV.id)).blocked, false);
});
