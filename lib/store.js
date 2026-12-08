'use strict';
// The files in data/: one CSV per filing month, data/latest.json, and the generated README sections.
// Rows are keyed by accession number across all months: a filing read again replaces its row, and moves to another
// month file when its filing date changed. Every file is written to a temporary name and then renamed, so an
// interrupted run never leaves half a file for the commit step.

const fs = require('fs');
const path = require('path');
const { COLUMNS, NUMBER_COLUMNS, BOOLEAN_COLUMNS, NULLABLE_BOOLEAN_COLUMNS } = require('./formd');
const { toCsv, parseCsv } = require('./csv');
const { strictName, isVehicle, family } = require('./flags');

const ROOT = path.resolve(__dirname, '..');
const WINDOW_DAYS = 30;
const TOP_N = 20;

const NUM = new Set(NUMBER_COLUMNS), BOOL = new Set(BOOLEAN_COLUMNS), TRI = new Set(NULLABLE_BOOLEAN_COLUMNS);
const order = (a, b) => (a.filing_date < b.filing_date ? -1 : a.filing_date > b.filing_date ? 1 : a.accession_number < b.accession_number ? -1 : a.accession_number > b.accession_number ? 1 : 0);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const fmt = (n) => Number(n).toLocaleString('en-US');
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : '0.0') + ' %';

// CSV strings or parser values → typed values (the shape of latest.json)
function typed(r) {
  const o = {};
  for (const c of COLUMNS) {
    const v = r[c];
    if (v === '' || v == null) o[c] = BOOL.has(c) ? false : null;
    else if (BOOL.has(c) || TRI.has(c)) o[c] = v === true || v === 'true';
    else if (NUM.has(c)) o[c] = Number(v);
    else o[c] = String(v);
  }
  return o;
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function readMonth(file) {
  if (!fs.existsSync(file)) return [];
  return parseCsv(fs.readFileSync(file, 'utf8')).map(typed);
}

function createStore(root = ROOT) {
  const DATA = path.join(root, 'data');
  const README = path.join(root, 'README.md');
  const monthFile = (day) => path.join(DATA, day.slice(0, 4), day.slice(0, 7) + '.csv');
  const months = new Map();   // file → Map(accession → row)
  const where = new Map();    // accession → file
  const dirty = new Set();
  let loaded = false;

  function put(file, row) {
    if (!months.has(file)) months.set(file, new Map());
    months.get(file).set(row.accession_number, row);
    where.set(row.accession_number, file);
  }

  // Reads every month file once. An accession found in two month files (written by an older version) keeps the row
  // with the earlier filing date; the other copy is dropped at the next flush.
  function load() {
    if (loaded) return;
    loaded = true;
    if (!fs.existsSync(DATA)) return;
    for (const y of fs.readdirSync(DATA).filter((d) => /^\d{4}$/.test(d)).sort()) {
      for (const f of fs.readdirSync(path.join(DATA, y)).filter((x) => /^\d{4}-\d{2}\.csv$/.test(x)).sort()) {
        const file = path.join(DATA, y, f);
        if (!months.has(file)) months.set(file, new Map());
        for (const row of readMonth(file)) {
          const other = where.get(row.accession_number);
          if (other && other !== file) {
            const prev = months.get(other).get(row.accession_number);
            dirty.add(file); dirty.add(other);
            if (prev.filing_date <= row.filing_date) continue;
            months.get(other).delete(row.accession_number);
          }
          put(file, row);
        }
      }
    }
  }

  // rows → the in-memory months (written by flush()). Returns { added, changed, moved, unchanged }.
  // A filing date can differ between two reads of one accession when the SEC adjusts a filing date: EDGAR then lists
  // the filing in a second daily index. The daily path keeps the earlier date (an adjustment moves a date back);
  // rows from a quarterly data set are final and replace the date (authoritative: true).
  function merge(rows, { authoritative = false } = {}) {
    load();
    const res = { added: 0, changed: 0, moved: 0, unchanged: 0 };
    for (const r of rows) {
      const t = typed(r);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t.filing_date || '') || !t.accession_number) throw new Error('row without filing date or accession: ' + JSON.stringify(r).slice(0, 200));
      const oldFile = where.get(t.accession_number);
      const old = oldFile && months.get(oldFile).get(t.accession_number);
      if (old && !authoritative && old.filing_date < t.filing_date) t.filing_date = old.filing_date;
      if (old && authoritative) keepFilled(t, old);
      const file = monthFile(t.filing_date);
      if (!old) res.added++;
      else if (JSON.stringify(old) === JSON.stringify(t)) { res.unchanged++; continue; }
      else res.changed++;
      if (oldFile && oldFile !== file) { months.get(oldFile).delete(t.accession_number); dirty.add(oldFile); res.moved++; }
      put(file, t);
      dirty.add(file);
    }
    return res;
  }

  // A quarterly data set can leave a field empty that the row already has from the filing's XML (seen: issuer name,
  // state description, jurisdiction). An empty value does not replace a filled one, unless the row itself says why it
  // is empty: an indefinite amount, a first sale yet to occur. The name flags follow the name kept.
  function keepFilled(t, old) {
    const empty = (v) => v == null || v === '';
    let name = false;
    for (const c of COLUMNS) {
      if (!empty(t[c]) || empty(old[c])) continue;
      if ((c === 'total_offering_amount' && t.offering_indefinite) || (c === 'total_remaining' && t.remaining_indefinite) || (c === 'date_of_first_sale' && t.first_sale_yet_to_occur)) continue;
      t[c] = old[c];
      if (c === 'entity_name') name = true;
    }
    if (name) { t.vehicle = isVehicle(t.entity_name); t.family = family(t.entity_name) || null; }
  }

  // Writes the changed month files. A month left without rows loses its file.
  function flush() {
    for (const file of dirty) {
      const rows = [...(months.get(file) || new Map()).values()].sort(order);
      if (rows.length) writeAtomic(file, toCsv(COLUMNS, rows));
      else if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    const n = dirty.size;
    dirty.clear();
    return n;
  }

  function all() {
    load();
    const out = [];
    for (const m of months.values()) out.push(...m.values());
    return out.sort(order);
  }

  const has = (accession) => { load(); return where.has(accession); };
  const get = (accession) => { load(); const f = where.get(accession); return f ? months.get(f).get(accession) : null; };

  function writeLatest(rows) {
    const w = lastWindow(rows);
    const filings = [...w.rows].sort((a, b) => -order(a, b));
    const doc = {
      description: 'SEC Form D filings whose issuer states the investment fund type "Venture Capital Fund", filed in the 30 days up to the newest filing date in this dataset.',
      source: 'SEC EDGAR (public domain)',
      license: 'CC BY 4.0, attribution: FundingData (fundingdata.com)',
      columns: COLUMNS,
      from: w.from, to: w.to, count: filings.length, filings,
    };
    // one filing a line: compact, and a daily git diff shows the filings that changed
    const head = JSON.stringify({ ...doc, columns: [], filings: [] }, null, 1)
      .replace('"columns": []', '"columns": ' + JSON.stringify(COLUMNS)).replace(/\[\]\n\}$/, '[');
    writeAtomic(path.join(DATA, 'latest.json'), head + (filings.length ? '\n' + filings.map((f) => JSON.stringify(f)).join(',\n') + '\n' : '') + ']\n}\n');
    return doc;
  }

  function writeReadme(rows) {
    if (!fs.existsSync(README)) return false;
    const txt = fs.readFileSync(README, 'utf8');
    let next = replaceBlock(txt, 'composition', compositionSection(rows));
    next = replaceBlock(next, 'largest', largestSection(rows));
    if (next !== txt) writeAtomic(README, next);
    return next !== txt;
  }

  // latest.json and the README from the whole dataset
  function rebuild() {
    const rows = all();
    const latest = writeLatest(rows);
    writeReadme(rows);
    return { total: rows.length, latest: latest.count, from: latest.from, to: latest.to };
  }

  return { DATA, README, monthFile, load, merge, flush, all, has, get, writeLatest, writeReadme, rebuild };
}

// The last 30 days of filings, counted back from the newest filing date in the data (not from today), so the
// files change only when the data does.
function lastWindow(rows) {
  if (!rows.length) return { from: null, to: null, rows: [] };
  const to = rows.reduce((m, r) => (r.filing_date > m ? r.filing_date : m), '');
  const from = addDays(to, -(WINDOW_DAYS - 1));
  return { from, to, rows: rows.filter((r) => r.filing_date >= from && r.filing_date <= to) };
}

// ── README sections ───────────────────────────────────────────────────────────────────────────────────────────────
// Filer-supplied text in a README table: every Markdown / HTML metacharacter is backslash-escaped (CommonMark renders
// it literally), so a name cannot add a link, image, tag or table cell, nor end a generated block. GitHub also turns
// bare `x://`, `www.` and `a@b.c` text into links whatever the escapes, so a word joiner (U+2060, invisible) goes before
// `://`, inside every `www.` and before `@`. Only the README gets this; the CSV and JSON files keep the text as filed.
const WJ = '\u2060';
const md = (s) => String(s == null ? '' : s)
  .replace(/[\r\n]+/g, ' ')
  .replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => '\\' + c)
  .replace(/:\/\//g, WJ + '://')
  .replace(/(www)\./gi, '$1' + WJ + '.')
  .replace(/@/g, WJ + '@');

function replaceBlock(txt, name, body) {
  const start = `<!-- ${name}:start -->`, end = `<!-- ${name}:end -->`;
  const a = txt.indexOf(start), b = txt.indexOf(end);
  if (a < 0 || b < a) throw new Error(`README.md has no ${start} … ${end} block`);
  return txt.slice(0, a + start.length) + '\n' + body + '\n' + txt.slice(b);
}

const size = (r) => Math.max(r.total_offering_amount || 0, r.total_amount_sold || 0);
const usd = (v, indefinite) => (indefinite ? 'Indefinite' : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '');

// One row per issuer CIK (its latest filing in the window), largest first.
function largest(rows, n = TOP_N) {
  const byCik = new Map();
  for (const r of [...rows].sort(order)) byCik.set(r.cik, r);   // ascending → the latest filing wins
  return [...byCik.values()].filter((r) => size(r) > 0)
    .sort((a, b) => size(b) - size(a) || (a.filing_date < b.filing_date ? 1 : a.filing_date > b.filing_date ? -1 : 0) || (a.accession_number < b.accession_number ? -1 : 1))
    .slice(0, n);
}

function largestSection(rows) {
  const w = lastWindow(rows);
  if (!w.rows.length) return 'No filings in the dataset yet.';
  const top = largest(w.rows);
  const lines = [
    `Filed ${w.from} to ${w.to}: ${fmt(w.rows.length)} filings, of which ${fmt(w.rows.filter((r) => r.vehicle).length)} have a vehicle name and ${fmt(w.rows.filter((r) => r.amendment).length)} are amendments (D/A).`,
    `The ${top.length} issuers below have the largest offering amount or amount sold in that period (the larger of the two; one row per issuer, its latest filing). An offering amount is what the issuer says it may raise under this filing; it is not a closed fund.`,
    '',
    '| Filed | Issuer | Form | Offering (USD) | Sold (USD) | Investors | State or country | Vehicle name | Filing |',
    '|---|---|---|---:|---:|---:|---|---|---|',
    ...top.map((r) => `| ${r.filing_date} | ${md(r.entity_name)} | ${md(r.form_type)} | ${usd(r.total_offering_amount, r.offering_indefinite)} | ${usd(r.total_amount_sold)} | ${r.total_number_already_invested == null ? '' : r.total_number_already_invested} | ${md(r.state_or_country_description || r.state_or_country)} | ${r.vehicle ? 'yes' : ''} | [EDGAR](${r.filing_url}) |`),
  ];
  return lines.join('\n');
}

// "Friends of Erebor (C1), a series of Roll Up Vehicles, LP" → "Roll Up Vehicles, LP"
const platformOf = (name) => { const m = String(name || '').match(/\ba series of\s+(.+)$/i); return m ? m[1].replace(/[\s,.;:]+$/, '').trim() : null; };

function compositionSection(rows) {
  if (!rows.length) return 'No filings in the dataset yet.';
  const first = rows[0].filing_date, last = rows[rows.length - 1].filing_date;
  const d = rows.filter((r) => !r.amendment), veh = rows.filter((r) => r.vehicle);
  const series = rows.filter((r) => platformOf(r.entity_name));
  const plat = new Map();   // strict platform name → { n, spellings }
  for (const r of series) {
    const p = platformOf(r.entity_name), k = strictName(p);
    if (!plat.has(k)) plat.set(k, { n: 0, spell: new Map() });
    const e = plat.get(k); e.n++; e.spell.set(p, (e.spell.get(p) || 0) + 1);
  }
  const topPlat = [...plat.values()].sort((a, b) => b.n - a.n).slice(0, 5)
    .map((e) => `${md([...e.spell.entries()].sort((a, b) => b[1] - a[1])[0][0])} (${fmt(e.n)})`);
  const fam = new Map();
  for (const r of rows) if (r.family) fam.set(r.family, (fam.get(r.family) || 0) + 1);
  const single = [...fam.values()].filter((n) => n === 1).length;
  const issuers = new Set(rows.map((r) => r.cik)).size;
  const accs = new Set(rows.map((r) => r.accession_number));
  const amendments = rows.filter((r) => r.amendment);
  const prevOutside = amendments.filter((r) => r.previous_accession_number && !accs.has(r.previous_accession_number)).length;
  const prevNone = amendments.filter((r) => !r.previous_accession_number).length;
  const years = new Map();
  for (const r of rows) {
    const y = r.filing_date.slice(0, 4);
    if (!years.has(y)) years.set(y, { all: 0, d: 0, da: 0, veh: 0, plain: 0 });
    const e = years.get(y); e.all++; if (r.amendment) e.da++; else e.d++; if (r.vehicle) e.veh++; if (!r.amendment && !r.vehicle) e.plain++;
  }
  return [
    `${fmt(rows.length)} filings from ${fmt(issuers)} issuers (CIKs), filed ${first} to ${last}: ${fmt(d.length)} original notices (D) and ${fmt(rows.length - d.length)} amendments (D/A).`,
    '',
    `- ${fmt(veh.length)} filings (${pct(veh.length, rows.length)}) have a vehicle name (see Flags). ${fmt(series.length)} (${pct(series.length, rows.length)}) are "a series of" a platform entity; the platforms with the most series filings: ${topPlat.join(', ')}.`,
    `- ${fmt(d.filter((r) => !r.vehicle).length)} original notices (D) have no vehicle name.`,
    `- ${fmt(fam.size)} families (see Flags); ${fmt(single)} of them (${pct(single, fam.size)}) have a single filing.`,
    `- Of the ${fmt(amendments.length)} amendments (D/A), ${fmt(prevOutside)} ${prevOutside === 1 ? 'names' : 'name'} a previous accession number that is not in the dataset and ${fmt(prevNone)} ${prevNone === 1 ? 'names' : 'name'} none.`,
    '',
    '| Year | Filings | D | D/A | Vehicle name | D without vehicle name |',
    '|---|---:|---:|---:|---:|---:|',
    ...[...years.entries()].sort().map(([y, e]) => `| ${y} | ${fmt(e.all)} | ${fmt(e.d)} | ${fmt(e.da)} | ${fmt(e.veh)} | ${fmt(e.plain)} |`),
  ].join('\n');
}

module.exports = { ROOT, createStore, typed, readMonth, writeAtomic, lastWindow, largest, size, md, replaceBlock, platformOf, compositionSection, largestSection, addDays, order };
