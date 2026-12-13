// Pure, platform-agnostic migration & rollback engine for unifying:
//   Publisher Bot (@AdsRoshabot)  --->  Advertiser Bot (@RoshaAgencybot)
// plus bidirectional exact and split rollback.
//
// Accepts any DB executor { get(sql, params), all(sql, params), run(sql, params), batch?(ops) }
// so identical logic runs in unit tests (node:sqlite) AND live cloud endpoints.

const USER_ACCOUNT_KINDS = ['main', 'pending', 'locked'];
const SKIP_ADV_SETTING_KEYS = new Set(['bridge.peer_url', 'bridge.secret']);
const SKIP_PUB_KV_KEYS = new Set(['welcome.file_id', 'jobs.last_run']);

const SYSTEM_ACCOUNTS = [
  ['external:tron', 1],
  ['external:bep20', 1],
  ['external:trx', 1],
  ['network:payouts', 1],
  ['platform:revenue', 0],
  ['platform:penalties', 0],
  ['platform:adjust', 1],
];

function str(v, max = 512) {
  return String(v ?? '').slice(0, max);
}

/** Ensure system ledger accounts exist cleanly (`ON CONFLICT (code) DO NOTHING`). */
export async function ensureSystemAccounts(exec) {
  for (const [code, allowNeg] of SYSTEM_ACCOUNTS) {
    await exec.run(
      `INSERT INTO accounts (owner_user_id, kind, code, allow_negative) VALUES (NULL, 'system', :c, :n) ON CONFLICT (code) DO NOTHING`,
      { c: code, n: allowNeg },
    );
  }
}

/** Ensure `main`, `pending`, `locked` ledger accounts exist for one internal user id. */
export async function ensureAccountsForUser(exec, userId) {
  for (const kind of USER_ACCOUNT_KINDS) {
    await exec.run(
      `INSERT INTO accounts (owner_user_id, kind, allow_negative) VALUES (:u, :k, 0) ON CONFLICT DO NOTHING`,
      { u: userId, k: kind },
    );
  }
}

/** Wrap pure DELETE/INSERT sequences so remote executors run them in batched RPC calls. */
async function withBatch(exec, fn) {
  if (!exec.batch) return fn(exec, false);
  const ops = [];
  const qExec = {
    get: exec.get,
    all: exec.all,
    async run(sql, params = {}, opts = {}) {
      ops.push({ sql, params, ignoreError: Boolean(opts.ignoreError) });
      return { rowsAffected: 0, rows: [] };
    },
  };
  const res = await fn(qExec, true);
  await exec.batch(ops);
  return res;
}

async function insertExactRows(exec, table, columns, rows) {
  if (!rows?.length) return 0;
  const colList = columns.map((c) => (c === 'key' ? '"key"' : c)).join(', ');
  const chunkSize = Math.max(1, Math.min(40, Math.floor(800 / columns.length)));
  let count = 0;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const params = {};
    const tuples = [];
    chunk.forEach((r, ri) => {
      const ph = columns.map((c, ci) => {
        const key = `p${ri}_${ci}`;
        params[key] = r[c] === undefined ? null : r[c];
        return `:${key}`;
      });
      tuples.push(`(${ph.join(', ')})`);
    });
    await exec.run(`INSERT INTO ${table} (${colList}) VALUES ${tuples.join(', ')}`, params);
    count += chunk.length;
  }
  return count;
}

// ============================================================================
// 1. Upgrade @RoshaAgencybot pre-merge SQLite schema -> unified schema in-place
// ============================================================================

/**
 * Upgrades @RoshaAgencybot's existing SQLite tables (`users` w/ tg_id PK, `requests`,
 * `campaigns`, `audit_log`) in-place to the unified schema before `tgcloud migrate`.
 * Idempotent: returns `{ upgraded: false }` if `users.id` already exists.
 */
export async function upgradeRoshaAgencySchema(exec) {
  const cols = await exec.all('PRAGMA table_info(users)');
  if (cols.some((c) => c.name === 'id')) {
    return { upgraded: false, snapshot: null };
  }

  const snapshot = {
    users: await exec.all('SELECT * FROM users ORDER BY tg_id'),
    channels: await exec.all('SELECT * FROM channels ORDER BY id').catch(() => []),
    requests: await exec.all('SELECT * FROM requests ORDER BY id').catch(() => []),
    campaigns: await exec.all('SELECT * FROM campaigns ORDER BY id').catch(() => []),
    deposits: await exec.all('SELECT * FROM deposits ORDER BY id').catch(() => []),
    ledger: await exec.all('SELECT * FROM ledger ORDER BY id').catch(() => []),
    settings: await exec.all('SELECT * FROM settings ORDER BY id').catch(() => []),
    audit_log: await exec.all('SELECT * FROM audit_log ORDER BY id').catch(() => []),
  };

  // Rebuild `users` with autoincrement `id` PK while keeping tg_id UNIQUE + preserving data.
  await exec.run('DROP TABLE IF EXISTS users_v2', {});
  await exec.run(
    `CREATE TABLE users_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tg_id INTEGER NOT NULL UNIQUE,
      username TEXT,
      first_name TEXT NOT NULL DEFAULT '',
      last_name TEXT NOT NULL DEFAULT '',
      language_code TEXT,
      referrer_id INTEGER,
      is_banned INTEGER NOT NULL DEFAULT 0,
      publisher_tier TEXT,
      notify INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
      is_founding INTEGER NOT NULL DEFAULT 0,
      source TEXT,
      blocked INTEGER NOT NULL DEFAULT 0
    )`,
    {},
  );
  const tgToId = new Map();
  for (const u of snapshot.users) {
    const ins = await exec.run(
      `INSERT INTO users_v2 (tg_id, username, first_name, is_banned, blocked, source, created_at, last_seen_at)
       VALUES (:t, :u, :f, :ban, :blk, :src, :ca, :ls) RETURNING id`,
      {
        t: Number(u.tg_id),
        u: u.username ?? null,
        f: str(u.first_name, 128),
        ban: Number(u.is_banned) ? 1 : 0,
        blk: Number(u.blocked) ? 1 : 0,
        src: u.source ?? null,
        ca: Number(u.created_at) || 0,
        ls: Number(u.last_seen_at) || 0,
      },
    );
    tgToId.set(Number(u.tg_id), ins.rows?.[0]?.id ?? Number(ins.lastInsertRowid));
  }
  for (const u of snapshot.users) {
    if (!u.referrer_id) continue;
    const childId = tgToId.get(Number(u.tg_id));
    const refId = tgToId.get(Number(u.referrer_id));
    if (childId && refId && childId !== refId) {
      await exec.run('UPDATE users_v2 SET referrer_id = :r WHERE id = :id', { r: refId, id: childId });
    }
  }
  await exec.run('DROP TABLE users', {});
  await exec.run('ALTER TABLE users_v2 RENAME TO users', {});

  // Rebuild `requests` (user_id -> internal users.id + tg_id + net_campaign_id + order_id)
  await exec.run('DROP TABLE IF EXISTS requests_v2', {});
  await exec.run(
    `CREATE TABLE requests_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      tg_id INTEGER NOT NULL,
      ad_type TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      handled_by INTEGER,
      net_campaign_id INTEGER,
      order_id INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
    {},
  );
  for (const r of snapshot.requests) {
    const tgId = Number(r.user_id);
    const uid = tgToId.get(tgId) || 0;
    await exec.run(
      `INSERT INTO requests_v2 (id, user_id, tg_id, ad_type, target, title, category, note, status, handled_by, created_at, updated_at)
       VALUES (:id, :uid, :t, :ad, :tg, :ti, :cat, :n, :st, :hb, :ca, :ua)`,
      {
        id: Number(r.id),
        uid,
        t: tgId,
        ad: str(r.ad_type, 32),
        tg: str(r.target, 256),
        ti: str(r.title, 200),
        cat: str(r.category, 64),
        n: str(r.note, 500),
        st: str(r.status || 'new', 32),
        hb: r.handled_by ?? null,
        ca: Number(r.created_at) || 0,
        ua: Number(r.updated_at) || 0,
      },
    );
  }
  await exec.run('DROP TABLE requests', {});
  await exec.run('ALTER TABLE requests_v2 RENAME TO requests', {});

  // Rebuild `campaigns` (`user_id` -> `advertiser_user_id` + `user_tg_id`)
  await exec.run('DROP TABLE IF EXISTS campaigns_v2', {});
  await exec.run(
    `CREATE TABLE campaigns_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      advertiser_user_id INTEGER NOT NULL,
      ad_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      title TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 0,
      budget INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      user_tg_id INTEGER NOT NULL DEFAULT 0,
      request_id INTEGER,
      note TEXT NOT NULL DEFAULT '',
      unit_price INTEGER NOT NULL DEFAULT 0,
      per INTEGER NOT NULL DEFAULT 1,
      delivered INTEGER NOT NULL DEFAULT 0,
      guarantee INTEGER NOT NULL DEFAULT 0,
      guarantee_days INTEGER NOT NULL DEFAULT 0,
      refills INTEGER NOT NULL DEFAULT 0,
      refill_due INTEGER NOT NULL DEFAULT 0,
      admin_note TEXT NOT NULL DEFAULT '',
      charged INTEGER NOT NULL DEFAULT 0,
      grade TEXT NOT NULL DEFAULT '',
      starts_at INTEGER NOT NULL DEFAULT 0,
      ends_at INTEGER NOT NULL DEFAULT 0,
      meta TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL DEFAULT 0
    )`,
    {},
  );
  for (const c of snapshot.campaigns) {
    const tgId = Number(c.user_id);
    const uid = tgToId.get(tgId) || 0;
    await exec.run(
      `INSERT INTO campaigns_v2 (id, advertiser_user_id, ad_type, status, title, target, quantity, budget, created_at, user_tg_id, note, unit_price, per, delivered, guarantee, guarantee_days, refills, refill_due, admin_note, charged, grade, starts_at, ends_at, meta, updated_at)
       VALUES (:id, :au, :ad, :st, :ti, :tg, :qty, :bud, :ca, :ut, :note, :up, :per, :deliv, :gua, :gd, :ref, :rd, :an, :chg, :gr, :sa, :ea, :meta, :ua)`,
      {
        id: Number(c.id),
        au: uid,
        ad: str(c.ad_type, 32),
        st: str(c.status || 'done', 32),
        ti: str(c.title || c.target || `#${c.id}`, 200),
        tg: str(c.target, 256),
        qty: Number(c.quantity || 0),
        bud: Number(c.budget || 0),
        ca: Number(c.created_at) || 0,
        ut: tgId,
        note: str(c.note, 500),
        up: Number(c.unit_price || 0),
        per: Number(c.per || 1),
        deliv: Number(c.delivered || 0),
        gua: Number(c.guarantee) ? 1 : 0,
        gd: Number(c.guarantee_days || 0),
        ref: Number(c.refills || 0),
        rd: Number(c.refill_due || 0),
        an: str(c.admin_note, 300),
        chg: Number(c.charged || 0),
        gr: str(c.grade, 16),
        sa: Number(c.starts_at || 0),
        ea: Number(c.ends_at || 0),
        meta: str(c.meta || '{}', 4000),
        ua: Number(c.updated_at || 0),
      },
    );
  }
  await exec.run('DROP TABLE campaigns', {});
  await exec.run('ALTER TABLE campaigns_v2 RENAME TO campaigns', {});

  // Rebuild `audit_log` (`actor` -> `actor_tg_id`)
  await exec.run('DROP TABLE IF EXISTS audit_log_v2', {});
  await exec.run(
    `CREATE TABLE audit_log_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_tg_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      before TEXT,
      after TEXT,
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
    {},
  );
  for (const a of snapshot.audit_log) {
    await exec.run(
      `INSERT INTO audit_log_v2 (id, actor_tg_id, action, target, before, after, reason, created_at)
       VALUES (:id, :act, :ac, :tg, :bef, :aft, :rsn, :ca)`,
      {
        id: Number(a.id),
        act: Number(a.actor),
        ac: str(a.action, 64),
        tg: str(a.target, 128),
        bef: a.before ?? null,
        aft: a.after ?? null,
        rsn: str(a.reason, 300),
        ca: Number(a.created_at) || 0,
      },
    );
  }
  await exec.run('DROP TABLE audit_log', {});
  await exec.run('ALTER TABLE audit_log_v2 RENAME TO audit_log', {});

  // Harmonize bridge_events & sessions default definitions to match unified schema.js cleanly
  const sessRows = await exec.all('SELECT * FROM sessions').catch(() => []);
  await exec.run('DROP TABLE IF EXISTS bridge_events', {});
  await exec.run('CREATE TABLE bridge_events (event_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT (unixepoch()))', {});
  await exec.run('DROP TABLE IF EXISTS sessions', {});
  await exec.run('CREATE TABLE sessions (tg_id INTEGER PRIMARY KEY, state TEXT, data TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))', {});
  for (const sr of sessRows) {
    await exec.run('INSERT INTO sessions (tg_id, state, data, updated_at) VALUES (:t, :s, :d, :u)', {
      t: Number(sr.tg_id),
      s: sr.state ?? null,
      d: sr.data ?? null,
      u: Number(sr.updated_at) || 0,
    });
  }

  // Drop old tables whose data has been captured into snapshot (and obsolete probe/checks).
  // After `tgcloud migrate --yes` creates the unified tables (`adv_channels`, `adv_deposits`,
  // `setting_values`, `admins`, `accounts`, `ledger_*`), `populateUpgradedAdvertiserExtras` moves them in cleanly.
  for (const t of ['channels', 'deposits', 'settings', 'ledger', 'probe', 'checks']) {
    await exec.run(`DROP TABLE IF EXISTS ${t}`, {});
  }

  return { upgraded: true, snapshot };
}

/**
 * Populate unified tables (`admins`, `accounts`, `adv_channels`, `adv_deposits`, `setting_values`,
 * `ledger_*`) from the pre-upgrade `@RoshaAgencybot` snapshot after `tgcloud migrate` creates them.
 */
export async function populateUpgradedAdvertiserExtras(advData, exec, { ownerTgId = 814256165 } = {}) {
  const out = { admins: 0, accounts: 0, advChannels: 0, advDeposits: 0, settings: 0, ledger: 0 };
  await ensureSystemAccounts(exec);

  const users = await exec.all('SELECT id, tg_id FROM users');
  const tgToId = new Map(users.map((u) => [Number(u.tg_id), Number(u.id)]));
  for (const u of users) {
    await ensureAccountsForUser(exec, Number(u.id));
    out.accounts++;
  }

  for (const u of advData.users || []) {
    const tgId = Number(u.tg_id);
    if (!Number(u.is_admin) || tgId === Number(ownerTgId)) continue;
    const res = await exec.run(
      `INSERT INTO admins (tg_id, username, first_name, last_name, added_by, created_at)
       VALUES (:t, :u, :f, '', :by, :ca) ON CONFLICT (tg_id) DO NOTHING`,
      { t: tgId, u: u.username ?? null, f: str(u.first_name, 128), by: Number(ownerTgId), ca: Number(u.created_at) || 0 },
    );
    if (res.rowsAffected) out.admins++;
  }

  for (const ch of advData.channels || []) {
    const tgId = Number(ch.user_id);
    const uid = tgToId.get(tgId);
    if (!uid) continue;
    const res = await exec.run(
      `INSERT INTO adv_channels (id, user_id, tg_id, username, title, chat_id, created_at)
       VALUES (:id, :u, :t, :un, :ti, :cid, :ca) ON CONFLICT (tg_id, username) DO NOTHING`,
      {
        id: Number(ch.id),
        u: uid,
        t: tgId,
        un: str(ch.username, 64).replace(/^@/, '').toLowerCase(),
        ti: str(ch.title, 128),
        cid: ch.chat_id ?? null,
        ca: Number(ch.created_at) || 0,
      },
    );
    if (res.rowsAffected) out.advChannels++;
  }

  for (const d of advData.deposits || []) {
    const tgId = Number(d.user_id);
    const uid = tgToId.get(tgId) || 0;
    const res = await exec.run(
      `INSERT INTO adv_deposits (user_id, tg_id, network, amount, txid, status, note, reviewed_by, created_at, updated_at)
       VALUES (:u, :t, :net, :amt, :txid, :st, :note, :rb, :ca, :ua) ON CONFLICT (txid) DO NOTHING`,
      {
        u: uid,
        t: tgId,
        net: str(d.network, 16),
        amt: Number(d.amount || 0),
        txid: str(d.txid, 128),
        st: str(d.status || 'pending', 16),
        note: str(d.note, 300),
        rb: d.reviewed_by ?? null,
        ca: Number(d.created_at) || 0,
        ua: Number(d.updated_at) || 0,
      },
    );
    if (res.rowsAffected) out.advDeposits++;
  }

  for (const s of advData.settings || []) {
    if (SKIP_ADV_SETTING_KEYS.has(s.key)) continue;
    const res = await exec.run(
      `INSERT INTO setting_values (scope, scope_id, "key", value, updated_by, updated_at)
       VALUES (:sc, :sid, :k, :v, :ub, :ua) ON CONFLICT (scope, scope_id, "key") DO NOTHING`,
      {
        sc: str(s.scope, 16),
        sid: str(s.scope_id || '', 64),
        k: str(s.key, 64),
        v: typeof s.value === 'string' ? s.value : JSON.stringify(s.value),
        ub: s.updated_by ?? null,
        ua: Number(s.updated_at) || 0,
      },
    );
    if (res.rowsAffected) out.settings++;
  }

  const advLedger = advData.ledger || [];
  if (advLedger.length) {
    await exec.run(
      `INSERT INTO accounts (owner_user_id, kind, code, allow_negative) VALUES (NULL, 'system', 'external:migrated', 1) ON CONFLICT (code) DO NOTHING`,
      {},
    );
    const extMigrated = await exec.get(`SELECT id FROM accounts WHERE owner_user_id IS NULL AND code = 'external:migrated'`, {});
    for (const l of advLedger) {
      const m = /^(main|locked):(\d+)$/.exec(String(l.account || l.acct || ''));
      const delta = Math.trunc(Number(l.amount ?? l.delta) || 0);
      if (!m || !delta) continue;
      const [, kind, tgStr] = m;
      const uid = tgToId.get(Number(tgStr));
      if (!uid) continue;
      const txIns = await exec.run(
        `INSERT INTO ledger_txs (kind, idempotency_key, status, description, meta, created_at)
         VALUES (:kind, :k, 'pending', :desc, :meta, :ca) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        {
          kind: str(l.kind || 'adjust', 32),
          k: `adv-mig:${l.id}`,
          desc: str(l.memo || `انتقال دفتر کل (#${l.id})`, 200),
          meta: JSON.stringify({ migrated_ledger_id: l.id }),
          ca: Number(l.created_at) || 0,
        },
      );
      if (!txIns.rows?.length) continue;
      const txId = txIns.rows[0].id;
      const userAcc = await exec.get('SELECT id FROM accounts WHERE owner_user_id = :u AND kind = :k', { u: uid, k: kind });
      await exec.run('INSERT INTO ledger_entries (tx_id, account_id, amount) VALUES (:tx, :a, :amt)', { tx: txId, a: extMigrated.id, amt: -delta });
      await exec.run('INSERT INTO ledger_entries (tx_id, account_id, amount) VALUES (:tx, :a, :amt)', { tx: txId, a: userAcc.id, amt: delta });
      await exec.run(`UPDATE ledger_txs SET status = 'posted' WHERE id = :id`, { id: txId });
      out.ledger++;
    }
  }
  return out;
}

// ============================================================================
// 2. Merge @AdsRoshabot (Publisher) data -> Unified @RoshaAgencybot DB
// ============================================================================

/**
 * Idempotently merge @AdsRoshabot publisher DB data into the unified @RoshaAgencybot DB.
 * Preserves existing advertiser users/requests/channels, remaps `users.id`, `media.id`,
 * `net_campaigns.id`, `accounts.id`, `ledger_txs.id`, and skips bot-specific `kv.welcome.file_id`.
 */
export async function mergePublisherIntoAdvertiser(pubData, advExec, { ownerTgId = 814256165 } = {}) {
  const summary = {
    usersInserted: 0,
    usersUpdated: 0,
    referrersLinked: 0,
    adminsMerged: 0,
    accountsMapped: 0,
    mediaMerged: 0,
    netCampaignsMerged: 0,
    joinsMerged: 0,
    inviteLinksMerged: 0,
    placementsMerged: 0,
    paymentRequestsMerged: 0,
    ledgerTxsMerged: 0,
    settingsMerged: 0,
    kvMerged: 0,
    broadcastsMerged: 0,
    outboxMerged: 0,
    auditMerged: 0,
    bridgeLogMerged: 0,
  };

  await ensureSystemAccounts(advExec);

  const pubUsers = pubData.users || [];
  const pubIdToTg = new Map();
  const userIdMap = new Map(); // pub users.id -> target users.id

  // 1. Users
  for (const pu of pubUsers) {
    const tgId = Number(pu.tg_id);
    pubIdToTg.set(Number(pu.id), tgId);
    const existing = await advExec.get('SELECT * FROM users WHERE tg_id = :t', { t: tgId });
    let targetId;
    if (!existing) {
      const ins = await advExec.run(
        `INSERT INTO users (tg_id, username, first_name, last_name, language_code, is_banned, publisher_tier, notify, created_at, last_seen_at, is_founding, source, blocked)
         VALUES (:t, :u, :f, :l, :lang, :ban, :tier, :noti, :ca, :ls, :fnd, :src, :blk) RETURNING id`,
        {
          t: tgId,
          u: pu.username ?? null,
          f: str(pu.first_name, 128),
          l: str(pu.last_name, 128),
          lang: pu.language_code ?? null,
          ban: Number(pu.is_banned) ? 1 : 0,
          tier: pu.publisher_tier ?? null,
          noti: pu.notify === undefined ? 1 : Number(pu.notify) ? 1 : 0,
          ca: Number(pu.created_at) || 0,
          ls: Number(pu.last_seen_at) || 0,
          fnd: Number(pu.is_founding) ? 1 : 0,
          src: pu.source ?? null,
          blk: Number(pu.blocked) ? 1 : 0,
        },
      );
      targetId = ins.rows?.[0]?.id ?? Number(ins.lastInsertRowid);
      summary.usersInserted++;
    } else {
      targetId = Number(existing.id);
      await advExec.run(
        `UPDATE users SET
           username = COALESCE(:u, username),
           first_name = CASE WHEN :f <> '' THEN :f ELSE first_name END,
           last_name = CASE WHEN last_name <> '' THEN last_name ELSE :l END,
           language_code = COALESCE(language_code, :lang),
           is_banned = CASE WHEN is_banned = 1 OR :ban = 1 THEN 1 ELSE 0 END,
           publisher_tier = COALESCE(publisher_tier, :tier),
           notify = :noti,
           created_at = CASE WHEN created_at = 0 OR (:ca > 0 AND :ca < created_at) THEN :ca ELSE created_at END,
           last_seen_at = CASE WHEN :ls > last_seen_at THEN :ls ELSE last_seen_at END,
           is_founding = CASE WHEN is_founding = 1 OR :fnd = 1 THEN 1 ELSE 0 END,
           source = COALESCE(source, :src)
         WHERE id = :id`,
        {
          id: targetId,
          u: pu.username ?? null,
          f: str(pu.first_name, 128),
          l: str(pu.last_name, 128),
          lang: pu.language_code ?? null,
          ban: Number(pu.is_banned) ? 1 : 0,
          tier: pu.publisher_tier ?? null,
          noti: pu.notify === undefined ? Number(existing.notify ?? 1) : Number(pu.notify) ? 1 : 0,
          ca: Number(pu.created_at) || 0,
          ls: Number(pu.last_seen_at) || 0,
          fnd: Number(pu.is_founding) ? 1 : 0,
          src: pu.source ?? null,
        },
      );
      summary.usersUpdated++;
    }
    userIdMap.set(Number(pu.id), targetId);
    await ensureAccountsForUser(advExec, targetId);
  }

  // Resolve pub referrers (`pub.users.referrer_id` is internal pub users.id -> tg_id -> target users.id)
  for (const pu of pubUsers) {
    if (pu.referrer_id == null) continue;
    const childId = userIdMap.get(Number(pu.id));
    const refId = userIdMap.get(Number(pu.referrer_id));
    if (childId && refId && childId !== refId) {
      const res = await advExec.run('UPDATE users SET referrer_id = :r WHERE id = :id AND referrer_id IS NULL', { r: refId, id: childId });
      if (res.rowsAffected) summary.referrersLinked++;
    }
  }

  // 2. Admins
  for (const a of pubData.admins || []) {
    if (Number(a.tg_id) === Number(ownerTgId)) continue;
    const res = await advExec.run(
      `INSERT INTO admins (tg_id, username, first_name, last_name, added_by, created_at)
       VALUES (:t, :u, :f, :l, :by, :ca) ON CONFLICT (tg_id) DO NOTHING`,
      {
        t: Number(a.tg_id),
        u: a.username ?? null,
        f: str(a.first_name, 128),
        l: str(a.last_name, 128),
        by: Number(a.added_by || ownerTgId),
        ca: Number(a.created_at) || 0,
      },
    );
    if (res.rowsAffected) summary.adminsMerged++;
  }

  // 3. Account ID mapping (`pub accounts.id -> target accounts.id`)
  const accountIdMap = new Map();
  for (const acc of pubData.accounts || []) {
    let targetAcc = null;
    if (acc.owner_user_id == null && acc.code) {
      await advExec.run(
        `INSERT INTO accounts (owner_user_id, kind, code, allow_negative, currency)
         VALUES (NULL, :k, :c, :an, :cur) ON CONFLICT (code) DO NOTHING`,
        { k: acc.kind || 'system', c: acc.code, an: Number(acc.allow_negative) ? 1 : 0, cur: acc.currency || 'USDT' },
      );
      targetAcc = await advExec.get('SELECT id FROM accounts WHERE owner_user_id IS NULL AND code = :c', { c: acc.code });
    } else if (acc.owner_user_id != null) {
      const targetUid = userIdMap.get(Number(acc.owner_user_id));
      if (targetUid) {
        await advExec.run(
          `INSERT INTO accounts (owner_user_id, kind, allow_negative, currency)
           VALUES (:u, :k, :an, :cur) ON CONFLICT DO NOTHING`,
          { u: targetUid, k: acc.kind, an: Number(acc.allow_negative) ? 1 : 0, cur: acc.currency || 'USDT' },
        );
        targetAcc = await advExec.get('SELECT id FROM accounts WHERE owner_user_id = :u AND kind = :k', { u: targetUid, k: acc.kind });
      }
    }
    if (targetAcc) {
      accountIdMap.set(Number(acc.id), Number(targetAcc.id));
      summary.accountsMapped++;
    }
  }

  // 4. Ledger txs + entries
  const txIdMap = new Map();
  for (const tx of pubData.ledger_txs || []) {
    let targetTx = await advExec.get('SELECT id FROM ledger_txs WHERE idempotency_key = :k', { k: tx.idempotency_key });
    if (!targetTx) {
      const idFree = !(await advExec.get('SELECT id FROM ledger_txs WHERE id = :id', { id: Number(tx.id) }));
      const byUid = tx.created_by_user_id != null ? (userIdMap.get(Number(tx.created_by_user_id)) ?? null) : null;
      const ins = await advExec.run(
        `INSERT INTO ledger_txs (${idFree ? 'id, ' : ''}kind, idempotency_key, status, description, created_by_user_id, meta, created_at)
         VALUES (${idFree ? ':id, ' : ''}:k, :ikey, :st, :desc, :by, :meta, :ca) RETURNING id`,
        {
          ...(idFree ? { id: Number(tx.id) } : {}),
          k: tx.kind,
          ikey: tx.idempotency_key,
          st: tx.status,
          desc: tx.description || '',
          by: byUid,
          meta: typeof tx.meta === 'string' ? tx.meta : JSON.stringify(tx.meta ?? null),
          ca: Number(tx.created_at) || 0,
        },
      );
      targetTx = { id: ins.rows?.[0]?.id ?? Number(ins.lastInsertRowid) };
      summary.ledgerTxsMerged++;
    }
    txIdMap.set(Number(tx.id), Number(targetTx.id));
  }
  for (const e of pubData.ledger_entries || []) {
    const tTx = txIdMap.get(Number(e.tx_id));
    const tAcc = accountIdMap.get(Number(e.account_id));
    if (tTx && tAcc) {
      await advExec.run(
        `INSERT INTO ledger_entries (tx_id, account_id, amount) VALUES (:tx, :a, :amt) ON CONFLICT (tx_id, account_id) DO NOTHING`,
        { tx: tTx, a: tAcc, amt: Number(e.amount) },
      );
    }
  }

  // 5. Media (channels, bots, proxies — preserve api_key & id when unoccupied!)
  const mediaIdMap = new Map();
  for (const m of pubData.media || []) {
    const ownerId = userIdMap.get(Number(m.owner_user_id)) ?? Number(m.owner_user_id);
    let existing = m.chat_id != null ? await advExec.get('SELECT id FROM media WHERE chat_id = :c', { c: Number(m.chat_id) }) : null;
    if (!existing && m.username) {
      existing = await advExec.get(
        `SELECT id FROM media WHERE kind = :k AND lower(username) = :u AND owner_user_id = :o`,
        { k: m.kind, u: String(m.username).toLowerCase(), o: ownerId },
      );
    }
    if (!existing) {
      const idFree = !(await advExec.get('SELECT id FROM media WHERE id = :id', { id: Number(m.id) }));
      const ins = await advExec.run(
        `INSERT INTO media (${idFree ? 'id, ' : ''}owner_user_id, kind, chat_id, username, title, category, members, declared_users, api_key, status, reject_reason, approved_at, created_at)
         VALUES (${idFree ? ':id, ' : ''}:o, :k, :cid, :un, :ti, :cat, :mem, :du, :ak, :st, :rr, :aa, :ca) RETURNING id`,
        {
          ...(idFree ? { id: Number(m.id) } : {}),
          o: ownerId,
          k: m.kind,
          cid: m.chat_id ?? null,
          un: m.username ?? null,
          ti: str(m.title, 200),
          cat: str(m.category, 64),
          mem: Number(m.members || 0),
          du: Number(m.declared_users || 0),
          ak: m.api_key ?? null,
          st: m.status || 'pending',
          rr: str(m.reject_reason, 300),
          aa: m.approved_at ?? null,
          ca: Number(m.created_at) || 0,
        },
      );
      existing = { id: ins.rows?.[0]?.id ?? Number(ins.lastInsertRowid) };
      summary.mediaMerged++;
    }
    mediaIdMap.set(Number(m.id), Number(existing.id));
  }

  // 6. net_campaigns + invite_links + joins + placements
  const netCampIdMap = new Map();
  for (const nc of pubData.net_campaigns || []) {
    let existing = nc.ext_id != null ? await advExec.get('SELECT id FROM net_campaigns WHERE ext_id = :e', { e: Number(nc.ext_id) }) : null;
    if (!existing) {
      existing = await advExec.get(
        `SELECT id FROM net_campaigns WHERE ad_type = :ad AND chat_id = :cid AND title = :ti AND created_at = :ca`,
        { ad: nc.ad_type, cid: Number(nc.chat_id), ti: nc.title || '', ca: Number(nc.created_at) || 0 },
      );
    }
    if (!existing) {
      const idFree = !(await advExec.get('SELECT id FROM net_campaigns WHERE id = :id', { id: Number(nc.id) }));
      const ins = await advExec.run(
        `INSERT INTO net_campaigns (${idFree ? 'id, ' : ''}ext_id, ad_type, chat_id, username, title, unit_price, quota, delivered, status, created_by, grade, starts_at, ends_at, meta, rotated, request_id, created_at, updated_at)
         VALUES (${idFree ? ':id, ' : ''}:ext, :ad, :cid, :un, :ti, :up, :q, :d, :st, :cb, :gr, :sa, :ea, :meta, :rot, :rid, :ca, :ua) RETURNING id`,
        {
          ...(idFree ? { id: Number(nc.id) } : {}),
          ext: nc.ext_id ?? null,
          ad: nc.ad_type || 'member',
          cid: Number(nc.chat_id),
          un: nc.username ?? null,
          ti: str(nc.title, 256),
          up: Number(nc.unit_price || 0),
          q: Number(nc.quota || 0),
          d: Number(nc.delivered || 0),
          st: nc.status || 'running',
          cb: nc.created_by ?? null,
          gr: nc.grade ?? null,
          sa: nc.starts_at ?? null,
          ea: nc.ends_at ?? null,
          meta: typeof nc.meta === 'string' ? nc.meta : JSON.stringify(nc.meta ?? {}),
          rot: Number(nc.rotated) ? 1 : 0,
          rid: nc.request_id ?? null,
          ca: Number(nc.created_at) || 0,
          ua: Number(nc.updated_at) || 0,
        },
      );
      existing = { id: ins.rows?.[0]?.id ?? Number(ins.lastInsertRowid) };
      summary.netCampaignsMerged++;
    }
    netCampIdMap.set(Number(nc.id), Number(existing.id));
  }

  for (const il of pubData.invite_links || []) {
    const cid = netCampIdMap.get(Number(il.campaign_id)) ?? Number(il.campaign_id);
    const mid = mediaIdMap.get(Number(il.media_id)) ?? Number(il.media_id);
    const res = await advExec.run(
      `INSERT INTO invite_links (campaign_id, media_id, link, created_at) VALUES (:c, :m, :l, :ca) ON CONFLICT (campaign_id, media_id) DO NOTHING`,
      { c: cid, m: mid, l: il.link, ca: Number(il.created_at) || 0 },
    );
    if (res.rowsAffected) summary.inviteLinksMerged++;
  }

  for (const j of pubData.joins || []) {
    const cid = netCampIdMap.get(Number(j.campaign_id)) ?? Number(j.campaign_id);
    const mid = mediaIdMap.get(Number(j.media_id)) ?? Number(j.media_id);
    const puid = userIdMap.get(Number(j.publisher_user_id)) ?? Number(j.publisher_user_id);
    const res = await advExec.run(
      `INSERT INTO joins (campaign_id, chat_id, user_tg_id, media_id, publisher_user_id, via, amount, status, released, held_until, next_check_at, checks_done, joined_at, left_at)
       VALUES (:c, :chat, :utg, :m, :puid, :via, :amt, :st, :rel, :held, :next, :cd, :ja, :la) ON CONFLICT (campaign_id, user_tg_id) DO NOTHING`,
      {
        c: cid,
        chat: Number(j.chat_id),
        utg: Number(j.user_tg_id),
        m: mid,
        puid,
        via: j.via || 'link',
        amt: Number(j.amount || 0),
        st: j.status || 'active',
        rel: Number(j.released) ? 1 : 0,
        held: Number(j.held_until || 0),
        next: j.next_check_at ?? null,
        cd: Number(j.checks_done || 0),
        ja: Number(j.joined_at) || 0,
        la: j.left_at ?? null,
      },
    );
    if (res.rowsAffected) summary.joinsMerged++;
  }

  for (const p of pubData.placements || []) {
    const cid = netCampIdMap.get(Number(p.campaign_id)) ?? Number(p.campaign_id);
    const mid = mediaIdMap.get(Number(p.media_id)) ?? Number(p.media_id);
    const puid = userIdMap.get(Number(p.publisher_user_id)) ?? Number(p.publisher_user_id);
    const res = await advExec.run(
      `INSERT INTO placements (campaign_id, media_id, publisher_user_id, chat_id, status, message_id, posted_at, estimate, views, amount, reminded, note, created_at)
       VALUES (:c, :m, :puid, :chat, :st, :msg, :pa, :est, :v, :amt, :rem, :n, :ca) ON CONFLICT (campaign_id, media_id) DO NOTHING`,
      {
        c: cid,
        m: mid,
        puid,
        chat: p.chat_id ?? null,
        st: p.status || 'reserved',
        msg: p.message_id ?? null,
        pa: p.posted_at ?? null,
        est: Number(p.estimate || 0),
        v: Number(p.views || 0),
        amt: Number(p.amount || 0),
        rem: Number(p.reminded) ? 1 : 0,
        n: str(p.note, 300),
        ca: Number(p.created_at) || 0,
      },
    );
    if (res.rowsAffected) summary.placementsMerged++;
  }

  // 7. Publisher payment_requests (deposit / withdraw)
  for (const pr of pubData.payment_requests || []) {
    const uid = userIdMap.get(Number(pr.user_id)) ?? Number(pr.user_id);
    const exists = await advExec.get(
      `SELECT id FROM payment_requests WHERE tg_id = :t AND kind = :k AND network = :n AND amount = :a AND created_at = :ca`,
      { t: Number(pr.tg_id), k: pr.kind, n: pr.network, a: Number(pr.amount), ca: Number(pr.created_at) || 0 },
    );
    if (exists) continue;
    await advExec.run(
      `INSERT INTO payment_requests (user_id, tg_id, kind, network, amount, fee, address, txid, status, hold_tx_id, settle_tx_id, decided_by, decided_at, note, created_at)
       VALUES (:u, :t, :k, :n, :a, :f, :addr, :tx, :st, :htx, :stx, :db, :da, :note, :ca)`,
      {
        u: uid,
        t: Number(pr.tg_id),
        k: pr.kind,
        n: pr.network,
        a: Number(pr.amount),
        f: Number(pr.fee || 0),
        addr: pr.address ?? null,
        tx: pr.txid ?? null,
        st: pr.status || 'pending',
        htx: pr.hold_tx_id != null ? (txIdMap.get(Number(pr.hold_tx_id)) ?? null) : null,
        stx: pr.settle_tx_id != null ? (txIdMap.get(Number(pr.settle_tx_id)) ?? null) : null,
        db: pr.decided_by ?? null,
        da: pr.decided_at ?? null,
        note: str(pr.note, 300),
        ca: Number(pr.created_at) || 0,
      },
    );
    summary.paymentRequestsMerged++;
  }

  // 8. Setting values (non-destructive: advertiser overrides stay, missing publisher settings added)
  for (const sv of pubData.setting_values || []) {
    const res = await advExec.run(
      `INSERT INTO setting_values (scope, scope_id, "key", value, updated_by, updated_at)
       VALUES (:sc, :sid, :k, :v, :ub, :ua) ON CONFLICT (scope, scope_id, "key") DO NOTHING`,
      {
        sc: sv.scope,
        sid: sv.scope_id || '',
        k: sv.key,
        v: typeof sv.value === 'string' ? sv.value : JSON.stringify(sv.value),
        ub: sv.updated_by ?? null,
        ua: Number(sv.updated_at) || 0,
      },
    );
    if (res.rowsAffected) summary.settingsMerged++;
  }

  // 9. KV (skip Telegram bot-specific file_ids like `welcome.file_id`)
  for (const row of pubData.kv || []) {
    if (SKIP_PUB_KV_KEYS.has(row.key)) continue;
    const res = await advExec.run(
      `INSERT INTO kv (key, value, updated_at) VALUES (:k, :v, :ua) ON CONFLICT (key) DO NOTHING`,
      { k: row.key, v: row.value || '', ua: Number(row.updated_at) || 0 },
    );
    if (res.rowsAffected) summary.kvMerged++;
  }

  // 10. Audit log + bridge_log (deduplicated)
  for (const a of pubData.audit_log || []) {
    const exists = await advExec.get(
      `SELECT id FROM audit_log WHERE actor_tg_id = :act AND action = :ac AND target = :tg AND created_at = :ca`,
      { act: Number(a.actor_tg_id), ac: str(a.action, 64), tg: str(a.target, 128), ca: Number(a.created_at) || 0 },
    );
    if (exists) continue;
    await advExec.run(
      `INSERT INTO audit_log (actor_tg_id, action, target, before, after, reason, created_at)
       VALUES (:act, :ac, :tg, :bef, :aft, :rsn, :ca)`,
      {
        act: Number(a.actor_tg_id),
        ac: str(a.action, 64),
        tg: str(a.target, 128),
        bef: a.before ?? null,
        aft: a.after ?? null,
        rsn: str(a.reason, 300),
        ca: Number(a.created_at) || 0,
      },
    );
    summary.auditMerged++;
  }

  for (const b of pubData.bridge_log || []) {
    const exists = await advExec.get(
      `SELECT id FROM bridge_log WHERE dir = :d AND path = :p AND result = :r AND created_at = :ca`,
      { d: b.dir, p: b.path || '', r: b.result || '', ca: Number(b.created_at) || 0 },
    );
    if (exists) continue;
    await advExec.run(
      `INSERT INTO bridge_log (dir, path, result, created_at) VALUES (:d, :p, :r, :ca)`,
      { d: b.dir, p: b.path || '', r: b.result || '', ca: Number(b.created_at) || 0 },
    );
    summary.bridgeLogMerged++;
  }

  return summary;
}

// ============================================================================
// 3. Rollback & Split Extraction (Exact + Preserving Post-Merge Data)
// ============================================================================

/**
 * Drop all non-system SQLite tables and recreate the exact pre-merge DDL + indexes
 * from a snapshot (`backup.db.tables` & `backup.db.indexes`).
 */
async function resetSchemaFromBackupDdl(exec, tables, indexes) {
  const current = await exec.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`);
  for (const t of current) {
    await exec.run(`DROP TABLE IF EXISTS "${t.name.replace(/"/g, '""')}"`, {});
  }
  for (const t of tables || []) {
    if (t.sql) await exec.run(t.sql, {});
  }
  for (const idx of indexes || []) {
    if (idx.sql) await exec.run(idx.sql, {});
  }
}

/**
 * Restore all advertiser-bot tables on @RoshaAgencybot from a snapshot (`advBackup.db.data`
 * or split-extracted data). If `tables`/`indexes` DDL is provided and unified tables exist,
 * rebuilds exact pre-merge SQLite DDL first so rollback works cleanly after schema unification!
 */
export async function restoreAdvertiserData(advData, advExec, { tables = null, indexes = null } = {}) {
  return withBatch(advExec, async (exec) => {
    if (tables?.length) {
      await resetSchemaFromBackupDdl(exec, tables, indexes);
    } else {
      const order = ['sessions', 'bridge_events', 'bridge_log', 'audit_log', 'ledger', 'deposits', 'campaigns', 'requests', 'channels', 'settings', 'users'];
      for (const t of order) await exec.run(`DELETE FROM ${t}`, {});
    }

    const counts = {};
    counts.users = await insertExactRows(exec, 'users', ['tg_id', 'username', 'first_name', 'referrer_id', 'is_banned', 'is_admin', 'blocked', 'created_at', 'last_seen_at', 'source'], advData.users);
    counts.settings = await insertExactRows(exec, 'settings', ['scope', 'scope_id', 'key', 'value', 'updated_at', 'updated_by'], advData.settings);
    counts.channels = await insertExactRows(exec, 'channels', ['id', 'user_id', 'username', 'title', 'chat_id', 'created_at'], advData.channels);
    counts.requests = await insertExactRows(exec, 'requests', ['id', 'user_id', 'ad_type', 'target', 'title', 'category', 'note', 'status', 'handled_by', 'created_at', 'updated_at'], advData.requests);
    counts.campaigns = await insertExactRows(exec, 'campaigns', ['id', 'user_id', 'ad_type', 'target', 'title', 'quantity', 'unit_price', 'per', 'delivered', 'budget', 'charged', 'guarantee', 'guarantee_days', 'refills', 'refill_due', 'status', 'note', 'admin_note', 'grade', 'starts_at', 'ends_at', 'meta', 'created_at', 'updated_at'], advData.campaigns);
    counts.deposits = await insertExactRows(exec, 'deposits', ['id', 'user_id', 'network', 'amount', 'txid', 'status', 'note', 'reviewed_by', 'created_at', 'updated_at'], advData.deposits);
    counts.ledger = await insertExactRows(exec, 'ledger', ['id', 'tx_key', 'acct', 'kind', 'delta', 'balance', 'ref_type', 'ref_id', 'memo', 'actor', 'created_at'], advData.ledger);
    counts.audit_log = await insertExactRows(exec, 'audit_log', ['id', 'actor', 'action', 'target', 'before', 'after', 'reason', 'created_at'], advData.audit_log);
    counts.bridge_log = await insertExactRows(exec, 'bridge_log', ['id', 'dir', 'path', 'result', 'created_at'], advData.bridge_log);
    counts.bridge_events = await insertExactRows(exec, 'bridge_events', ['event_id', 'created_at'], advData.bridge_events);
    counts.sessions = await insertExactRows(exec, 'sessions', ['tg_id', 'state', 'data', 'updated_at'], advData.sessions);
    return counts;
  });
}

/**
 * Restore publisher-bot tables on @AdsRoshabot from a snapshot or split extraction.
 * Uses exact DDL reset when `tables` is passed so any extra unified tables are removed cleanly.
 */
export async function rollbackPublisherExact(pubBackupData, pubExec, { tables = null, indexes = null } = {}) {
  return withBatch(pubExec, async (exec, batched) => {
    const restoreOrder = [
      ['processed_updates', ['update_id', 'created_at']],
      ['sessions', ['tg_id', 'state', 'data', 'updated_at']],
      ['bridge_log', ['id', 'dir', 'path', 'result', 'created_at']],
      ['broadcasts', ['id', 'admin_tg_id', 'from_chat_id', 'message_id', 'cursor', 'total', 'sent', 'failed', 'status', 'created_at', 'updated_at']],
      ['audit_log', ['id', 'actor_tg_id', 'action', 'target', 'before', 'after', 'reason', 'created_at']],
      ['outbox', ['id', 'path', 'payload', 'attempts', 'last_error', 'next_try_at', 'sent_at', 'created_at']],
      ['placements', ['id', 'campaign_id', 'media_id', 'publisher_user_id', 'chat_id', 'status', 'message_id', 'posted_at', 'estimate', 'views', 'amount', 'reminded', 'note', 'created_at']],
      ['invite_links', ['id', 'campaign_id', 'media_id', 'link', 'created_at']],
      ['joins', ['id', 'campaign_id', 'chat_id', 'user_tg_id', 'media_id', 'publisher_user_id', 'via', 'amount', 'status', 'released', 'held_until', 'next_check_at', 'checks_done', 'joined_at', 'left_at']],
      ['net_campaigns', ['id', 'ext_id', 'ad_type', 'chat_id', 'username', 'title', 'unit_price', 'quota', 'delivered', 'status', 'created_by', 'grade', 'starts_at', 'ends_at', 'meta', 'rotated', 'created_at', 'updated_at']],
      ['payment_requests', ['id', 'user_id', 'tg_id', 'kind', 'network', 'amount', 'fee', 'address', 'txid', 'status', 'hold_tx_id', 'settle_tx_id', 'decided_by', 'decided_at', 'note', 'created_at']],
      ['ledger_entries', ['id', 'tx_id', 'account_id', 'amount']],
      ['ledger_txs', ['id', 'kind', 'idempotency_key', 'status', 'description', 'created_by_user_id', 'meta', 'created_at']],
      ['accounts', ['id', 'owner_user_id', 'kind', 'code', 'allow_negative', 'currency']],
      ['media', ['id', 'owner_user_id', 'kind', 'chat_id', 'username', 'title', 'category', 'members', 'declared_users', 'api_key', 'status', 'reject_reason', 'approved_at', 'created_at']],
      ['campaigns', ['id', 'advertiser_user_id', 'ad_type', 'status', 'title', 'target', 'quantity', 'budget', 'created_at']],
      ['admins', ['tg_id', 'username', 'first_name', 'last_name', 'added_by', 'created_at']],
      ['setting_values', ['id', 'scope', 'scope_id', 'key', 'value', 'updated_by', 'updated_at']],
      ['kv', ['key', 'value', 'updated_at']],
      ['users', ['id', 'tg_id', 'username', 'first_name', 'last_name', 'language_code', 'referrer_id', 'is_banned', 'publisher_tier', 'notify', 'created_at', 'last_seen_at', 'is_founding', 'source']],
    ];
    if (tables?.length) {
      await resetSchemaFromBackupDdl(exec, tables, indexes);
    } else {
      for (const t of ['requests', 'adv_channels', 'adv_deposits', 'bridge_events']) {
        if (batched) await exec.run(`DELETE FROM ${t}`, {}, { ignoreError: true });
        else await exec.run(`DELETE FROM ${t}`, {}).catch(() => {});
      }
      for (const [t] of restoreOrder) await exec.run(`DELETE FROM ${t}`, {});
    }
    const counts = {};
    for (const [t, cols] of [...restoreOrder].reverse()) {
      counts[t] = await insertExactRows(exec, t, cols, pubBackupData[t] || []);
    }
    return counts;
  });
}

/**
 * Split a unified @RoshaAgencybot DB snapshot back into BOTH separate bot datasets
 * (`advData` for @RoshaAgencybot and `pubData` for @AdsRoshabot) for `--mode=split` rollback.
 */
export function extractSplitDatasets(liveUnifiedData, prePubBackupData = {}, { ownerTgId = 814256165 } = {}) {
  const usersById = new Map((liveUnifiedData.users || []).map((u) => [Number(u.id), u]));
  const adminSet = new Set((liveUnifiedData.admins || []).map((a) => Number(a.tg_id)));
  adminSet.add(Number(ownerTgId));

  const advUsers = (liveUnifiedData.users || []).map((u) => {
    const ref = u.referrer_id != null ? usersById.get(Number(u.referrer_id)) : null;
    return {
      tg_id: Number(u.tg_id),
      username: u.username || null,
      first_name: u.first_name || '',
      referrer_id: ref ? Number(ref.tg_id) : null,
      is_banned: Number(u.is_banned) ? 1 : 0,
      is_admin: adminSet.has(Number(u.tg_id)) ? 1 : 0,
      blocked: Number(u.blocked) ? 1 : 0,
      created_at: Number(u.created_at) || 0,
      last_seen_at: Number(u.last_seen_at) || 0,
      source: u.source || null,
    };
  });

  const advChannels = (liveUnifiedData.adv_channels || []).map((ch) => ({
    id: Number(ch.id),
    user_id: Number(ch.tg_id),
    username: ch.username,
    title: ch.title || '',
    chat_id: ch.chat_id ?? null,
    created_at: Number(ch.created_at) || 0,
  }));

  const advRequests = (liveUnifiedData.requests || []).map((r) => ({
    id: Number(r.id),
    user_id: Number(r.tg_id),
    ad_type: r.ad_type,
    target: r.target || '',
    title: r.title || '',
    category: r.category || '',
    note: r.note || '',
    status: r.status || 'new',
    handled_by: r.handled_by ?? null,
    created_at: Number(r.created_at) || 0,
    updated_at: Number(r.updated_at) || 0,
  }));

  const advCampaigns = (liveUnifiedData.campaigns || []).map((c) => ({
    id: Number(c.id),
    user_id: Number(c.user_tg_id || usersById.get(Number(c.advertiser_user_id))?.tg_id || 0),
    ad_type: c.ad_type,
    status: c.status,
    target: c.target || '',
    note: c.note || '',
    quantity: Number(c.quantity || 0),
    unit_price: Number(c.unit_price || 0),
    per: Number(c.per || 1),
    budget: Number(c.budget || 0),
    delivered: Number(c.delivered || 0),
    guarantee: Number(c.guarantee || 0),
    guarantee_days: Number(c.guarantee_days || 0),
    refills: Number(c.refills || 0),
    refill_due: Number(c.refill_due || 0),
    admin_note: c.admin_note || '',
    charged: Number(c.charged || 0),
    grade: c.grade || '',
    starts_at: Number(c.starts_at || 0),
    ends_at: Number(c.ends_at || 0),
    meta: c.meta || '{}',
    created_at: Number(c.created_at) || 0,
    updated_at: Number(c.updated_at) || 0,
  }));

  const advDeposits = (liveUnifiedData.adv_deposits || []).map((d) => ({
    id: Number(d.id),
    user_id: Number(d.tg_id),
    network: d.network,
    amount: Number(d.amount),
    txid: d.txid,
    status: d.status,
    note: d.note || '',
    reviewed_by: d.reviewed_by ?? null,
    created_at: Number(d.created_at) || 0,
    updated_at: Number(d.updated_at) || 0,
  }));

  const advAudit = (liveUnifiedData.audit_log || []).map((a) => ({
    id: Number(a.id),
    actor: Number(a.actor_tg_id),
    action: a.action,
    target: a.target || '',
    before: a.before ?? null,
    after: a.after ?? null,
    reason: a.reason || '',
    created_at: Number(a.created_at) || 0,
  }));

  const advData = {
    users: advUsers,
    channels: advChannels,
    requests: advRequests,
    campaigns: advCampaigns,
    deposits: advDeposits,
    ledger: [],
    settings: [],
    audit_log: advAudit,
    bridge_log: liveUnifiedData.bridge_log || [],
    bridge_events: liveUnifiedData.bridge_events || [],
    sessions: liveUnifiedData.sessions || [],
  };

  // Preserve @AdsRoshabot's own Telegram `kv` (`welcome.file_id`), plus all publisher data
  const pubKvMap = new Map((prePubBackupData.kv || []).map((r) => [r.key, r]));
  for (const row of liveUnifiedData.kv || []) {
    if (!SKIP_PUB_KV_KEYS.has(row.key)) pubKvMap.set(row.key, row);
  }

  const pubData = {
    ...liveUnifiedData,
    kv: [...pubKvMap.values()],
    processed_updates: prePubBackupData.processed_updates || [],
  };

  return { advData, pubData };
}

// ============================================================================
// 4. Standalone Redirect Notice Modules for @AdsRoshabot -> @RoshaAgencybot
// ============================================================================

/**
 * Standalone redirect notice handlers deployed onto @AdsRoshabot while @RoshaAgencybot
 * runs the unified bot. Preserves @AdsRoshabot's original `schema` untouched for safe rollback.
 */
export function buildRedirectModules(targetUsername, originalSchemaSource) {
  const safeUser = String(targetUsername || 'RoshaAgencybot').replace(/^@/, '');
  const messageSrc = `// Temporary redirect notice while @AdsRoshabot and @${safeUser} run together inside @${safeUser}.
import { api, BotApiError } from 'sdk';

const TARGET = '${safeUser}';

function deepLink(text) {
  const t = String(text || '').trim();
  const startMatch = /^\\/start(?:@\\w+)?\\s+(\\S+)/.exec(t);
  if (startMatch) {
    const arg = startMatch[1];
    if (/^ref_\\d{3,15}$/.test(arg)) return 'https://t.me/' + TARGET + '?start=pub_' + arg;
    return 'https://t.me/' + TARGET + '?start=src_adsrosha';
  }
  if (t.includes('تبلیغ‌های فعال')) return 'https://t.me/' + TARGET + '?start=pub_ads';
  if (/^\\/(new|order)/.test(t) || t.includes('ثبت درخواست') || t.includes('ثبت سفارش')) {
    return 'https://t.me/' + TARGET + '?start=adv_new';
  }
  if (/^\\/(requests|orders)/.test(t) || t.includes('درخواست') || t.includes('سفارش')) {
    return 'https://t.me/' + TARGET + '?start=adv_requests';
  }
  return 'https://t.me/' + TARGET + '?start=src_adsrosha';
}

export default async function (message, ctx) {
  if (!message?.from || message.from.is_bot || message.chat?.type !== 'private') {
    return ctx?.test ? [] : undefined;
  }
  const url = deepLink(message.text);
  const text =
    '✨ <b>ربات‌های روشا یکپارچه شدند!</b>\\n\\n' +
    'از این پس خدمات نمایش‌دهندگان، کیف پول و ثبت درخواست تبلیغ همگی به صورت یکپارچه در ربات اصلی <b>@' + TARGET + '</b> ارائه می‌شود.\\n\\n' +
    'حساب کاربری، موجودی، رسانه‌ها و سوابق شما بدون هیچ تغییری منتقل شده‌اند 👇';
  const params = {
    chat_id: message.chat.id,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: {
      inline_keyboard: [[{ text: '🚀 ورود به @' + TARGET, url, style: 'success' }]],
    },
  };
  if (ctx?.test) return [{ method: 'sendMessage', ...params }];
  try {
    await api.sendMessage(params);
  } catch (e) {
    if (!(e instanceof BotApiError)) throw e;
  }
}
`;

  const callbackSrc = `// Temporary callback redirect while unified on @${safeUser}.
import { api, BotApiError } from 'sdk';

const TARGET = '${safeUser}';

export default async function (cb, ctx) {
  if (!cb?.id) return ctx?.test ? [] : undefined;
  const notice = '✨ این بخش به ربات یکپارچه @' + TARGET + ' منتقل شده است.';
  const msgParams = {
    chat_id: cb.message?.chat?.id || cb.from?.id,
    text: '✨ <b>این ربات به @' + TARGET + ' منتقل شده است.</b>\\n\\nبرای ادامه روی دکمه زیر بزنید 👇',
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[{ text: '🚀 باز کردن @' + TARGET, url: 'https://t.me/' + TARGET + '?start=src_adsrosha', style: 'success' }]],
    },
  };
  if (ctx?.test) {
    return [
      { method: 'answerCallbackQuery', callback_query_id: cb.id, text: notice, show_alert: true },
      ...(msgParams.chat_id ? [{ method: 'sendMessage', ...msgParams }] : []),
    ];
  }
  try {
    await api.answerCallbackQuery({ callback_query_id: cb.id, text: notice, show_alert: true });
    if (msgParams.chat_id) await api.sendMessage(msgParams);
  } catch (e) {
    if (!(e instanceof BotApiError)) throw e;
  }
}
`;

  return {
    schema: originalSchemaSource,
    'handlers/message': messageSrc,
    'handlers/callback_query': callbackSrc,
  };
}
