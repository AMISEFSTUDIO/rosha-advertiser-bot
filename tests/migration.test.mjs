// End-to-end local SQLite tests for scripts/migration-engine.mjs:
// - Pre-merge @RoshaAgencybot schema upgrade (tg_id PK -> unified id PK)
// - Full @AdsRoshabot -> @RoshaAgencybot merge (users, referrers, admins, accounts, media + api_key,
//   net_campaigns, joins, payment_requests, ledger, setting_values, kv skipping welcome.file_id) + idempotency
// - Bidirectional exact & split rollback (recreating pre-merge DDL on @RoshaAgencybot!)
// - Redirect handler deep-link preservation for @AdsRoshabot -> @RoshaAgencybot

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import * as mockDb from './sdk-mock/db.mjs';
import * as pubSchema from '../tgcloud/schema.js';
import { all, get, run } from '../tgcloud/lib/services/db.js';
import * as wallet from '../tgcloud/lib/services/wallet.js';
import {
  buildRedirectModules,
  extractSplitDatasets,
  mergePublisherIntoAdvertiser,
  populateUpgradedAdvertiserExtras,
  restoreAdvertiserData,
  rollbackPublisherExact,
  upgradeRoshaAgencySchema,
} from '../scripts/migration-engine.mjs';

const exec = { get, all, run };

// Minimal pre-merge RoshaAgencybot DDL matching backup dump
const ADV_PRE_DDL = [
  { name: 'users', sql: `CREATE TABLE users (tg_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL DEFAULT '', referrer_id INTEGER, is_banned INTEGER NOT NULL DEFAULT 0, is_admin INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, source TEXT, created_at INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'sessions', sql: `CREATE TABLE sessions (tg_id INTEGER PRIMARY KEY, state TEXT, data TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'ledger', sql: `CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, tx_key TEXT NOT NULL, account TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, memo TEXT NOT NULL DEFAULT '', actor INTEGER, created_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'settings', sql: `CREATE TABLE settings (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', "key" TEXT NOT NULL, value TEXT NOT NULL, updated_by INTEGER, updated_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'campaigns', sql: `CREATE TABLE campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ad_type TEXT NOT NULL, status TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', quantity INTEGER NOT NULL DEFAULT 0, unit_price INTEGER NOT NULL DEFAULT 0, per INTEGER NOT NULL DEFAULT 1, budget INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0, guarantee INTEGER NOT NULL DEFAULT 0, guarantee_days INTEGER NOT NULL DEFAULT 0, refills INTEGER NOT NULL DEFAULT 0, refill_due INTEGER NOT NULL DEFAULT 0, admin_note TEXT NOT NULL DEFAULT '', charged INTEGER NOT NULL DEFAULT 0, grade TEXT NOT NULL DEFAULT '', starts_at INTEGER NOT NULL DEFAULT 0, ends_at INTEGER NOT NULL DEFAULT 0, meta TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'deposits', sql: `CREATE TABLE deposits (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, network TEXT NOT NULL, amount INTEGER NOT NULL, txid TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', reviewed_by INTEGER, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'channels', sql: `CREATE TABLE channels (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, username TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', chat_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'audit_log', sql: `CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, actor INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', before TEXT, after TEXT, reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'bridge_events', sql: `CREATE TABLE bridge_events (event_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'bridge_log', sql: `CREATE TABLE bridge_log (id INTEGER PRIMARY KEY AUTOINCREMENT, dir TEXT NOT NULL, path TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)` },
  { name: 'requests', sql: `CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ad_type TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', handled_by INTEGER, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)` },
];

beforeEach(() => {
  mockDb.__reset(pubSchema);
});

test('upgradeRoshaAgencySchema + mergePublisherIntoAdvertiser merges live-shaped publisher data idempotently', async () => {
  // 1. Seed pre-merge @RoshaAgencybot schema + live data (users w/ tg_id PK, channels, requests, audit_log)
  const existing = await all(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`);
  for (const t of existing) await run(`DROP TABLE IF EXISTS "${t.name}"`, {});
  for (const t of ADV_PRE_DDL) await run(t.sql, {});

  await run(`INSERT INTO users (tg_id, username, first_name, referrer_id, is_admin, blocked, created_at, last_seen_at) VALUES (814256165, 'Alferd_NobeL', 'AMISEF', NULL, 1, 0, 100, 200)`);
  await run(`INSERT INTO users (tg_id, username, first_name, referrer_id, is_admin, blocked, created_at, last_seen_at) VALUES (378996449, 'amirkhojasteh6', 'Amir', 814256165, 0, 0, 110, 210)`);
  await run(`INSERT INTO users (tg_id, username, first_name, referrer_id, is_admin, blocked, created_at, last_seen_at) VALUES (226682724, 'rosha_u', 'Reza', NULL, 0, 1, 120, 220)`);
  await run(`INSERT INTO channels (id, user_id, username, title, chat_id, created_at) VALUES (4, 226682724, 'crocodeal_ir', 'Croco', -1003736062144, 150)`);
  await run(`INSERT INTO requests (id, user_id, ad_type, target, status, handled_by, created_at, updated_at) VALUES (1, 378996449, 'member', '@gifmat', 'done', 378996449, 160, 170)`);
  await run(`INSERT INTO audit_log (id, actor, action, target, before, after, created_at) VALUES (1, 378996449, 'req', 'request:1', '"new"', '"done"', 170)`);

  // 2. Upgrade base schema in-place
  const upg = await upgradeRoshaAgencySchema(exec);
  assert.equal(upg.upgraded, true);
  // Idempotent on second run
  const upg2 = await upgradeRoshaAgencySchema(exec);
  assert.equal(upg2.upgraded, false);

  // Simulate `tgcloud migrate` creating remaining unified tables
  const missingTables = [
    `CREATE TABLE IF NOT EXISTS admins (tg_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '', added_by INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id INTEGER, kind TEXT NOT NULL, code TEXT UNIQUE, allow_negative INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USDT')`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_accounts_owner_kind ON accounts (owner_user_id, kind)`,
    `CREATE TABLE IF NOT EXISTS ledger_txs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', description TEXT NOT NULL DEFAULT '', created_by_user_id INTEGER, meta TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS ledger_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, tx_id INTEGER NOT NULL, account_id INTEGER NOT NULL, amount INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_entries_tx_account ON ledger_entries (tx_id, account_id)`,
    `CREATE TABLE IF NOT EXISTS setting_values (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', "key" TEXT NOT NULL, value TEXT, updated_by INTEGER, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_setting_scope_key ON setting_values (scope, scope_id, "key")`,
    `CREATE TABLE IF NOT EXISTS payment_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, kind TEXT NOT NULL, network TEXT NOT NULL, amount INTEGER NOT NULL, fee INTEGER NOT NULL DEFAULT 0, address TEXT, txid TEXT, status TEXT NOT NULL DEFAULT 'pending', hold_tx_id INTEGER, settle_tx_id INTEGER, decided_by INTEGER, decided_at INTEGER, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS processed_updates (update_id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS media (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id INTEGER NOT NULL, kind TEXT NOT NULL, chat_id INTEGER UNIQUE, username TEXT, title TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', members INTEGER NOT NULL DEFAULT 0, declared_users INTEGER NOT NULL DEFAULT 0, api_key TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'pending', reject_reason TEXT NOT NULL DEFAULT '', approved_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS net_campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT, ext_id INTEGER UNIQUE, ad_type TEXT NOT NULL DEFAULT 'member', chat_id INTEGER NOT NULL, username TEXT, title TEXT NOT NULL DEFAULT '', unit_price INTEGER NOT NULL DEFAULT 0, quota INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'running', created_by INTEGER, grade TEXT, starts_at INTEGER, ends_at INTEGER, meta TEXT, rotated INTEGER NOT NULL DEFAULT 0, request_id INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS joins (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, chat_id INTEGER NOT NULL, user_tg_id INTEGER NOT NULL, media_id INTEGER NOT NULL, publisher_user_id INTEGER NOT NULL, via TEXT NOT NULL DEFAULT 'link', amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', released INTEGER NOT NULL DEFAULT 0, held_until INTEGER NOT NULL, next_check_at INTEGER, checks_done INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL DEFAULT (unixepoch()), left_at INTEGER)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_joins_campaign_user ON joins (campaign_id, user_tg_id)`,
    `CREATE TABLE IF NOT EXISTS invite_links (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, media_id INTEGER NOT NULL, link TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_invite_links_campaign_media ON invite_links (campaign_id, media_id)`,
    `CREATE TABLE IF NOT EXISTS placements (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, media_id INTEGER NOT NULL, publisher_user_id INTEGER NOT NULL, chat_id INTEGER, status TEXT NOT NULL DEFAULT 'reserved', message_id INTEGER, posted_at INTEGER, estimate INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0, amount INTEGER NOT NULL DEFAULT 0, reminded INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_placements_campaign_media ON placements (campaign_id, media_id)`,
    `CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, payload TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', next_try_at INTEGER NOT NULL DEFAULT (unixepoch()), sent_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS broadcasts (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_tg_id INTEGER NOT NULL, from_chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'draft', created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE IF NOT EXISTS adv_channels (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, username TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', chat_id INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_adv_channels_tg_username ON adv_channels (tg_id, username)`,
    `CREATE TABLE IF NOT EXISTS adv_deposits (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, network TEXT NOT NULL, amount INTEGER NOT NULL, txid TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', reviewed_by INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
  ];
  for (const s of missingTables) await run(s, {});

  const extras = await populateUpgradedAdvertiserExtras(upg.snapshot, exec);
  assert.equal(extras.advChannels, 1);

  // 3. Merge @AdsRoshabot publisher dataset (including media w/ api_key, ledger balance, kv.welcome.file_id)
  const pubData = {
    users: [
      { id: 5, tg_id: 814256165, username: 'Alferd_NobeL', first_name: 'AMISEF', last_name: '', language_code: 'fa', referrer_id: null, is_banned: 0, publisher_tier: 'تازه‌کار', notify: 1, created_at: 50, last_seen_at: 300, is_founding: 1, source: null },
      { id: 7, tg_id: 226682724, username: 'rosha_u', first_name: 'Reza', last_name: '', language_code: 'fa', referrer_id: 5, is_banned: 0, publisher_tier: 'سینیور', notify: 1, created_at: 90, last_seen_at: 310, is_founding: 1, source: 'referral' },
      { id: 9, tg_id: 555000111, username: 'pub_only', first_name: 'Pub', last_name: '', language_code: 'fa', referrer_id: 7, is_banned: 0, publisher_tier: 'تازه‌کار', notify: 0, created_at: 95, last_seen_at: 320, is_founding: 0, source: 'insta' },
    ],
    admins: [
      { tg_id: 378996449, username: 'amirkhojasteh6', first_name: 'Amir', last_name: '', added_by: 814256165, created_at: 100 },
    ],
    accounts: [
      { id: 1, owner_user_id: null, kind: 'system', code: 'external:tron', allow_negative: 1, currency: 'USDT' },
      { id: 10, owner_user_id: 7, kind: 'main', code: null, allow_negative: 0, currency: 'USDT' },
    ],
    ledger_txs: [
      { id: 3, kind: 'deposit', idempotency_key: 'pub-dep-3', status: 'posted', description: 'Pub credit', created_by_user_id: 5, meta: '{}', created_at: 200 },
    ],
    ledger_entries: [
      { id: 1, tx_id: 3, account_id: 1, amount: -2500000 },
      { id: 2, tx_id: 3, account_id: 10, amount: 2500000 },
    ],
    media: [
      { id: 2, owner_user_id: 7, kind: 'channel', chat_id: -100999, username: 'DailyNerkh', title: 'Daily Nerkh', category: 'news', members: 1200, declared_users: 0, api_key: null, status: 'approved', reject_reason: '', approved_at: 210, created_at: 205 },
      { id: 3, owner_user_id: 7, kind: 'bot', chat_id: null, username: 'algo_analyzer_bot', title: 'Algo', category: 'tools', members: 0, declared_users: 500, api_key: 'secret_api_key_preserved', status: 'approved', reject_reason: '', approved_at: 220, created_at: 215 },
    ],
    kv: [
      { key: 'welcome.file_id', value: 'WRONG_BOT_FILE_ID', updated_at: 100 },
      { key: 'custom.flag', value: 'yes', updated_at: 100 },
    ],
    audit_log: [
      { id: 99, actor_tg_id: 814256165, action: 'media_approve', target: 'media:2', before: null, after: 'approved', reason: '', created_at: 210 },
    ],
  };

  const m1 = await mergePublisherIntoAdvertiser(pubData, exec, { ownerTgId: 814256165 });
  assert.equal(m1.usersInserted, 1);
  assert.equal(m1.usersUpdated, 2);
  assert.equal(m1.mediaMerged, 2);
  assert.equal(m1.ledgerTxsMerged, 1);
  assert.equal(m1.kvMerged, 1); // welcome.file_id skipped!

  const reza = await get('SELECT * FROM users WHERE tg_id = 226682724');
  assert.equal(reza.publisher_tier, 'سینیور');
  assert.equal(reza.blocked, 1); // blocked flag from RoshaAgencybot preserved!
  assert.equal((await wallet.balances(reza.id)).main, 2500000);

  const botMedia = await get(`SELECT * FROM media WHERE username = 'algo_analyzer_bot'`);
  assert.equal(botMedia.api_key, 'secret_api_key_preserved');
  assert.equal(botMedia.owner_user_id, reza.id);
  assert.equal(await get(`SELECT * FROM kv WHERE key = 'welcome.file_id'`), null);

  // Idempotent on re-run
  const m2 = await mergePublisherIntoAdvertiser(pubData, exec, { ownerTgId: 814256165 });
  assert.equal(m2.usersInserted, 0);
  assert.equal(m2.mediaMerged, 0);
  assert.equal(m2.ledgerTxsMerged, 0);
  assert.equal(m2.kvMerged, 0);

  // 4. Test split extraction + DDL rollback back to pre-merge schema
  const liveSnapshot = {
    users: await all('SELECT * FROM users'),
    admins: await all('SELECT * FROM admins'),
    adv_channels: await all('SELECT * FROM adv_channels'),
    requests: await all('SELECT * FROM requests'),
    campaigns: await all('SELECT * FROM campaigns'),
    adv_deposits: await all('SELECT * FROM adv_deposits'),
    audit_log: await all('SELECT * FROM audit_log'),
    bridge_log: await all('SELECT * FROM bridge_log'),
    bridge_events: await all('SELECT * FROM bridge_events'),
    sessions: await all('SELECT * FROM sessions'),
    media: await all('SELECT * FROM media'),
    kv: await all('SELECT * FROM kv'),
  };
  const { advData, pubData: splitPub } = extractSplitDatasets(liveSnapshot, { kv: [{ key: 'welcome.file_id', value: 'PUB_BANNER', updated_at: 1 }] });
  assert.equal(advData.channels[0].user_id, 226682724);
  assert.equal(advData.requests[0].user_id, 378996449);
  assert.equal(splitPub.kv.find((x) => x.key === 'welcome.file_id').value, 'PUB_BANNER');

  const restored = await restoreAdvertiserData(advData, exec, { tables: ADV_PRE_DDL, indexes: [] });
  assert.equal(restored.requests, 1);
  assert.equal((await get('SELECT referrer_id FROM users WHERE tg_id = 378996449')).referrer_id, 814256165);
  assert.equal((await get('SELECT actor FROM audit_log WHERE id = 1')).actor, 378996449);

  // 5. Verify redirect modules target @RoshaAgencybot
  const mods = buildRedirectModules('RoshaAgencybot', '// orig schema');
  assert.match(mods['handlers/message'], /https:\/\/t\.me\/' \+ TARGET/);
  assert.match(mods['handlers/message'], /pub_ads/);
  assert.match(mods['handlers/message'], /adv_new/);
});
