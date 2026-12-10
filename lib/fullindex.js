'use strict';
// EDGAR full index by form type: https://www.sec.gov/Archives/edgar/full-index/YYYY/QTRn/form.idx
// One file a quarter with every filing from the start of the quarter through the previous business day, rebuilt each
// night; its header names the last day it covers ("Last Data Received: December 9, 2026"). Same fixed-width lines as
// a daily form index, with the date as YYYY-MM-DD. The daily job reads it only for a business day whose daily index
// EDGAR has not published (see lib/jobs.js).

const edgar = require('./edgar');
const { ARCHIVES } = edgar;
const { parseFormIndex } = require('./dailyindex');

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// "Last Data Received:    December 9, 2026" → '2026-12-09'; null when the line is missing or unreadable
function lastReceived(txt) {
  const m = String(txt).slice(0, 4000).match(/^Last Data Received:\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s*$/m);
  const mo = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  return mo < 0 ? null : `${m[3]}-${String(mo + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// txt → { lastReceived, filingDays: Set of the dates with a filing of any form, entries: Form D / D/A entries }
const ANY_LINE_RE = /\s(\d{4}-\d{2}-\d{2})\s+edgar\/data\/\d+\/\S+\.txt\s*$/;
function parseFullIndex(txt) {
  const filingDays = new Set();
  for (const line of String(txt).split(/\r?\n/)) { const m = line.match(ANY_LINE_RE); if (m) filingDays.add(m[1]); }
  return { lastReceived: lastReceived(txt), filingDays, entries: parseFormIndex(txt) };
}

// quarter: '2026/QTR4' (dailyindex.quarterOf). About 4 MB gzipped late in a quarter: one request.
const fullIndexUrl = (quarter) => `${ARCHIVES}/full-index/${quarter}/form.idx`;
async function fullIndex(quarter, get = edgar.get) {
  return parseFullIndex(await get(fullIndexUrl(quarter), { timeoutMs: 300000 }));
}

module.exports = { lastReceived, parseFullIndex, fullIndexUrl, fullIndex };
