'use strict';
// The SEC quarterly Form D data sets (one ZIP a quarter, published some weeks after the quarter ends):
// https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets
// Only FORMDSUBMISSION, ISSUERS and OFFERING are read; RELATEDPERSONS (named individuals) is never opened.

const edgar = require('./edgar');
const zip = require('./zip');
const { parseDataset } = require('./formd');

const PAGE = 'https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets';
const NEED = /(^|\/)(FORMDSUBMISSION|ISSUERS|OFFERING)\.tsv$/i;

// The page links each quarter under a different folder and some as "…_d_0.zip": every address is read from the page.
// → [{ quarter: '2026q3', url }], oldest first
function quartersOnPage(html) {
  const seen = new Map();
  for (const m of String(html).matchAll(/href="([^"]*\/(\d{4}q[1-4])_d(?:_\d+)?\.zip)"/gi)) {
    const q = m[2].toLowerCase();
    if (!seen.has(q)) seen.set(q, new URL(m[1], PAGE).toString());
  }
  return [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([quarter, url]) => ({ quarter, url }));
}
async function listQuarters(get = edgar.get) { return quartersOnPage(await get(PAGE)); }

// '2026q3' → ['2026-07-01', '2026-09-30']
function quarterDays(q) {
  const y = Number(q.slice(0, 4)), n = Number(q.slice(5));
  const start = `${y}-${String(3 * n - 2).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(y, 3 * n, 0)).toISOString().slice(0, 10);
  return [start, end];
}
const quarterOfDay = (day) => `${day.slice(0, 4)}q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;

function filesOf(buf) {
  const out = {};
  for (const e of zip.entries(buf)) if (NEED.test(e.name)) out[e.name] = zip.read(buf, e);
  return out;
}

// ZIP bytes → { rows, accessions, stats }
const readZip = (buf) => parseDataset(filesOf(buf));
async function loadQuarter(url, get = edgar.get) {
  const buf = await get(url, { binary: true, timeoutMs: 300000 });
  return { bytes: buf.length, ...readZip(buf) };
}

module.exports = { PAGE, quartersOnPage, listQuarters, quarterDays, quarterOfDay, readZip, loadQuarter };
