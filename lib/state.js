'use strict';
// state/: what the jobs have read.
//   days.txt        EDGAR daily indexes read completely (one YYYY-MM-DD a line)
//   datasets.txt    quarterly data sets loaded (one 2026q3 a line); their quarters are final
//   unreadable.tsv  filings whose Form D document could not be read; retried by each run for RETRY_DAYS after first seen
//   failures.tsv    filings that failed with a network or server error, and in how many runs; after FAILED_RUNS runs a
//                   filing moves to unreadable.tsv and its day is marked read
//   full-index-days.txt  business days without a daily index that were read completely from the quarter's full index,
//                   and weekdays on which the full index has no filing at all (EDGAR closed); a day leaves the list when
//                   its daily index is read

const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./store');

const RETRY_DAYS = 7;
const FAILED_RUNS = 3;
const UNREADABLE_HEAD = ['accession_number', 'index_day', 'filing_date', 'form_type', 'first_seen', 'ciks', 'reason'];
const FAILURES_HEAD = ['accession_number', 'index_day', 'filing_date', 'form_type', 'first_seen', 'ciks', 'runs', 'reason'];
const clean = (s) => String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ');

function createState(root) {
  const dir = path.join(root, 'state');
  const file = (n) => path.join(dir, n);
  const lines = (n) => (fs.existsSync(file(n)) ? fs.readFileSync(file(n), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : []);
  const writeSet = (n, set) => writeAtomic(file(n), [...set].sort().join('\n') + '\n');

  const days = () => new Set(lines('days.txt'));
  const datasets = () => new Set(lines('datasets.txt'));
  const fullIndexDays = () => new Set(lines('full-index-days.txt'));
  function writeFullIndexDays(set) {
    if (set.size) return writeSet('full-index-days.txt', set);
    if (fs.existsSync(file('full-index-days.txt'))) fs.unlinkSync(file('full-index-days.txt'));
  }

  // → Map(accession → { accession_number, index_day, first_seen, ciks: [], reason })
  function unreadable() {
    const m = new Map();
    for (const l of lines('unreadable.tsv')) {
      const c = l.split('\t');
      if (c[0] === UNREADABLE_HEAD[0] || !/^\d{10}-\d{2}-\d{6}$/.test(c[0])) continue;
      if (c.length === 3) { m.set(c[0], { accession_number: c[0], index_day: c[1], filing_date: c[1], form_type: '', first_seen: c[1], ciks: [], reason: c[2] }); continue; }   // the first version's three columns
      m.set(c[0], { accession_number: c[0], index_day: c[1], filing_date: c[2] || c[1], form_type: c[3] || '', first_seen: c[4] || c[1], ciks: (c[5] || '').split(';').filter(Boolean), reason: c[6] || '' });
    }
    return m;
  }
  function writeUnreadable(m) {
    const rows = [...m.values()].sort((a, b) => (a.accession_number < b.accession_number ? -1 : 1))
      .map((u) => [u.accession_number, u.index_day, u.filing_date, u.form_type, u.first_seen, (u.ciks || []).join(';'), u.reason].map(clean).join('\t'));
    if (!rows.length) { if (fs.existsSync(file('unreadable.tsv'))) fs.unlinkSync(file('unreadable.tsv')); return; }
    writeAtomic(file('unreadable.tsv'), [UNREADABLE_HEAD.join('\t'), ...rows].join('\n') + '\n');
  }

  // → Map(accession → { accession_number, index_day, filing_date, form_type, first_seen, ciks: [], runs, reason })
  function failures() {
    const m = new Map();
    for (const l of lines('failures.tsv')) {
      const c = l.split('\t');
      if (!/^\d{10}-\d{2}-\d{6}$/.test(c[0])) continue;
      m.set(c[0], { accession_number: c[0], index_day: c[1], filing_date: c[2], form_type: c[3], first_seen: c[4], ciks: (c[5] || '').split(';').filter(Boolean), runs: Number(c[6]) || 0, reason: c[7] || '' });
    }
    return m;
  }
  function writeFailures(m) {
    const rows = [...m.values()].sort((a, b) => (a.accession_number < b.accession_number ? -1 : 1))
      .map((f) => [f.accession_number, f.index_day, f.filing_date, f.form_type, f.first_seen, (f.ciks || []).join(';'), f.runs, f.reason].map(clean).join('\t'));
    if (!rows.length) { if (fs.existsSync(file('failures.tsv'))) fs.unlinkSync(file('failures.tsv')); return; }
    writeAtomic(file('failures.tsv'), [FAILURES_HEAD.join('\t'), ...rows].join('\n') + '\n');
  }

  return {
    dir, days, datasets, unreadable, writeUnreadable, failures, writeFailures, fullIndexDays, writeFullIndexDays,
    writeDays: (set) => writeSet('days.txt', set),
    writeDatasets: (set) => writeSet('datasets.txt', set),
  };
}

module.exports = { createState, RETRY_DAYS, FAILED_RUNS };
