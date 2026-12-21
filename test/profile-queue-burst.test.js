const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { before, test } = require('node:test');
const { validOrg } = require('../lib/profile-queue-core');
const { PROD, CLAIM_DEPLOYMENT, claimDeployment, processStep, verifyPending } = require('../lib/profile-queue-service');
const { SELECT_PUBLISHED, SELECT_PREVERIFIED_CONTACTS, ENQUEUE_PREVERIFIED_CONTACTS, SAVE, RETRY } = require('../lib/profile-queue-sql');
const SELECT_KNOWN = SELECT_PUBLISHED.replace('WHERE ct.phone_marketing_block_type=1',
 "WHERE ct.website_url LIKE 'https://%' AND ct.phone_marketing_block_type=1");

const ids = Array.from({ length: 900 }, (_, i) => String(5568000000 + i)).filter(validOrg);
const manifestPath = path.join(__dirname, '../lib/profile-queue-published.json');
const website = 'https://example.com/';
const message = { job: PROD.job, step: 41 };

before(t => {
 const readFile = fs.readFile;
 t.mock.method(fs, 'readFile', (filename, ...options) => filename === manifestPath
  ? Promise.resolve(JSON.stringify(ids)) : readFile(filename, ...options));
});

function clientFor({ failAt, noKnownSites, ready = [] } = {}) {
 let state = { cursor: '0000000000', enabled: true, last_step: 40, receipt: null };
 let pendingState;
 let selectionCount = 0;
 let pendingSaves = [];
 let pendingRetries = [];
 let pendingReady = [];
 const saved = [];
 const readyQueued = [];
 const retries = new Set();
 const commits = [];
 const selections = [];
 const client = {
  async query(sql, params) {
   if (sql === 'BEGIN') {
    pendingState = state;
    pendingSaves = [];
    pendingRetries = [];
    pendingReady = [];
   } else if (sql === 'COMMIT') {
    state = pendingState;
    saved.push(...pendingSaves);
    pendingRetries.forEach(orgnr => retries.add(orgnr));
    readyQueued.push(...pendingReady);
    if (state.receipt) commits.push(state);
   } else if (sql === 'ROLLBACK') {
    pendingSaves = [];
    pendingRetries = [];
    pendingReady = [];
   } else if (sql.includes('pg_try_advisory_xact_lock')) {
    return { rows: [{ locked: true }] };
   } else if (sql.startsWith('SELECT * FROM orgindex_profile_queue_state')) {
    return { rows: [state] };
   } else if (sql === SELECT_PREVERIFIED_CONTACTS) {
    const [after, limit] = params;
    return { rows: ready.filter(orgnr => orgnr > after && !readyQueued.includes(orgnr) && !saved.includes(orgnr))
     .slice(0, limit).map(orgnr => ({ orgnr })) };
   } else if (sql === ENQUEUE_PREVERIFIED_CONTACTS) {
    pendingReady.push(...params[0]);
    return { rowCount: params[0].length };
   } else if (sql === SELECT_PUBLISHED || sql === SELECT_KNOWN) {
    if (++selectionCount === failAt) throw new Error('test connection loss');
    selections.push(sql === SELECT_KNOWN ? 'known' : 'regular');
    if (sql === SELECT_KNOWN && noKnownSites) return { rows: [] };
    return { rows: params[0].filter(orgnr => !saved.includes(orgnr) && !retries.has(orgnr) && !readyQueued.includes(orgnr) && !pendingReady.includes(orgnr))
     .slice(0, params[2]).map(orgnr => ({ orgnr,
     website_url: website, phone: null, phone_origin: null, phone_marketing_block_type: 1,
    })) };
   } else if (sql === SAVE) {
    assert.ok(!saved.includes(params[0]));
    pendingSaves.push(params[0]);
    return { rowCount: 1 };
   } else if (sql.startsWith('UPDATE orgindex_profile_queue_state SET cursor=')) {
    const [, cursor, last_step, enabled, delay, receipt] = params;
    pendingState = { cursor, last_step, enabled, delay, receipt: JSON.parse(receipt) };
    return { rows: [pendingState] };
   } else if (sql === RETRY) {
    pendingRetries.push(params[0]);
   } else {
    assert.fail(`Unexpected SQL: ${sql}`);
   }
   return { rows: [] };
  },
 };
 return { client, saved, readyQueued, commits, selections, state: () => state };
}

function verifier() {
 let active = 0;
 let peak = 0;
 return {
  async resolve({ orgnr }) {
   peak = Math.max(peak, ++active);
   await Promise.resolve();
   active--;
   return { orgnr, website, source: `${website}kontakt`, phone: '031123456', exactOrg: true, publicPrimary: true };
  },
  peak: () => peak,
 };
}

test('deployment claims wait for the active writer and roll back on a lock timeout', async () => {
 const state = { last_step: 40, cursor: '5568000000' };
 const queries = [];
 let timeout = false;
 const client = {
  async query(sql, params) {
   queries.push(sql);
   if (timeout && sql === 'SELECT pg_advisory_xact_lock(728495)') {
    throw Object.assign(new Error('lock timeout'), { code: '55P03' });
   }
   if (sql === CLAIM_DEPLOYMENT) {
    assert.deepEqual(params, [PROD.job, 'new-deployment']);
    return { rows: [state] };
   }
  },
 };
 const lockQueries = ['BEGIN', "SET LOCAL lock_timeout = '6s'", 'SELECT pg_advisory_xact_lock(728495)'];
 assert.deepEqual(await claimDeployment(client, PROD.job, 'new-deployment'), state);
 assert.deepEqual(queries.splice(0), [...lockQueries, CLAIM_DEPLOYMENT, 'COMMIT']);
 timeout = true;
 assert.equal(await claimDeployment(client, PROD.job, 'new-deployment'), null);
 assert.deepEqual(queries, [...lockQueries, 'ROLLBACK']);
});

test('one message adds two known-site groups without adding discovery groups or duplicate writes', async () => {
 const db = clientFor();
 const verifierRun = verifier();
 const run = await processStep(db.client, PROD, message, verifierRun.resolve);
 assert.deepEqual(db.saved, ids.slice(0, 84));
 assert.deepEqual(db.selections, ['known','regular','regular','regular','regular','known','known']);
 assert.deepEqual(db.commits.map(state => state.last_step), [40, 40, 40, 40, 40, 40, 41]);
 assert.equal(run.state.delay, PROD.delay);
 assert.equal(run.receipt.groups, 7);
 assert.equal(run.receipt.scanned, 84);
 assert.equal(run.receipt.saved, 84);
 assert.equal(run.receipt.partial, false);
 assert.equal(verifierRun.peak(), 12);
 assert.equal((await processStep(db.client, PROD, message, verifierRun.resolve)).receipt, null);
 assert.equal(db.saved.length, 84);
});

test('a retried message resumes committed groups without repeating writes', async () => {
 const db = clientFor({ failAt: 3 });
 const verifierRun = verifier();
 await assert.rejects(processStep(db.client, PROD, message, verifierRun.resolve), /test connection loss/);
 assert.deepEqual(db.saved, ids.slice(0, 24));
 assert.equal(db.state().receipt.groups, 2);
 assert.equal(db.state().last_step, 40);
 const run = await processStep(db.client, PROD, message, verifierRun.resolve);
 assert.deepEqual(db.saved, ids.slice(0, 84));
 assert.equal(run.receipt.saved, 84);
 assert.equal(run.state.last_step, 41);
});

test('preverified contacts enter the normal public queue once and only for published profiles', async () => {
 const [first, second, third] = ids.slice(-3);
 const db = clientFor({ failAt: 3, ready: ['5567999999', first, second, third] });
 const cfg = { ...PROD, preverifiedPerStep: 2, preverifiedDelay: 5 };
 const resolve = verifier().resolve;
 await assert.rejects(processStep(db.client, cfg, message, resolve), /test connection loss/);
 assert.deepEqual(db.readyQueued, [first, second]);
 assert.equal(db.state().receipt.readyCursor, second);
 const run = await processStep(db.client, cfg, message, resolve);
 assert.deepEqual(db.readyQueued, [first, second]);
 assert.equal(run.receipt.preverifiedQueued, 2);
 assert.equal(run.state.delay, 5);
 assert.equal(run.receipt.saved, db.saved.length);
 const next = await processStep(db.client, cfg, {...message,step:message.step+1}, resolve);
 assert.deepEqual(db.readyQueued, [first, second, third]);
 assert.equal(next.receipt.preverifiedQueued, 1);
 assert.equal(next.state.delay, PROD.delay);
});

test('an empty known-site scan preserves all five candidate groups', async () => {
 const db = clientFor({ noKnownSites: true });
 const run = await processStep(db.client, PROD, message, verifier().resolve);
 assert.equal(run.receipt.groups, 6);
 assert.equal(run.receipt.knownScanned, 0);
 assert.equal(run.receipt.scanned, 60);
 assert.equal(run.receipt.saved, 60);
 assert.equal(run.state.delay, 15);
});

test('individual site errors are retried while the other groups keep moving', async () => {
 const db = clientFor();
 const run = await processStep(db.client, PROD, message, async () => { throw new Error('timeout'); });
 assert.equal(run.receipt.groups, 7);
 assert.equal(run.receipt.retry, 84);
 assert.equal(run.receipt.saved, 0);
 assert.equal(run.state.last_step, 41);
 assert.equal(run.state.delay, PROD.delay);
});

test('public verification can check a full production group', async () => {
 const checkedIds = ids.slice(0, 12);
 const pending = checkedIds.map(orgnr => ({
  orgnr, expected_website: website, expected_phone: '031123456',
 }));
 const verified = [];
 const client = {
  async query(sql, params) {
   if (sql.includes('ORDER BY (age_rank=1) DESC, likely_ready DESC, age_rank')) {
    assert.deepEqual(params, [12]);
    return { rows: pending };
   }
   verified.push(params[0]);
   return { rowCount: 1 };
  },
 };
 const result = await verifyPending(client, PROD, async (_, orgnr) => ({
  orgnr,
  contactInfo: { phone: '031123456', website },
  annualAccounts: [{ periodEnd: '2025-12-31', netRevenue: 2000000, netProfit: 100000 }],
 }));
 assert.deepEqual(result, { checked: 12, verified: 12 });
 assert.deepEqual(verified, checkedIds);
});
