'use strict';
// The daily job and the data-set backfill, as functions of { root, get, today } so the tests can run them against a
// temporary folder and a stand-in for EDGAR. scripts/update.js and scripts/backfill-datasets.js are the command lines.

const fs = require('fs');
const path = require('path');
const edgar = require('./edgar');
const { HttpError } = edgar;
const { indexDays, quarterOf } = require('./dailyindex');
const { fullIndex } = require('./fullindex');
const { readDay, readFilings, fillIssuerFields } = require('./daily');
const { listQuarters, loadQuarter, quarterDays } = require('./datasets');
const { createStore, addDays } = require('./store');
const { createState, RETRY_DAYS, FAILED_RUNS } = require('./state');

// The daily path starts the day after the newest quarterly data set loaded (the data sets are final for their
// quarters); with none loaded, at this date.
const DEFAULT_DAILY_START = '2026-10-01';
const dailyStart = (datasets) => {
  const newest = [...datasets].sort().pop();
  return newest ? addDays(quarterDays(newest)[1], 1) : DEFAULT_DAILY_START;
};

// A data set's rows with an empty issuer name, state description or jurisdiction: those fields from the filing's XML
// (see fillIssuerFields). A filing whose XML cannot be read keeps the data set's values and is reported.
async function fillFromXml(quarter, ds, { store, get, concurrency, log, warn }) {
  const f = await fillIssuerFields(ds.rows, { get, concurrency, known: (acc) => store.get(acc) });
  if (f.checked) log(`${quarter}: ${f.checked} row(s) with an empty issuer name, state description or jurisdiction; ${f.filled.length} filled from the filing's XML` +
    (f.filled.length ? ': ' + f.filled.map((x) => `${x.accession} (${x.columns.join(', ')})`).join('; ') : ''));
  if (f.failed.length) warn(`${quarter}: ${f.failed.length} filing XML(s) could not be read to fill issuer fields (data-set values kept): ${f.failed.slice(0, 5).map((x) => `${x.accession} ${x.error}`).join('; ')}`);
  return f;
}

// Every quarterly data set published after the newest one loaded: its rows replace the daily path's rows for that
// quarter (filing dates included). Rows of that quarter that the data set does not have as venture capital fund
// filings are kept and reported.
async function reconcile({ store, state, get, concurrency, log, warn }) {
  const loaded = state.datasets();
  if (!loaded.size) { log('reconcile: no quarterly data set loaded yet, skipped'); return []; }
  const newest = [...loaded].sort().pop();
  const due = (await listQuarters(get)).filter((q) => q.quarter > newest);
  const out = [];
  for (const { quarter, url } of due) {
    const ds = await loadQuarter(url, get);
    await fillFromXml(quarter, ds, { store, get, concurrency, log, warn });
    const [a, b] = quarterDays(quarter);
    const before = store.all().filter((r) => r.filing_date >= a && r.filing_date <= b);
    const vc = new Set(ds.rows.map((r) => r.accession_number));
    const m = store.merge(ds.rows, { authoritative: true });
    store.flush();
    loaded.add(quarter);
    state.writeDatasets(loaded);
    const notVc = before.filter((r) => !vc.has(r.accession_number) && ds.accessions.has(r.accession_number));
    const absent = before.filter((r) => !ds.accessions.has(r.accession_number));
    log(`reconcile ${quarter}: data set ${ds.stats.vc} venture capital fund filings; ${m.added} added, ${m.changed} changed (${m.moved} to another month), ${m.unchanged} unchanged`);
    if (notVc.length) warn(`reconcile ${quarter}: ${notVc.length} daily-path row(s) have another fund type in the data set (kept): ${notVc.slice(0, 5).map((r) => r.accession_number).join(', ')}`);
    if (absent.length) warn(`reconcile ${quarter}: ${absent.length} daily-path row(s) are not in the data set (kept): ${absent.slice(0, 5).map((r) => r.accession_number).join(', ')}`);
    out.push({ quarter, ...m, notVc: notVc.length, absent: absent.length });
  }
  if (!due.length) log(`reconcile: no data set newer than ${newest}`);
  return out;
}

// Filings listed in state/unreadable.tsv are read again while they are less than RETRY_DAYS old.
async function retryUnreadable({ store, state, get, today, concurrency, log }) {
  const unr = state.unreadable();
  const due = [...unr.values()].filter((u) => u.first_seen >= addDays(today, -RETRY_DAYS));
  if (!due.length) return { retried: 0, resolved: 0 };
  // no CIK recorded: the filer's CIK is the accession number's first ten digits
  const entries = due.map((u) => ({ accession: u.accession_number, filingDate: u.filing_date || u.index_day, formType: u.form_type || null, ciks: u.ciks.length ? u.ciks : [u.accession_number.slice(0, 10).replace(/^0+/, '')] }));
  const r = await readFilings(entries, { get, concurrency });
  const still = new Set([...r.unreadable, ...r.failed].map((x) => x.entry.accession));
  for (const x of r.unreadable) unr.get(x.entry.accession).reason = x.error;
  if (r.rows.length) { store.merge(r.rows); store.flush(); }
  let resolved = 0;
  for (const u of due) if (!still.has(u.accession_number)) { unr.delete(u.accession_number); resolved++; }
  state.writeUnreadable(unr);
  log(`unreadable: ${due.length} retried, ${resolved} now read (${r.rows.length} venture capital fund)`);
  return { retried: due.length, resolved };
}

// Monday to Friday from a to b, both included
function weekdays(a, b) {
  const out = [];
  for (let d = a; d <= b; d = addDays(d, 1)) { const w = new Date(d + 'T00:00:00Z').getUTCDay(); if (w > 0 && w < 6) out.push(d); }
  return out;
}

// opts: { root, get, today, from, to, force, reconcile, fullIndex, concurrency, log, warn }
// → { days, fullIndexDays, failedDays: [[day, message]], totals, rebuilt }
//
// days: daily indexes read. fullIndexDays: weekdays before today that EDGAR's daily-index folder does not list, read
// from the quarter's full index once its "Last Data Received" date reaches them (opts.fullIndex !== false). Such a day
// goes to state/full-index-days.txt, not days.txt; when its daily index appears, the day is read again from it (rows
// are keyed by accession number, so a filing read twice keeps one row) and moves to days.txt.
async function runUpdate(opts) {
  const { root, get = edgar.get, today = new Date().toISOString().slice(0, 10), force = false, concurrency = 6 } = opts;
  const log = opts.log || ((...a) => console.log('[update]', ...a));
  const warn = opts.warn || ((m) => console.log(`::warning::${m}`));
  const store = createStore(root), state = createState(root);
  const failedDays = [];
  let days = [];
  const fullDays = [];
  const totals = { filings: 0, vc: 0, added: 0, changed: 0, moved: 0 };

  // Whatever stops the run, data/latest.json and the README are written from the month files before the error is
  // passed on, so the workflow's commit step never commits month files with a stale latest.json or README.
  try {
    if (opts.reconcile !== false) {
      try { await reconcile({ store, state, get, concurrency, log, warn }); }
      catch (e) { failedDays.push(['reconcile', e.message]); log(`reconcile failed: ${e.message}`); }
    }
    try { await retryUnreadable({ store, state, get, today, concurrency, log }); }
    catch (e) { log(`unreadable retry failed: ${e.message}`); }

    const FROM = opts.from || dailyStart(state.datasets());
    const TO = opts.to || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !/^\d{4}-\d{2}-\d{2}$/.test(TO) || FROM > TO) throw new Error(`bad date range ${FROM} … ${TO}`);

    // every index day from FROM to TO that has not been read completely
    const done = state.days(), fromFull = state.fullIndexDays();
    const quarters = [];
    for (let d = FROM; d <= TO; d = addDays(d, 1)) { const q = quarterOf(d); if (!quarters.includes(q)) quarters.push(q); }
    for (const q of quarters) {
      try { days.push(...await indexDays(q, get)); }
      catch (e) { if (e instanceof HttpError && (e.status === 404 || e.status === 403) && q === quarterOf(TO)) log(`no daily index folder for ${q} yet`); else throw e; }
    }
    const listed = new Set(days);
    days = days.filter((d) => d >= FROM && d <= TO && (force || !done.has(d)));
    log(`${FROM} … ${TO}: ${days.length} daily index(es) to read${days.length ? ' (' + days[0] + ' … ' + days[days.length - 1] + ')' : ''}`);

    // A day's filings, read from either index → the store and state/. Returns true when the day is complete.
    const unr = state.unreadable(), fails = state.failures();
    function record(day, r, source) {
      const m = store.merge(r.rows);
      store.flush();
      for (const u of r.unreadable) {
        const e = u.entry, old = unr.get(e.accession);
        unr.set(e.accession, { accession_number: e.accession, index_day: old ? old.index_day : day, filing_date: e.filingDate, form_type: e.formType, first_seen: old ? old.first_seen : today, ciks: e.ciks, reason: u.error });
      }
      // A filing that fails in FAILED_RUNS runs (the SEC answers 403 for some missing files) moves to unreadable.tsv,
      // so its day can be marked done instead of being read again by every run.
      const failedNow = new Set(r.failed.map((x) => x.entry.accession));
      for (const e of r.entries || []) if (!failedNow.has(e.accession)) fails.delete(e.accession);
      const gaveUp = [];
      for (const x of r.failed) {
        const e = x.entry, old = fails.get(e.accession);
        const f = { accession_number: e.accession, index_day: old ? old.index_day : day, filing_date: e.filingDate, form_type: e.formType, first_seen: old ? old.first_seen : today, ciks: e.ciks, runs: (old ? old.runs : 0) + 1, reason: x.error };
        if (f.runs < FAILED_RUNS) { fails.set(e.accession, f); continue; }
        fails.delete(e.accession);
        unr.set(e.accession, { ...f, reason: `failed in ${FAILED_RUNS} runs: ${x.error}` });
        gaveUp.push(x);
      }
      state.writeFailures(fails);
      if (r.unreadable.length || gaveUp.length) state.writeUnreadable(unr);
      const failed = r.failed.filter((x) => !gaveUp.includes(x));
      for (const k of Object.keys(totals)) totals[k] += k === 'filings' ? r.filings : k === 'vc' ? r.rows.length : m[k];
      log(`${day}${source}: ${r.filings} Form D filings, ${r.rows.length} venture capital fund, ${m.added} new, ${m.changed} changed` + (m.moved ? ` (${m.moved} moved)` : '') +
        (r.unreadable.length ? `, ${r.unreadable.length} unreadable` : '') + (gaveUp.length ? `, ${gaveUp.length} moved to unreadable after ${FAILED_RUNS} failed runs` : '') +
        (failed.length ? `, ${failed.length} FAILED` : ''));
      if (failed.length) { failedDays.push([day, `${failed.length} filing(s) failed, first: ${failed[0].entry.accession} ${failed[0].error}`]); return false; }
      return true;
    }

    const useFull = opts.fullIndex !== false;
    const unpublished = new Map();   // listed days whose index file EDGAR refuses (403 / 404): tried in the full index
    for (const day of days) {
      let r;
      try { r = await readDay(day, { get, concurrency }); }
      catch (e) {
        if (useFull && e instanceof HttpError && (e.status === 404 || e.status === 403)) { unpublished.set(day, e.message); log(`${day}: index not readable (${e.message})`); continue; }
        failedDays.push([day, e.message]); log(`${day}: index failed: ${e.message}`); continue;
      }
      if (!record(day, r, fromFull.has(day) ? ' (daily index; read from the full index by an earlier run)' : '')) continue;
      done.add(day);
      state.writeDays(done);
      if (fromFull.delete(day)) state.writeFullIndexDays(fromFull);
    }

    // Weekdays before today without a daily index: from the quarter's full index (one request a quarter).
    const last = TO < today ? TO : addDays(today, -1);
    const gaps = useFull ? weekdays(FROM, last).filter((d) => (!listed.has(d) || unpublished.has(d)) && !done.has(d) && (force || !fromFull.has(d))) : [];
    if (gaps.length) log(`${gaps.length} weekday(s) without a daily index (${gaps.join(', ')}): reading the full index`);
    for (const q of [...new Set(gaps.map(quarterOf))]) {
      const qDays = gaps.filter((d) => quarterOf(d) === q);
      let fi;
      try { fi = await fullIndex(q, get); }
      catch (e) {
        if (e instanceof HttpError && (e.status === 404 || e.status === 403) && q === quarterOf(TO)) { log(`no full index for ${q} yet`); continue; }
        for (const d of qDays) failedDays.push([d, `full index ${q}: ${e.message}`]);
        log(`full index ${q} failed: ${e.message}`);
        continue;
      }
      for (const day of qDays) {
        // the full index is complete for a day once its "Last Data Received" date reaches it
        if (!fi.lastReceived || day > fi.lastReceived) { log(`${day}: no daily index; the full index has filings up to ${fi.lastReceived || '(no "Last Data Received" line)'}, read again by a later run`); continue; }
        if (!fi.filingDays.has(day)) {
          log(`${day}: no daily index and no filing of any form in the full index (EDGAR closed); not looked up again`);
          fromFull.add(day);
          state.writeFullIndexDays(fromFull);
          continue;
        }
        const entries = fi.entries.filter((e) => e.filingDate === day);
        let r;
        try { r = { filings: entries.length, entries, ...(await readFilings(entries, { get, concurrency })) }; }
        catch (e) { failedDays.push([day, e.message]); log(`${day} (full index): failed: ${e.message}`); continue; }
        if (!record(day, r, ' (full index)')) continue;
        warn(`${day}: EDGAR has not published this day's daily index; its ${entries.length} Form D filings were read from the full index ${q}`);
        fromFull.add(day);
        state.writeFullIndexDays(fromFull);
        fullDays.push(day);
      }
    }
    // a listed day whose index could not be read and that the full index did not cover: read again by the next run
    for (const [day, msg] of unpublished) if (!fromFull.has(day)) failedDays.push([day, msg]);
  } catch (e) {
    store.flush();
    const rebuilt = store.rebuild();
    log(`stopped: ${e.message}; latest.json and the README were rewritten from the ${rebuilt.total} rows on disk`);
    throw e;
  }

  const rebuilt = store.rebuild();
  log(`read ${totals.filings} filings, ${totals.vc} venture capital fund (${totals.added} new, ${totals.changed} changed); dataset ${rebuilt.total} rows, latest.json ${rebuilt.latest} rows (${rebuilt.from} … ${rebuilt.to})`);
  return { days, fullIndexDays: fullDays, failedDays, totals, rebuilt };
}

// Quarterly data sets → data/. opts: { root, get, quarters: ['2025q1', …] | null (= every quarter on the page) ,
// first, last, fresh, concurrency, log, warn }. fresh: data/ and state/ are emptied first (a full rebuild).
// → { perQuarter, filled: [{ accession, columns }], fillFailed: [{ accession, error }], rebuilt }
async function runBackfill(opts) {
  const { root, get = edgar.get, concurrency = 6 } = opts;
  const log = opts.log || ((...a) => console.log('[backfill]', ...a));
  const warn = opts.warn || ((m) => console.log(`::warning::${m}`));
  if (opts.fresh) for (const d of ['data', 'state']) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  const store = createStore(root), state = createState(root);
  const page = await listQuarters(get);
  let todo = page;
  if (opts.quarters && opts.quarters.length) {
    todo = opts.quarters.map((q) => page.find((p) => p.quarter === q) || (() => { throw new Error(`no ZIP for ${q} on the data set page (is the quarter published yet?)`); })());
  } else {
    todo = page.filter((p) => (!opts.first || p.quarter >= opts.first) && (!opts.last || opts.last === 'latest' || p.quarter <= opts.last));
  }
  const loaded = state.datasets();
  const perQuarter = [], filled = [], fillFailed = [];
  for (const { quarter, url } of todo) {
    const ds = await loadQuarter(url, get);
    const f = await fillFromXml(quarter, ds, { store, get, concurrency, log, warn });
    filled.push(...f.filled); fillFailed.push(...f.failed);
    const m = store.merge(ds.rows, { authoritative: true });
    store.flush();
    loaded.add(quarter);
    state.writeDatasets(loaded);
    log(`${quarter}: ${(ds.bytes / 1e6).toFixed(1)} MB, ${ds.stats.submissions} submissions, ${ds.stats.vc} venture capital fund, ${m.added} new, ${m.changed} changed, ${m.unchanged} unchanged` +
      (ds.stats.malformed ? `, ${ds.stats.malformed} malformed TSV rows` : '') + (ds.stats.noIssuerOrOffering ? `, ${ds.stats.noIssuerOrOffering} without issuer/offering` : ''));
    perQuarter.push({ quarter, ...ds.stats, ...m });
  }
  const rebuilt = store.rebuild();
  log(`dataset ${rebuilt.total} rows, latest.json ${rebuilt.latest} rows (${rebuilt.from} … ${rebuilt.to})`);
  if (filled.length || fillFailed.length) log(`issuer fields filled from the filing's XML: ${filled.length} row(s); XML not readable: ${fillFailed.length}`);
  return { perQuarter, filled, fillFailed, rebuilt };
}

module.exports = { DEFAULT_DAILY_START, dailyStart, reconcile, retryUnreadable, weekdays, runUpdate, runBackfill };
