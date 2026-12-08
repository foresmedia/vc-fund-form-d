#!/usr/bin/env node
'use strict';
// Load SEC quarterly Form D data sets into data/ (https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets).
// A data set's rows are final for its quarter: they replace earlier rows of the same accession, filing date included.
// Only FORMDSUBMISSION, ISSUERS and OFFERING are read; RELATEDPERSONS (named individuals) is never opened.
// A row with an empty issuer name, state description or jurisdiction takes those fields from the filing's XML.
//
//   node scripts/backfill-datasets.js 2025q1 2025q2                   # these quarters
//   node scripts/backfill-datasets.js --first 2008q1 --last latest    # a range of the quarters on the SEC page
//   node scripts/backfill-datasets.js --first 2008q1 --fresh          # empty data/ and state/ first (full rebuild)
//   ZIP=/path/to/2026q3_d.zip node scripts/backfill-datasets.js       # a ZIP already on disk (no state change)

const fs = require('fs');
const { runBackfill } = require('../lib/jobs');
const { readZip } = require('../lib/datasets');
const { fillIssuerFields } = require('../lib/daily');
const { createStore, ROOT } = require('../lib/store');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

async function main() {
  if (process.env.ZIP) {
    const { rows, stats } = readZip(fs.readFileSync(process.env.ZIP));
    const store = createStore(ROOT);
    const f = await fillIssuerFields(rows, { known: (acc) => store.get(acc) });
    console.log('[backfill] issuer fields filled from the XML:', f.filled.length, 'of', f.checked, 'checked;', f.failed.length, 'not readable');
    const m = store.merge(rows, { authoritative: true });
    store.flush();
    const rb = store.rebuild();
    console.log('[backfill]', process.env.ZIP, JSON.stringify(stats), JSON.stringify(m), `dataset ${rb.total} rows`);
    return;
  }
  // positional quarters only: the values after --first / --last are not quarters to load on their own
  const args = process.argv.slice(2);
  const quarters = args.filter((a, i) => /^\d{4}q[1-4]$/i.test(a) && !['--first', '--last'].includes(args[i - 1])).map((q) => q.toLowerCase());
  const first = arg('--first'), last = arg('--last');
  if (!quarters.length && !first) { console.error('usage: node scripts/backfill-datasets.js 2025q1 [2025q2 …] | --first 2008q1 [--last 2026q3|latest] [--fresh]'); process.exit(2); }
  for (const q of [first, last].filter(Boolean)) if (q !== 'latest' && !/^\d{4}q[1-4]$/.test(q)) { console.error('bad quarter ' + q); process.exit(2); }
  const r = await runBackfill({ root: ROOT, quarters, first, last, fresh: process.argv.includes('--fresh') });
  const years = {};
  for (const q of r.perQuarter) years[q.quarter.slice(0, 4)] = (years[q.quarter.slice(0, 4)] || 0) + q.vc;
  console.log('[backfill] venture capital fund filings per year (data sets): ' + Object.entries(years).map(([y, n]) => `${y} ${n}`).join(', '));
}

main().catch((e) => { console.error(`::error::backfill stopped: ${e.message}`); process.exitCode = 1; });
