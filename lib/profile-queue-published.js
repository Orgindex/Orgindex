'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { validOrg } = require('./profile-queue-core');

const start = '0000000000';
const candidateLimit = 10;
const pageSize = 512;
const maxPages = 8;
const scanBudgetMs = 4000;
const filename = path.join(__dirname, 'profile-queue-published.json');
let published;

function sortedIds(ids) {
 const sorted = [...new Set(ids)].sort();
 if (!sorted.length || !sorted.every(validOrg)) throw new Error('Invalid published profile IDs');
 return sorted;
}

async function writePublishedIds(ids, target = filename) {
 await fs.writeFile(target, JSON.stringify(sortedIds(ids)) + '\n');
}

async function readPublishedIds() {
 if (!published) {
  const parsed = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('Invalid published profile list');
  published = sortedIds(parsed);
 }
 return published;
}

function afterIndex(ids, cursor) {
 let lower = 0;
 let upper = ids.length;
 while (lower < upper) {
  const middle = Math.floor((lower + upper) / 2);
  if (ids[middle] <= cursor) lower = middle + 1;
  else upper = middle;
 }
 return lower;
}

function nextPage(ids, cursor, size = pageSize) {
 const index = afterIndex(ids, cursor);
 return ids.slice(index, index + size);
}

function position(state) {
 const pass = state.receipt?.publishedPass;
 if (pass === 'preferred' || pass === 'other') return { cursor: state.cursor, pass };
 return { cursor: start, pass: 'preferred' };
}

function advance(page, rows, pass, limit = candidateLimit) {
 if (page.length) {
  const cursor = rows.length === limit ? rows.at(-1).orgnr : page.at(-1);
  return { cursor, pass };
 }
 return { cursor: start, pass: pass === 'preferred' ? 'other' : 'preferred' };
}

async function findPublishedCandidates(ids, position, select, now = Date.now, limit = candidateLimit, size = pageSize) {
 const deadline = now() + scanBudgetMs;
 const { pass } = position;
 let cursor = position.cursor;
 let checked = 0;
 let pages = 0;
 const rows = [];
 do {
  const page = nextPage(ids, cursor, size);
  // Return a partial group before wrapping: a group must never mix passes
  // or contain IDs below its initial cursor (runBatch requires sorted IDs).
  if (!page.length) return rows.length
   ? { rows, next: { cursor, pass }, checked, pages, exhausted: false }
   : { rows, next: advance(page, [], pass), checked, pages, exhausted: true };

  const remaining = limit - rows.length;
  // When there is room under the original per-query LIMIT, look one row
  // ahead. If exactly 'remaining' match, we know the page is exhausted;
  // otherwise we must leave the unconsumed match for the next invocation.
  const queryLimit = Math.min(limit, remaining + 1);
  const picked = await select(page, queryLimit);
  // SELECT must return unique, ascending IDs from this exact page. Fail
  // closed rather than persisting a cursor that could skip or repeat work.
  if (!Array.isArray(picked) || picked.length > queryLimit) throw Error('bad published page result');
  let lastIndex = -1;
  for (const row of picked) {
   const index = page.indexOf(row?.orgnr);
   if (index <= lastIndex) throw Error('bad published page order');
   lastIndex = index;
  }
  const accepted = picked.slice(0, remaining);
  const pageComplete = picked.length < queryLimit && picked.length <= remaining;
  cursor = pageComplete ? page.at(-1) : accepted.at(-1).orgnr;
  pages++;
  checked += pageComplete ? page.length : page.indexOf(cursor) + 1;
  rows.push(...accepted);
  // A full/truncated query can leave eligible rows in the page. Never
  // advance past the last accepted ID unless the full page was evaluated.
 } while (rows.length < limit && pages < maxPages && now() < deadline);
 return { rows, next: { cursor, pass }, checked, pages, exhausted: false };
}

async function findPublishedContactCandidates(ids, position, select, limit = candidateLimit) {
 const batchSize = limit * 8;
 const { cursor, pass } = position;
 const candidates = await select(cursor, pass === 'preferred', batchSize);
 const rows = candidates.filter(row => ids[afterIndex(ids, row.orgnr) - 1] === row.orgnr).slice(0, limit);
 const exhausted = rows.length < limit && candidates.length < batchSize;
 const next = exhausted
  ? advance([], [], pass)
  : { cursor: (rows.length === limit ? rows : candidates).at(-1).orgnr, pass };
 return { rows, next, checked: candidates.length, pages: 1, exhausted };
}

module.exports = { writePublishedIds, readPublishedIds, nextPage, position, advance, findPublishedCandidates, findPublishedContactCandidates, candidateLimit };
