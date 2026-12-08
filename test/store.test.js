'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { rowFromPrimaryDoc, COLUMNS } = require('../lib/formd');
const { toCsv } = require('../lib/csv');
const { createStore, largest, lastWindow, md, replaceBlock, platformOf, compositionSection } = require('../lib/store');
const { fx, tmpRoot } = require('./helpers');
const zlib = require('zlib');
const { exportCsvGz } = require('../lib/export');

const base = rowFromPrimaryDoc(fx('primary_doc_vc.xml'), { accession: '0009999901-26-000003', filingDate: '2026-12-04', formType: 'D/A' });
const mk = (o) => ({ ...base, ...o });
const files = (root) => {
  const out = [];
  const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else out.push(path.relative(root, p)); } };
  if (fs.existsSync(path.join(root, 'data'))) walk(path.join(root, 'data'));
  return out.sort();
};

test('one row per accession across months: a later read with a later date keeps the earlier date', () => {
  const root = tmpRoot();
  const s = createStore(root);
  s.merge([mk({ accession_number: '0002128400-26-000006', filing_date: '2026-10-06', total_amount_sold: 0 })]);
  s.flush();
  const m = createStore(root).merge([mk({ accession_number: '0002128400-26-000006', filing_date: '2026-11-27', total_amount_sold: 5 })]);
  assert.deepEqual(m, { added: 0, changed: 1, moved: 0, unchanged: 0 });
  const s2 = createStore(root);
  s2.merge([mk({ accession_number: '0002128400-26-000006', filing_date: '2026-11-27', total_amount_sold: 5 })]);
  s2.flush();
  const all = createStore(root).all();
  assert.equal(all.length, 1);
  assert.equal(all[0].filing_date, '2026-10-06');
  assert.equal(all[0].total_amount_sold, 5);   // the content of the newer read
  assert.deepEqual(files(root), ['data/2026/2026-10.csv']);
});

test('a data-set row is final: it moves the row to its filing date, and an emptied month loses its file', () => {
  const root = tmpRoot();
  const s = createStore(root);
  s.merge([mk({ accession_number: '0002143889-26-000003', filing_date: '2026-08-08' })]);
  s.flush();
  const s2 = createStore(root);
  const m = s2.merge([mk({ accession_number: '0002143889-26-000003', filing_date: '2026-07-07' })], { authoritative: true });
  s2.flush();
  assert.equal(m.moved, 1);
  assert.deepEqual(files(root), ['data/2026/2026-07.csv']);
  assert.equal(createStore(root).get('0002143889-26-000003').filing_date, '2026-07-07');
});

test('a data-set row does not blank a filled value; an indefinite amount or a first sale yet to occur still empties its field', () => {
  const root = tmpRoot();
  const s = createStore(root);
  const xmlRow = mk({ accession_number: '0009999901-26-000010', entity_name: 'Example Fund I, a series of Example Platform LLC' });
  s.merge([{ ...xmlRow, vehicle: true, family: 'example fund i a series of example platform' }]);
  s.flush();
  const blank = mk({
    accession_number: '0009999901-26-000010', entity_name: null, vehicle: false, family: null, state_or_country_description: null,
    jurisdiction_of_inc: null, clarification_of_response: null, is_40_act: null, previous_accession_number: null,
    total_offering_amount: null, offering_indefinite: true, date_of_first_sale: null, first_sale_yet_to_occur: true, total_amount_sold: 1,
  });
  const m = createStore(root).merge([blank], { authoritative: true });
  assert.equal(m.changed, 1);
  const s2 = createStore(root);
  s2.merge([blank], { authoritative: true });
  s2.flush();
  const r = createStore(root).get('0009999901-26-000010');
  assert.equal(r.entity_name, 'Example Fund I, a series of Example Platform LLC');
  assert.equal(r.vehicle, true);
  assert.equal(r.family, 'example fund i a series of example platform');
  assert.equal(r.state_or_country_description, 'CALIFORNIA');
  assert.equal(r.jurisdiction_of_inc, 'DELAWARE');
  assert.equal(r.clarification_of_response, base.clarification_of_response);
  assert.equal(r.is_40_act, false);
  assert.equal(r.previous_accession_number, '0009999901-26-000001');
  assert.equal(r.total_amount_sold, 1);                       // a filled new value still replaces the old one
  assert.equal(r.total_offering_amount, null);                // indefinite: no number, as the data set says
  assert.equal(r.offering_indefinite, true);
  assert.equal(r.date_of_first_sale, null);                   // yet to occur
  assert.equal(r.first_sale_yet_to_occur, true);
});

test('duplicates already on disk (two month files) are cleaned up: the earlier date stays', () => {
  const root = tmpRoot();
  const a = mk({ accession_number: '0002128400-26-000006', filing_date: '2026-10-06' });
  const b = mk({ accession_number: '0002128400-26-000006', filing_date: '2026-11-27' });
  const other = mk({ accession_number: '0009999901-26-000009', filing_date: '2026-11-27' });
  fs.mkdirSync(path.join(root, 'data', '2026'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/2026/2026-10.csv'), toCsv(COLUMNS, [a]));
  fs.writeFileSync(path.join(root, 'data/2026/2026-11.csv'), toCsv(COLUMNS, [b, other]));
  const s = createStore(root);
  assert.equal(s.all().length, 2);
  s.flush();
  const again = createStore(root).all();
  assert.deepEqual(again.map((r) => [r.accession_number, r.filing_date]), [['0002128400-26-000006', '2026-10-06'], ['0009999901-26-000009', '2026-11-27']]);
});

test('an unchanged row is not rewritten; no temporary file is left behind', () => {
  const root = tmpRoot();
  const s = createStore(root);
  s.merge([base]);
  assert.equal(s.flush(), 1);
  const s2 = createStore(root);
  assert.deepEqual(s2.merge([base]), { added: 0, changed: 0, moved: 0, unchanged: 1 });
  assert.equal(s2.flush(), 0);
  assert.ok(files(root).every((f) => !/\.tmp-/.test(f)), files(root).join(' '));
});

test('latest.json: 30 days up to the newest filing, newest first, typed values, column list', () => {
  const root = tmpRoot();
  const s = createStore(root);
  s.merge([
    mk({ accession_number: '0000000001-26-000001', filing_date: '2026-10-01' }),
    mk({ accession_number: '0000000001-26-000002', filing_date: '2026-11-05' }),
    mk({ accession_number: '0000000001-26-000003', filing_date: '2026-12-04', total_offering_amount: null, offering_indefinite: true, is_40_act: null }),
  ]);
  s.flush();
  s.rebuild();
  const txt = fs.readFileSync(path.join(root, 'data/latest.json'), 'utf8');
  const j = JSON.parse(txt);
  assert.deepEqual(Object.keys(j), ['description', 'source', 'license', 'columns', 'from', 'to', 'count', 'filings']);
  assert.deepEqual(j.columns, COLUMNS);
  assert.equal(j.from, '2026-11-05');
  assert.equal(j.to, '2026-12-04');
  assert.equal(j.count, 2);
  assert.deepEqual(j.filings.map((f) => f.accession_number), ['0000000001-26-000003', '0000000001-26-000002']);
  assert.deepEqual(Object.keys(j.filings[0]), COLUMNS);
  assert.equal(j.filings[0].total_offering_amount, null);
  assert.equal(j.filings[0].offering_indefinite, true);
  assert.equal(j.filings[0].is_40_act, null);
  assert.equal(j.filings[1].total_offering_amount, 150000000);
  for (const f of j.filings) for (const c of ['total_offering_amount', 'total_amount_sold', 'total_remaining']) assert.ok(f[c] === null || typeof f[c] === 'number', c);
  assert.equal(txt.split('\n').filter((l) => l.startsWith('{"accession_number"')).length, 2);   // one filing a line
});

test('README: both generated blocks are replaced, the text around them is kept, a second run changes nothing', () => {
  const root = tmpRoot();
  const readme = '# T\n\nintro\n\n<!-- composition:start -->\nold\n<!-- composition:end -->\n\nmiddle\n\n<!-- largest:start -->\nold\n<!-- largest:end -->\n\nend\n';
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  const s = createStore(root);
  s.merge([mk({ accession_number: '0000000001-26-000001', filing_date: '2026-12-04', entity_name: 'Evil <!-- largest:end --> Fund' })]);
  s.flush();
  s.rebuild();
  const out = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.ok(out.startsWith('# T\n\nintro\n\n<!-- composition:start -->\n1 filings'), out.slice(0, 120));
  assert.ok(out.includes('<!-- composition:end -->\n\nmiddle\n\n<!-- largest:start -->\nFiled 2026-11-05 to 2026-12-04'));
  assert.ok(out.endsWith('<!-- largest:end -->\n\nend\n'));
  assert.equal(out.split('<!-- largest:end -->').length, 2, 'filer text must not add a block marker');
  assert.equal(createStore(root).writeReadme(createStore(root).all()), false);
  assert.throws(() => replaceBlock('no markers', 'largest', 'x'), /largest:start/);
});

test('README table: one row per issuer, largest first, window from the newest filing', () => {
  const rows = [
    mk({ accession_number: 'a1', cik: '1', filing_date: '2026-10-01', total_offering_amount: 900e6 }),   // outside the 30 days
    mk({ accession_number: 'a2', cik: '2', filing_date: '2026-11-20', total_offering_amount: 100e6 }),
    mk({ accession_number: 'a3', cik: '2', filing_date: '2026-12-01', total_offering_amount: 120e6 }),   // same issuer, later
    mk({ accession_number: 'a4', cik: '3', filing_date: '2026-12-04', total_offering_amount: null, offering_indefinite: true, total_amount_sold: 300e6 }),
    mk({ accession_number: 'a5', cik: '4', filing_date: '2026-12-02', total_offering_amount: null, offering_indefinite: true, total_amount_sold: 0 }),
  ];
  const w = lastWindow(rows);
  assert.equal(w.from, '2026-11-05');
  assert.equal(w.to, '2026-12-04');
  assert.deepEqual(largest(w.rows).map((r) => r.accession_number), ['a4', 'a3']);
});

test('filer text cannot inject Markdown, HTML or links into the README', () => {
  const evil = 'Fund [click](https://evil.example) <img src=x> | cell <!-- largest:end --> `x` *y*';
  const out = md(evil);
  assert.ok(!/(^|[^\\])[[\]()<>|`*]/.test(out), out);
  assert.ok(!out.includes('<!--') && !out.includes('-->'), out);
  assert.equal(md('Capiton Fund VII GmbH & Co. KG - A'), 'Capiton Fund VII GmbH & Co. KG - A');   // & and - render as text in a cell
  // GitHub autolinks bare URLs and e-mail addresses even when escaped: each gets a word joiner.
  const linky = md('Fund https://x.example www.y.example _www.z.example *WWW.q.example a@b.example');
  assert.ok(!/https:\/\/|www\.|[^⁠]@/i.test(linky), linky);
});

test('composition: platforms of "a series of" names, families with one filing, years', () => {
  assert.equal(platformOf('Friends of Erebor (C1), a series of Roll Up Vehicles, LP'), 'Roll Up Vehicles, LP');
  assert.equal(platformOf('Example Ventures Fund VI'), null);
  const rows = [
    mk({ accession_number: '1', filing_date: '2025-03-01', entity_name: 'Deal A, a series of Platform One, LP', amendment: false, vehicle: true, family: 'deal a a series of platform one' }),
    mk({ accession_number: '2', filing_date: '2026-03-01', entity_name: 'Deal B, a series of Platform One LP', amendment: false, vehicle: true, family: 'deal b a series of platform one' }),
    mk({ accession_number: '3', filing_date: '2026-04-01', entity_name: 'Example Fund I', amendment: false, vehicle: false, family: 'example fund i' }),
    mk({ accession_number: '4', filing_date: '2026-05-01', entity_name: 'Example Fund I', amendment: true, vehicle: false, family: 'example fund i' }),
  ];
  const c = compositionSection(rows);
  assert.match(c, /^4 filings from 1 issuers \(CIKs\), filed 2025-03-01 to 2026-05-01: 3 original notices \(D\) and 1 amendments \(D\/A\)\./);
  assert.match(c, /2 \(50\.0 %\) are "a series of" a platform entity; the platforms with the most series filings: Platform One, LP \(2\)\./);
  assert.match(c, /- 1 original notices \(D\) have no vehicle name\./);
  assert.match(c, /- 3 families \(see Flags\); 2 of them \(66\.7 %\) have a single filing\./);
  assert.match(c, /- Of the 1 amendments \(D\/A\), 1 names a previous accession number that is not in the dataset and 0 name none\./);
  assert.match(c, /\| 2026 \| 3 \| 2 \| 1 \| 1 \| 1 \|/);
});

test('one-file download: every row of every month file in one gzipped CSV, one header, oldest first', () => {
  const root = tmpRoot();
  const s = createStore(root);
  s.merge([mk({ accession_number: '0009999901-26-000021', filing_date: '2026-12-01' }), mk({ accession_number: '0009999901-25-000022', filing_date: '2025-01-02' })]);
  s.flush();
  const out = path.join(root, 'out', 'vc-fund-form-d.csv.gz');
  assert.deepEqual(exportCsvGz(root, out).rows, 2);
  const csv = zlib.gunzipSync(fs.readFileSync(out)).toString('utf8');
  const months = ['data/2025/2025-01.csv', 'data/2026/2026-12.csv'].map((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n'));
  assert.equal(csv, [months[0][0], months[0][1], months[1][1], ''].join('\n'));
  assert.equal(csv.split('\n')[0], COLUMNS.join(','));
});
