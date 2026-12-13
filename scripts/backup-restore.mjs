#!/usr/bin/env node
// CLI tool for full cloud backup, schema/data migration (@AdsRoshabot -> @RoshaAgencybot),
// redirect bot rollout on @AdsRoshabot, and reversible rollback (--mode=exact|split).
//
// Tokens are read ONLY from env vars (ADV_TGCLOUD_TOKEN / PUB_TGCLOUD_TOKEN) or CLI flags
// (--adv-token=... / --pub-token=...). Never store tokens in committed files.

import fs from 'fs';
import path from 'path';
import {
  applyMigration,
  batchDeploy,
  getFiles,
  getMigrationStatus,
  getWebhook,
  runFunction,
  syncWebhook,
} from '../node_modules/@tgcloud/cli/src/api/endpoints.js';
import { changeId } from '../node_modules/@tgcloud/cli/src/core/db-changes.js';
import {
  buildRedirectModules,
  extractSplitDatasets,
  mergePublisherIntoAdvertiser,
  populateUpgradedAdvertiserExtras,
  restoreAdvertiserData,
  rollbackPublisherExact,
  upgradeRoshaAgencySchema,
} from './migration-engine.mjs';

function parseArgs(argv) {
  const [cmd = 'help', ...rest] = argv;
  const opts = {};
  for (const a of rest) {
    const m = /^--([a-zA-Z0-9-]+)(?:=(.*))?$/.exec(a);
    if (m) opts[m[1]] = m[2] === undefined ? true : m[2];
  }
  return { cmd, opts };
}

function requireToken(opts, flagName, envName) {
  const tok = opts[flagName] || process.env[envName];
  if (!tok || !/^app\d+:[A-Za-z0-9_-]+$/.test(String(tok))) {
    throw new Error(`Missing valid ${envName} or --${flagName}=app<id>:<secret>`);
  }
  return String(tok);
}

const REMOTE_SQL_HELPER = `
import { db } from 'sdk';

function bind(params) {
  if (!params) return {};
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    out[k.startsWith(':') ? k : ':' + k] = typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v;
  }
  return out;
}

export default async function (input) {
  if (input?.action === 'dump') {
    const tables = await db.all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const indexes = await db.all("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name");
    const seqs = await db.all("SELECT name, seq FROM sqlite_sequence ORDER BY name").catch(() => []);
    const data = {};
    for (const t of tables) {
      data[t.name] = await db.all('SELECT * FROM "' + t.name.replace(/"/g, '""') + '"');
    }
    return { tables, indexes, seqs, data };
  }
  if (input?.action === 'batch') {
    let executed = 0;
    for (const s of input.ops || []) {
      try {
        await db.run(s.sql, bind(s.params));
        executed++;
      } catch (e) {
        if (!s.ignoreError) throw e;
      }
    }
    return { executed };
  }
  if (input?.action === 'exec') {
    const { op, sql, params } = input;
    const b = bind(params);
    if (op === 'get') return await db.get(sql, b);
    if (op === 'all') return await db.all(sql, b);
    if (op === 'run') return await db.run(sql, b);
  }
  throw new Error('Unsupported helper action');
}
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runWithRetry(token, moduleName, sources, input, ctx) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await runFunction(token, moduleName, sources, input, ctx);
    } catch (e) {
      const msg = String(e?.message || e || '');
      const waitSec = /retry after\s+(\d+)/i.exec(msg)?.[1];
      if (/too many requests|429/i.test(msg) && attempt < 5) {
        await sleep((waitSec ? Number(waitSec) + 1 : 2 + attempt * 2) * 1000);
        continue;
      }
      throw e;
    }
  }
}

function makeRemoteExec(token) {
  const sources = { 'endpoints/mig_helper': REMOTE_SQL_HELPER };
  async function callOp(op, sql, params = {}) {
    const res = await runWithRetry(token, 'endpoints/mig_helper', sources, { action: 'exec', op, sql, params }, {});
    return res.result;
  }
  return {
    async dump() {
      const res = await runWithRetry(token, 'endpoints/mig_helper', sources, { action: 'dump' }, {});
      return res.result;
    },
    get: (sql, params) => callOp('get', sql, params),
    all: async (sql, params) => (await callOp('all', sql, params)) || [],
    run: (sql, params) => callOp('run', sql, params),
    async batch(ops) {
      if (!ops?.length) return { executed: 0 };
      let total = 0;
      for (let i = 0; i < ops.length; i += 60) {
        const res = await runWithRetry(token, 'endpoints/mig_helper', sources, { action: 'batch', ops: ops.slice(i, i + 60) }, {});
        total += res.result?.executed || 0;
      }
      return { executed: total };
    },
  };
}

async function exportBotSnapshot(token, label) {
  const [files, webhook, db] = await Promise.all([
    getFiles(token),
    getWebhook(token),
    makeRemoteExec(token).dump(),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    label,
    revision: files.revision,
    static: files.static ?? null,
    webhook,
    canonical_modules: files.canonical_modules,
    db,
  };
}

function printCounts(title, data) {
  const summary = Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : v]));
  console.log(`  ${title}:`, JSON.stringify(summary));
}

async function cmdBackup(opts) {
  const advToken = requireToken(opts, 'adv-token', 'ADV_TGCLOUD_TOKEN');
  const pubToken = requireToken(opts, 'pub-token', 'PUB_TGCLOUD_TOKEN');
  const outDir = path.resolve(String(opts.out || 'backups/pre-merge'));
  fs.mkdirSync(outDir, { recursive: true });

  console.log('Exporting @RoshaAgencybot snapshot...');
  const adv = await exportBotSnapshot(advToken, 'RoshaAgencybot');
  fs.writeFileSync(path.join(outDir, 'rosha_agency_bot_backup.json'), JSON.stringify(adv, null, 2));
  printCounts('RoshaAgencybot rows', adv.db.data);

  console.log('Exporting @AdsRoshabot snapshot...');
  const pub = await exportBotSnapshot(pubToken, 'AdsRoshabot');
  fs.writeFileSync(path.join(outDir, 'ads_rosha_bot_backup.json'), JSON.stringify(pub, null, 2));
  printCounts('AdsRoshabot rows', pub.db.data);
  console.log('Backups saved to', outDir);
}

/**
 * Full safe upgrade + migration onto @RoshaAgencybot:
 *   1. Upgrade @RoshaAgencybot existing SQLite schema in-place (tg_id PK -> id PK)
 *   2. Apply all `tgcloud` safe CREATE TABLE / CREATE INDEX changes via `/migrate`
 *   3. Populate `admins`, `accounts`, `adv_channels`, `adv_deposits`, `setting_values` from Rosha backup
 *   4. Merge all @AdsRoshabot live data into @RoshaAgencybot
 */
async function cmdMigrateToRosha(opts) {
  const advToken = requireToken(opts, 'adv-token', 'ADV_TGCLOUD_TOKEN');
  const pubToken = opts['pub-token'] || process.env.PUB_TGCLOUD_TOKEN || null;
  const advBackupPath = path.resolve(String(opts['adv-backup'] || 'backups/pre-merge/rosha_agency_bot_backup.json'));
  const pubBackupPath = opts['pub-backup'] ? path.resolve(String(opts['pub-backup'])) : null;

  const advExec = makeRemoteExec(advToken);
  console.log('Step 1: Checking/upgrading @RoshaAgencybot base schema tables in-place...');
  const upg = await upgradeRoshaAgencySchema(advExec);
  console.log('  upgraded:', upg.upgraded);

  const fallbackAdvData = upg.snapshot || JSON.parse(fs.readFileSync(advBackupPath, 'utf8')).db.data;

  console.log('Step 2: Applying unified schema migrations via tgcloud migrate API...');
  const status = await getMigrationStatus(advToken);
  const safeIds = (status.db_changes || []).filter((c) => c.status === 'good').map(changeId);
  const nonSafe = (status.db_changes || []).filter((c) => c.status !== 'good');
  if (nonSafe.length) {
    console.warn('  Non-safe schema items skipped:', nonSafe.map((c) => `${changeId(c)}(${c.status})`));
  }
  if (safeIds.length) {
    await applyMigration(advToken, { apply: safeIds });
    console.log(`  Applied ${safeIds.length} schema changes.`);
  } else {
    console.log('  Schema already up to date.');
  }

  console.log('Step 3: Populating admins, accounts & converted advertiser tables...');
  const extrasRes = await populateUpgradedAdvertiserExtras(fallbackAdvData, advExec, { ownerTgId: 814256165 });
  console.log('  extras summary:', JSON.stringify(extrasRes));

  let pubData;
  if (pubBackupPath) {
    pubData = JSON.parse(fs.readFileSync(pubBackupPath, 'utf8')).db.data;
  } else if (pubToken) {
    console.log('Step 4: Exporting live @AdsRoshabot data...');
    pubData = (await makeRemoteExec(pubToken).dump()).data;
  } else {
    throw new Error('Pass --pub-token / PUB_TGCLOUD_TOKEN or --pub-backup=<file>');
  }

  printCounts('Source @AdsRoshabot rows', pubData);
  const mergeRes = await mergePublisherIntoAdvertiser(pubData, advExec, { ownerTgId: 814256165 });
  console.log('Merge summary (@AdsRoshabot -> @RoshaAgencybot):', JSON.stringify(mergeRes, null, 2));
}

async function cmdRedirectOld(opts) {
  const pubToken = requireToken(opts, 'pub-token', 'PUB_TGCLOUD_TOKEN');
  const target = String(opts.target || 'RoshaAgencybot').replace(/^@/, '');
  const live = await getFiles(pubToken);
  const origSchema = live.canonical_modules?.schema;
  if (!origSchema) throw new Error('Original schema module missing on @AdsRoshabot');
  const modules = buildRedirectModules(target, origSchema);
  console.log(`Deploying redirect notice handlers -> @${target} onto @AdsRoshabot (keeping DB schema untouched)...`);
  const deployed = await batchDeploy(pubToken, {
    expected_revision: live.revision,
    manifest: Object.keys(modules),
    changed_sources: { 'handlers/message': modules['handlers/message'], 'handlers/callback_query': modules['handlers/callback_query'] },
  });
  let wh = await getWebhook(pubToken);
  if (!wh.in_sync) wh = await syncWebhook(pubToken);
  console.log(`@AdsRoshabot deployed at revision ${deployed.revision}; webhook in_sync=${wh.in_sync}`);
}

async function cmdRollback(opts) {
  const mode = String(opts.mode || 'exact');
  if (!['exact', 'split'].includes(mode)) throw new Error('--mode must be exact or split');
  const advToken = requireToken(opts, 'adv-token', 'ADV_TGCLOUD_TOKEN');
  const pubToken = requireToken(opts, 'pub-token', 'PUB_TGCLOUD_TOKEN');
  const advBackupPath = path.resolve(String(opts['adv-backup'] || 'backups/pre-merge/rosha_agency_bot_backup.json'));
  const pubBackupPath = path.resolve(String(opts['pub-backup'] || 'backups/pre-merge/ads_rosha_bot_backup.json'));

  const advBackup = JSON.parse(fs.readFileSync(advBackupPath, 'utf8'));
  const pubBackup = JSON.parse(fs.readFileSync(pubBackupPath, 'utf8'));
  const pubExec = makeRemoteExec(pubToken);
  const advExec = makeRemoteExec(advToken);

  if (mode === 'split') {
    console.log('Extracting live unified dataset from @RoshaAgencybot for split rollback...');
    const liveUnified = await advExec.dump();
    const { advData, pubData } = extractSplitDatasets(liveUnified.data, pubBackup.db.data, { ownerTgId: 814256165 });
    console.log('Restoring advertiser slice onto @RoshaAgencybot (recreating exact pre-merge DDL)...');
    console.log('  @RoshaAgencybot:', JSON.stringify(await restoreAdvertiserData(advData, advExec, { tables: advBackup.db.tables, indexes: advBackup.db.indexes })));
    console.log('Restoring publisher slice onto @AdsRoshabot (recreating exact pre-merge DDL)...');
    console.log('  @AdsRoshabot:', JSON.stringify(await rollbackPublisherExact(pubData, pubExec, { tables: pubBackup.db.tables, indexes: pubBackup.db.indexes })));
  } else {
    console.log('Restoring EXACT pre-merge database snapshots on both bots...');
    console.log('  @RoshaAgencybot:', JSON.stringify(await restoreAdvertiserData(advBackup.db.data, advExec, { tables: advBackup.db.tables, indexes: advBackup.db.indexes })));
    console.log('  @AdsRoshabot:', JSON.stringify(await rollbackPublisherExact(pubBackup.db.data, pubExec, { tables: pubBackup.db.tables, indexes: pubBackup.db.indexes })));
  }

  console.log('Restoring pre-merge modules on @RoshaAgencybot...');
  const advDep = await batchDeploy(advToken, {
    expected_revision: null,
    manifest: Object.keys(advBackup.canonical_modules),
    changed_sources: advBackup.canonical_modules,
  });
  let advWh = await getWebhook(advToken);
  if (!advWh.in_sync) advWh = await syncWebhook(advToken);
  console.log(`  @RoshaAgencybot revision ${advDep.revision}, webhook in_sync=${advWh.in_sync}`);

  console.log('Restoring pre-merge modules on @AdsRoshabot...');
  const pubDep = await batchDeploy(pubToken, {
    expected_revision: null,
    manifest: Object.keys(pubBackup.canonical_modules),
    changed_sources: pubBackup.canonical_modules,
  });
  let pubWh = await getWebhook(pubToken);
  if (!pubWh.in_sync) pubWh = await syncWebhook(pubToken);
  console.log(`  @AdsRoshabot revision ${pubDep.revision}, webhook in_sync=${pubWh.in_sync}`);
}

async function cmdVerifyLive(opts) {
  const advToken = opts['adv-token'] || process.env.ADV_TGCLOUD_TOKEN || null;
  const pubToken = opts['pub-token'] || process.env.PUB_TGCLOUD_TOKEN || null;

  if (advToken) {
    const [advFiles, advWh, advDump] = await Promise.all([
      getFiles(advToken),
      getWebhook(advToken),
      makeRemoteExec(advToken).dump(),
    ]);
    console.log('=== @RoshaAgencybot ===');
    console.log('revision:', advFiles.revision, 'modules:', Object.keys(advFiles.canonical_modules).length);
    console.log('webhook in_sync:', advWh.in_sync, 'allowed_updates:', advWh.allowed_updates);
    printCounts('db', advDump.data);
  }
  if (pubToken) {
    const [pubFiles, pubWh, pubDump] = await Promise.all([
      getFiles(pubToken),
      getWebhook(pubToken),
      makeRemoteExec(pubToken).dump(),
    ]);
    console.log('=== @AdsRoshabot ===');
    console.log('revision:', pubFiles.revision, 'modules:', Object.keys(pubFiles.canonical_modules).length);
    console.log('webhook in_sync:', pubWh.in_sync, 'allowed_updates:', pubWh.allowed_updates);
    printCounts('db', pubDump.data);
  }
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (cmd === 'backup') return cmdBackup(opts);
  if (cmd === 'migrate-to-rosha') return cmdMigrateToRosha(opts);
  if (cmd === 'redirect-old') return cmdRedirectOld(opts);
  if (cmd === 'rollback') return cmdRollback(opts);
  if (cmd === 'verify-live') return cmdVerifyLive(opts);
  console.log(`Usage:
  node scripts/backup-restore.mjs backup [--out=backups/pre-merge]
  node scripts/backup-restore.mjs migrate-to-rosha
  node scripts/backup-restore.mjs redirect-old [--target=RoshaAgencybot]
  node scripts/backup-restore.mjs rollback --mode=exact|split
  node scripts/backup-restore.mjs verify-live`);
}

main().catch((e) => {
  console.error('FAILED:', e?.message || e);
  process.exit(1);
});
