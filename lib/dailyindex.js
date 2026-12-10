'use strict';
// EDGAR daily form index: https://www.sec.gov/Archives/edgar/daily-index/YYYY/QTRn/form.YYYYMMDD.idx
// Fixed-width text, one line per filer: a filing with several issuers is listed once per issuer CIK.

const edgar = require('./edgar');
const { ARCHIVES } = edgar;

const quarterOf = (day) => `${day.slice(0, 4)}/QTR${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;

// Form D and D/A filings of an index, one entry per accession: { accession, formType, filingDate, ciks[], names[] }.
// The line is read from the right (file name, date, CIK), so a company name with digits or double spaces is kept whole.
// The date is YYYYMMDD in a daily index and YYYY-MM-DD in the quarter's full index (lib/fullindex.js).
const LINE_RE = /^(D|D\/A)\s{2,}(.*?)\s+(\d{1,10})\s+(\d{8}|\d{4}-\d{2}-\d{2})\s+edgar\/data\/(\d+)\/(\d{10}-\d{2}-\d{6})\.txt\s*$/;
function parseFormIndex(txt) {
  const by = new Map();
  for (const line of String(txt).split(/\r?\n/)) {
    const m = line.match(LINE_RE);
    if (!m) continue;
    const [, formType, name, cik, date, , accession] = m;
    const ymd = date.replace(/-/g, '');
    const filingDate = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    if (!by.has(accession)) by.set(accession, { accession, formType, filingDate, ciks: [], names: [] });
    const e = by.get(accession);
    e.ciks.push(cik.replace(/^0+/, ''));
    e.names.push(name.trim());
  }
  return [...by.values()];
}

// The days of a quarter that have a form index: ['2026-10-01', …]. Read from the folder's index.json, so a missing
// day (weekend, holiday, not yet published) is never requested.
async function indexDays(quarter, get = edgar.get) {
  const j = JSON.parse(await get(`${ARCHIVES}/daily-index/${quarter}/index.json`));
  const items = (j && j.directory && j.directory.item) || [];
  return items.map((x) => (String(x.name).match(/^form\.(\d{4})(\d{2})(\d{2})\.idx$/) || []))
    .filter((m) => m.length).map((m) => `${m[1]}-${m[2]}-${m[3]}`).sort();
}

const formIndexUrl = (day) => `${ARCHIVES}/daily-index/${quarterOf(day)}/form.${day.replace(/-/g, '')}.idx`;
async function formIndex(day, get = edgar.get) {
  return parseFormIndex(await get(formIndexUrl(day)));
}

module.exports = { quarterOf, parseFormIndex, indexDays, formIndex, formIndexUrl };
