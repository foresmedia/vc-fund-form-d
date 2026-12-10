#!/usr/bin/env node
'use strict';
// The daily job:
//   1. loads every quarterly SEC data set published after the newest one loaded (its rows are final for its quarter);
//   2. reads again the filings in state/unreadable.tsv that are less than 7 days old;
//   3. reads every EDGAR daily form index from the day after the newest data-set quarter that is not in
//      state/days.txt, fetches the primary_doc.xml of each Form D and D/A, keeps the "Venture Capital Fund" filings;
//   4. reads a weekday before today that has no daily index from the quarter's full index (state/full-index-days.txt);
//      when its daily index appears, step 3 reads the day again from it;
//   5. writes data/, data/latest.json and the README sections.
//
//   node scripts/update.js                                   # the daily job
//   node scripts/update.js --from 2026-10-01 --force         # re-read every daily index from a date
//   node scripts/update.js --no-reconcile                    # skip step 1
//   node scripts/update.js --no-full-index                   # skip step 4
//
// A day is added to state/days.txt only when every filing in it was read; a day with a network or server error is
// read again by the next run. Exit code 1 when a day or the reconcile failed; what was read is kept.

const { runUpdate } = require('../lib/jobs');
const { UA, GAP_MS } = require('../lib/edgar');
const { ROOT } = require('../lib/store');

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.SEC_CONCURRENCY) || 6));   // in flight; the pacing slot still caps the rate

async function main() {
  console.log(`[update] User-Agent "${UA}", at most ${Math.floor(1000 / GAP_MS)} requests a second`);
  const r = await runUpdate({
    root: ROOT, from: arg('--from') || process.env.FROM || null, to: arg('--to'), force: process.argv.includes('--force'),
    reconcile: !process.argv.includes('--no-reconcile'), fullIndex: !process.argv.includes('--no-full-index'), concurrency: CONCURRENCY,
  });
  if (r.failedDays.length) {
    for (const [day, msg] of r.failedDays) console.error(`::error::${day === 'reconcile' ? 'The quarterly data set reconcile' : 'EDGAR day ' + day} was not completed and will be retried on the next run: ${msg}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(`::error::update stopped: ${e.message}`); process.exitCode = 1; });
