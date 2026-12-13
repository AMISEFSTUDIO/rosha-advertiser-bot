// Event dispatcher between the Publisher Network and the Advertiser Order/Request side.
//
// In the unified bot, campaigns created from `campaigns` (orders) or `requests` are handled
// directly in-process with zero Bot-to-Bot Telegram messages.
// If an external peer campaign exists (no local `campaigns` row), it falls back to `outbox`.

import { esc, fa } from '../core/format.js';
import { formatUsdt } from '../core/money.js';
import { createIo } from '../tg/io.js';
import { get, run } from './db.js';
import { closeOrder, completeOrder, getOrder, setDelivered } from './orders.js';
import { enqueue } from './outbox.js';
import { completeLinkedRequest } from './requests.js';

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

async function claimEvent(eventId) {
  const res = await run('INSERT INTO bridge_events (event_id) VALUES (:e) ON CONFLICT DO NOTHING', {
    e: String(eventId).slice(0, 128),
  });
  return Boolean(res.rowsAffected);
}

/** Notify the advertiser when their order/campaign completes. Never throws. */
export async function notifyOrderDone(res, io) {
  if (!res?.order || !io) return;
  const o = res.order;
  const tgId = Number(o.user_tg_id);
  if (!tgId) return;
  const paid = Number(o.budget) > 0;
  const lines = [
    `✅ <b>${paid ? 'سفارش' : 'تبلیغ'} #${fa(o.id)} تکمیل شد!</b> 🎉`,
    '',
    o.target ? `📢 مقصد: ${esc(o.target)}` : null,
    `📈 تحویل‌شده: <b>${fa(o.delivered)}</b> از ${fa(o.quantity)}`,
    paid ? `💸 هزینه نهایی: <b>${formatUsdt(Number(o.charged))}</b>` : null,
    paid && res.refunded > 0 ? `↩️ برگشت به کیف پول: <b>${formatUsdt(res.refunded)}</b>` : null,
    '',
    'ممنون که روشا را انتخاب کردید. 🙏',
  ].filter((x) => x !== null);

  await io.trySend(tgId, lines.join('\n'));
  if (res.commission > 0 && res.referrerTgId) {
    await io.trySend(
      Number(res.referrerTgId),
      `🎁 <b>پورسانت جدید!</b>\n\n<b>${formatUsdt(res.commission)}</b> از سفارش زیرمجموعه شما به کیف پولتان اضافه شد.`,
    );
  }
}

async function syncEndedToNetwork(orderId, status) {
  const netStatus = status === 'done' ? 'done' : 'cancelled';
  await run(
    `UPDATE net_campaigns SET status = :s, updated_at = unixepoch() WHERE ext_id = :ext AND status IN ('running', 'paused')`,
    { s: netStatus, ext: Number(orderId) },
  );
}

async function deliverProgress(o, delivered, campId, io) {
  const next = Math.min(Number(o.quantity), Math.max(Number(o.delivered), delivered));
  if (next > Number(o.delivered)) await setDelivered(o.id, next, null);
  if (next >= Number(o.quantity)) {
    const res = await completeOrder(o.id, null);
    if (res) {
      await syncEndedToNetwork(o.id, 'done');
      await completeLinkedRequest(campId, o.id);
      await notifyOrderDone(res, io);
    }
  }
}

export async function applyOrderEvent(ev, campId = null, io = null) {
  if (!ev?.event_id || !ev.campaign_id) return 'bad';
  const o = await getOrder(ev.campaign_id);
  if (!o || !['active', 'paused'].includes(o.status)) return 'inactive';
  if (!(await claimEvent(ev.event_id))) return 'duplicate';
  switch (ev.type) {
    case 'join':
      await deliverProgress(o, Number(o.delivered) + 1, campId, io);
      return 'join';
    case 'progress':
      await deliverProgress(o, Number(ev.delivered) || 0, campId, io);
      return 'progress';
    case 'close': {
      const res = await closeOrder(o.id, null);
      if (res) {
        await syncEndedToNetwork(o.id, 'done');
        await completeLinkedRequest(campId, o.id);
        await notifyOrderDone(res, io);
      }
      return 'close';
    }
    case 'leave':
      return 'leave';
    default:
      return 'unknown';
  }
}

/**
 * Emit events from a publisher campaign (`net_campaigns`).
 * - If `camp.ext_id` matches a local `campaigns` order -> handle internally right now!
 * - If `camp.request_id` is set without `ext_id` and campaign closed -> mark linked request done!
 * - Otherwise (external bridge campaign) -> enqueue into outbox for peer bot!
 */
export async function emitCampaignEvents(camp, events, io = null) {
  if (!camp || !events?.length) return;
  const senderIo = io || createIo();
  if (camp.ext_id != null) {
    const localOrder = await get('SELECT id FROM campaigns WHERE id = :id', { id: Number(camp.ext_id) });
    if (localOrder) {
      const out = [];
      for (const ev of events) {
        try {
          out.push(await applyOrderEvent({ ...ev, campaign_id: Number(camp.ext_id) }, camp.id, senderIo));
        } catch (e) {
          console.error('internal event failed', ev?.event_id, e);
          out.push('error');
        }
      }
      await logInternal('/internal/events', out.join(','));
      return;
    }
    await enqueue('/bridge/events', { events: events.map((e) => ({ ...e, campaign_id: Number(camp.ext_id) })) });
    return;
  }
  if (camp.request_id != null && events.some((e) => e.type === 'close')) {
    const req = await completeLinkedRequest(camp.id, null);
    if (req) {
      await senderIo.trySend(
        Number(req.tg_id),
        `✅ <b>تبلیغ مربوط به درخواست #${fa(req.id)} تکمیل شد!</b> 🎉\n\nاز اعتمادتان به روشا سپاسگزاریم 🌱`,
      );
    }
  }
}
