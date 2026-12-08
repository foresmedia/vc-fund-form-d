'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { HttpError } = require('../lib/edgar');
const { primaryXml, readFilings } = require('../lib/daily');
const { runUpdate, runBackfill, dailyStart } = require('../lib/jobs');
const { createStore } = require('../lib/store');
const { createState } = require('../lib/state');
const { PAGE, quartersOnPage } = require('../lib/datasets');
const { fx, tmpRoot, fakeEdgar, makeZip, tsv } = require('./helpers');

const A = 'https://www.sec.gov/Archives/edgar';
const doc = (cik, acc, name = 'primary_doc.xml') => `${A}/data/${cik}/${acc.replace(/-/g, '')}/${name}`;
const QTR4 = `${A}/daily-index/2026/QTR4/index.json`;
const idxUrl = (d) => `${A}/daily-index/2026/QTR4/form.${d.replace(/-/g, '')}.idx`;
const dayList = (...days) => JSON.stringify({ directory: { item: days.map((d) => ({ name: `form.${d.replace(/-/g, '')}.idx` })) } });
const idxLine = (form, name, cik, day, acc) => `${form.padEnd(17)}${name.padEnd(62)}${cik.padEnd(12)}${day.replace(/-/g, '').padEnd(12)}edgar/data/${cik}/${acc}.txt`;
const vcXml = (cik, name) => fx('primary_doc_vc.xml').replace('<cik>0009999901</cik>', `<cik>${cik}</cik>`).replace('<entityName>Example Ventures Fund VI-A, L.P.</entityName>', `<entityName>${name}</entityName>`);
const quiet = { log: () => {}, warn: () => {} };
const ZIP_BASE = 'https://www.sec.gov/files/structureddata/data/form-d-data-sets/';

test('primary_doc.xml: a 404 under one issuer CIK is tried under the next, then the folder index.json', async () => {
  const acc = '0009999900-26-000002';
  const e1 = fakeEdgar({ [doc('9999902', acc)]: '<edgarSubmission/>' });
  assert.equal(await primaryXml(['9999900', '9999902'], acc, e1.get), '<edgarSubmission/>');
  assert.deepEqual(e1.calls, [doc('9999900', acc), doc('9999900', acc, 'index.json'), doc('9999902', acc)]);
  const e2 = fakeEdgar({ [doc('9999900', acc, 'index.json')]: JSON.stringify({ directory: { item: [{ name: 'xslFormDX01' }, { name: 'form_d.xml' }] } }), [doc('9999900', acc, 'form_d.xml')]: 'X' });
  assert.equal(await primaryXml(['9999900'], acc, e2.get), 'X');
});

test('unreadable (404, no XML, not a Form D) vs failed (server error)', async () => {
  const entries = ['0000000001-26-000001', '0000000002-26-000001', '0000000003-26-000001', '0000000004-26-000001', '0000000005-26-000001']
    .map((acc, i) => ({ accession: acc, filingDate: '2026-12-04', formType: 'D', ciks: [String(i + 1)] }));
  const e = fakeEdgar({
    // 1: nothing at all → 404 → unreadable
    [doc('2', entries[1].accession, 'index.json')]: JSON.stringify({ directory: { item: [{ name: 'notes.txt' }] } }),   // 2: no XML → unreadable
    [doc('3', entries[2].accession)]: '<html>gone</html>',                                                                   // 3: not a Form D → unreadable
    [doc('4', entries[3].accession)]: new HttpError(503, 'x'),                                                               // 4: server error → failed
    [doc('5', entries[4].accession)]: vcXml('5', 'Five Ventures I, L.P.'),                                                  // 5: read
  });
  const r = await readFilings(entries, { get: e.get, concurrency: 2 });
  assert.deepEqual(r.unreadable.map((x) => x.entry.accession).sort(), [entries[0], entries[1], entries[2]].map((x) => x.accession));
  assert.deepEqual(r.failed.map((x) => x.entry.accession), [entries[3].accession]);
  assert.deepEqual(r.rows.map((x) => x.cik), ['5']);
});

test('a day with a failed filing is not marked done; the next run reads it again; missing days are found from the daily start', async () => {
  const root = tmpRoot();
  const day1 = '2026-12-03', day2 = '2026-12-04';
  const acc1 = '0000000011-26-000001', acc2 = '0000000012-26-000001';
  let down = true;
  const routes = {
    [QTR4]: dayList('2026-10-01', day1, day2),
    [idxUrl('2026-10-01')]: 'header\n',
    [idxUrl(day1)]: idxLine('D', 'Eleven Ventures I, L.P.', '11', day1, acc1) + '\n',
    [idxUrl(day2)]: idxLine('D', 'Twelve Ventures I, L.P.', '12', day2, acc2) + '\n',
    [doc('11', acc1)]: vcXml('11', 'Eleven Ventures I, L.P.'),
    [doc('12', acc2)]: () => (down ? new HttpError(500, 'x') : vcXml('12', 'Twelve Ventures I, L.P.')),
  };
  const e = fakeEdgar(routes);
  const r1 = await runUpdate({ root, get: e.get, today: '2026-12-08', reconcile: false, ...quiet });
  assert.deepEqual(r1.failedDays.map((f) => f[0]), [day2]);
  assert.deepEqual([...createState(root).days()].sort(), ['2026-10-01', day1]);
  assert.deepEqual(createStore(root).all().map((x) => x.cik), ['11']);
  down = false;
  const e2 = fakeEdgar(routes);
  const r2 = await runUpdate({ root, get: e2.get, today: '2026-12-08', reconcile: false, ...quiet });
  assert.deepEqual(r2.days, [day2]);   // only the day not done, not a fixed look-back window
  assert.deepEqual(r2.failedDays, []);
  assert.deepEqual(createStore(root).all().map((x) => x.cik), ['11', '12']);
  assert.deepEqual([...createState(root).days()].sort(), ['2026-10-01', day1, day2]);
});

test('unreadable filings are retried for 7 days after first seen, then left', async () => {
  const root = tmpRoot();
  const st = createState(root);
  const fresh = { accession_number: '0000000021-26-000001', index_day: '2026-12-04', filing_date: '2026-12-04', form_type: 'D', first_seen: '2026-12-05', ciks: ['21'], reason: 'HTTP 404' };
  const old = { ...fresh, accession_number: '0000000022-26-000001', first_seen: '2026-11-30', ciks: ['22'] };
  st.writeUnreadable(new Map([[fresh.accession_number, fresh], [old.accession_number, old]]));
  fs.writeFileSync(path.join(root, 'state', 'datasets.txt'), '2026q4\n');   // daily start 2027-01-01: no index days in range
  const e = fakeEdgar({ [doc('21', fresh.accession_number)]: vcXml('21', 'Twenty One Ventures, L.P.'), [doc('22', old.accession_number)]: vcXml('22', 'x') });
  await runUpdate({ root, get: e.get, today: '2026-12-08', to: '2026-12-08', from: '2026-12-08', reconcile: false, ...quiet });
  assert.ok(e.calls.includes(doc('21', fresh.accession_number)));
  assert.ok(!e.calls.some((u) => u.includes('/22/')), 'a filing first seen more than 7 days ago is not retried');
  assert.deepEqual([...createState(root).unreadable().keys()], [old.accession_number]);
  assert.deepEqual(createStore(root).all().map((x) => x.cik), ['21']);
});

test('reconcile: a newly published quarterly data set replaces the daily rows of its quarter; daily-only rows are kept and reported', async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'datasets.txt'), '2026q3\n');
  assert.equal(dailyStart(createState(root).datasets()), '2026-10-01');
  const s = createStore(root);
  const daily = (acc, day, name) => ({ ...require('../lib/formd').rowFromPrimaryDoc(vcXml(acc.slice(3, 10).replace(/^0+/, ''), name), { accession: acc, filingDate: day, formType: 'D' }) });
  s.merge([daily('0002128400-26-000006', '2026-11-27', 'Sofeon Like Fund I, LP'), daily('0000000031-26-000001', '2026-11-02', 'Daily Only Fund, LP')]);
  s.flush();
  const zipBuf = makeZip({
    '2026Q4_d/FORMDSUBMISSION.tsv': tsv(['ACCESSIONNUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE'], [{ ACCESSIONNUMBER: '0002128400-26-000006', FILING_DATE: '06-OCT-2026', SUBMISSIONTYPE: 'D', TESTORLIVE: 'LIVE' }]),
    '2026Q4_d/ISSUERS.tsv': tsv(['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'ISSUER_SEQ_KEY', 'CIK', 'ENTITYNAME'], [{ ACCESSIONNUMBER: '0002128400-26-000006', IS_PRIMARYISSUER_FLAG: 'YES', ISSUER_SEQ_KEY: '1', CIK: '0002128400', ENTITYNAME: 'Sofeon Like Fund I, LP' }]),
    '2026Q4_d/OFFERING.tsv': tsv(['ACCESSIONNUMBER', 'INVESTMENTFUNDTYPE', 'ISAMENDMENT', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD', 'TOTALREMAINING', 'YETTOOCCUR'], [{ ACCESSIONNUMBER: '0002128400-26-000006', INVESTMENTFUNDTYPE: 'Venture Capital Fund', ISAMENDMENT: 'false', TOTALOFFERINGAMOUNT: '40000000', TOTALAMOUNTSOLD: '0', TOTALREMAINING: '40000000', YETTOOCCUR: 'true' }]),
  });
  const page = '<a href="/files/structureddata/data/form-d-data-sets/2026q4_d_0.zip">Q4</a> <a href="/files/structureddata/data/form-d-data-sets/2026q3_d.zip">Q3</a>';
  const zipUrl = 'https://www.sec.gov/files/structureddata/data/form-d-data-sets/2026q4_d_0.zip';
  const warnings = [];
  const e = fakeEdgar({ [PAGE]: page, [zipUrl]: zipBuf, [`${A}/daily-index/2027/QTR1/index.json`]: dayList() });
  const r = await runUpdate({ root, get: e.get, today: '2027-01-02', log: () => {}, warn: (m) => warnings.push(m) });
  assert.deepEqual(r.failedDays, []);
  const rows = createStore(root).all();
  assert.equal(createStore(root).get('0002128400-26-000006').filing_date, '2026-10-06');
  assert.equal(rows.length, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 daily-path row\(s\) are not in the data set \(kept\): 0000000031-26-000001/);
  assert.ok(createState(root).datasets().has('2026q4'));
  assert.equal(dailyStart(createState(root).datasets()), '2027-01-01');
});

test('data set page: every quarter, including "_d_0.zip" names, oldest first', () => {
  const q = quartersOnPage('<a href="/x/2026q3_d.zip"></a><a href="/y/2013q1_d_0.zip"></a><a href="/x/2026q3_d.zip"></a>');
  assert.deepEqual(q.map((x) => x.quarter), ['2013q1', '2026q3']);
  assert.equal(q[0].url, 'https://www.sec.gov/y/2013q1_d_0.zip');
});

test('data set rows with an empty issuer name, state description or jurisdiction take those fields from the filing XML', async () => {
  const root = tmpRoot();
  const accs = { a: '0000000041-21-000001', b: '0000000042-20-000001', c: '0000000043-09-000001', d: '0000000044-21-000001', e: '0000000045-21-000001' };
  const iss = [
    { ACCESSIONNUMBER: accs.a, CIK: '41', ENTITYNAME: '', CITY: 'Example City', STATEORCOUNTRY: 'CA', STATEORCOUNTRYDESCRIPTION: '', JURISDICTIONOFINC: '' },
    { ACCESSIONNUMBER: accs.b, CIK: '42', ENTITYNAME: 'Beta Ventures LP', CITY: 'Example City', STATEORCOUNTRY: 'CA', STATEORCOUNTRYDESCRIPTION: '', JURISDICTIONOFINC: 'DE' },
    { ACCESSIONNUMBER: accs.c, CIK: '43', ENTITYNAME: 'Gamma Ventures LP', CITY: 'Example City', STATEORCOUNTRY: 'CA', STATEORCOUNTRYDESCRIPTION: '', JURISDICTIONOFINC: 'DE' },
    { ACCESSIONNUMBER: accs.d, CIK: '44', ENTITYNAME: '', CITY: 'Example City', STATEORCOUNTRY: 'WA', STATEORCOUNTRYDESCRIPTION: '', JURISDICTIONOFINC: '' },
    { ACCESSIONNUMBER: accs.e, CIK: '45', ENTITYNAME: 'Epsilon Ventures LP', CITY: 'Example City', STATEORCOUNTRY: 'CA', STATEORCOUNTRYDESCRIPTION: 'CALIFORNIA', JURISDICTIONOFINC: 'DELAWARE' },
  ].map((r) => ({ ...r, IS_PRIMARYISSUER_FLAG: 'YES', ISSUER_SEQ_KEY: '1' }));
  const ids = Object.values(accs);
  const zipBuf = makeZip({
    '2021Q4_d/FORMDSUBMISSION.tsv': tsv(['ACCESSIONNUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE'], ids.map((a) => ({ ACCESSIONNUMBER: a, FILING_DATE: '01-DEC-2021', SUBMISSIONTYPE: 'D', TESTORLIVE: 'LIVE' }))),
    '2021Q4_d/ISSUERS.tsv': tsv(['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'ISSUER_SEQ_KEY', 'CIK', 'ENTITYNAME', 'CITY', 'STATEORCOUNTRY', 'STATEORCOUNTRYDESCRIPTION', 'JURISDICTIONOFINC'], iss),
    '2021Q4_d/OFFERING.tsv': tsv(['ACCESSIONNUMBER', 'INVESTMENTFUNDTYPE', 'ISAMENDMENT', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD', 'TOTALREMAINING', 'YETTOOCCUR'], ids.map((a) => ({ ACCESSIONNUMBER: a, INVESTMENTFUNDTYPE: 'Venture Capital Fund', ISAMENDMENT: 'false', TOTALOFFERINGAMOUNT: '1000000', TOTALAMOUNTSOLD: '0', TOTALREMAINING: '1000000', YETTOOCCUR: 'true' }))),
  });
  const codesOnly = (xml) => xml.replace(/<stateOrCountryDescription>[^<]*<\/stateOrCountryDescription>/, '').replace('<jurisdictionOfInc>DELAWARE</jurisdictionOfInc>', '<jurisdictionOfInc>DE</jurisdictionOfInc>');
  const e = fakeEdgar({
    [PAGE]: `<a href="/files/structureddata/data/form-d-data-sets/2021q4_d.zip">Q4</a>`,
    [ZIP_BASE + '2021q4_d.zip']: zipBuf,
    [doc('41', accs.a)]: vcXml('41', 'Alpha Fund I, a series of Alpha Platform, LP'),
    [doc('42', accs.b)]: vcXml('42', 'Beta Ventures LP'),
    [doc('43', accs.c)]: codesOnly(vcXml('43', 'Gamma Ventures LP')),
    // d: no XML on EDGAR (404) → the data set's values stay
  });
  const warnings = [];
  const r = await runBackfill({ root, get: e.get, quarters: ['2021q4'], log: () => {}, warn: (m) => warnings.push(m) });
  assert.deepEqual(r.filled, [
    { accession: accs.a, columns: ['entity_name', 'state_or_country_description', 'jurisdiction_of_inc'] },
    { accession: accs.b, columns: ['state_or_country_description', 'jurisdiction_of_inc'] },
  ]);
  assert.deepEqual(r.fillFailed.map((x) => x.accession), [accs.d]);
  assert.equal(warnings.length, 1);
  assert.ok(!e.calls.some((u) => u.includes('/45/')), 'a complete data-set row is not looked up');
  const st = createStore(root);
  const a = st.get(accs.a), b = st.get(accs.b), c = st.get(accs.c), d = st.get(accs.d);
  assert.deepEqual([a.entity_name, a.state_or_country, a.state_or_country_description, a.jurisdiction_of_inc, a.vehicle, a.family],
    ['Alpha Fund I, a series of Alpha Platform, LP', 'CA', 'CALIFORNIA', 'DELAWARE', true, 'alpha fund i a series of alpha platform']);
  assert.deepEqual([b.state_or_country_description, b.jurisdiction_of_inc], ['CALIFORNIA', 'DELAWARE']);
  assert.deepEqual([c.state_or_country_description, c.jurisdiction_of_inc], [null, 'DE']);   // the XML has only the codes: as filed
  assert.deepEqual([d.entity_name, d.state_or_country, d.jurisdiction_of_inc], [null, 'WA', null]);
});

test('a filing that fails in 3 runs moves to unreadable.tsv and its day is marked done', async () => {
  const root = tmpRoot();
  const day = '2026-12-04';
  const acc1 = '0000000051-26-000001', acc2 = '0000000052-26-000001';
  let run = 0;
  const routes = {
    [QTR4]: dayList('2026-10-01', day),
    [idxUrl('2026-10-01')]: 'header\n',
    [idxUrl(day)]: [idxLine('D', 'Fifty One Fund, L.P.', '51', day, acc1), idxLine('D', 'Fifty Two Fund, L.P.', '52', day, acc2)].join('\n') + '\n',
    [doc('51', acc1)]: () => new HttpError(403, 'x'),                                                        // always refused
    [doc('52', acc2)]: () => (run === 1 ? new HttpError(503, 'x') : vcXml('52', 'Fifty Two Fund, L.P.')),   // fails once
  };
  const go = async () => { run++; return runUpdate({ root, get: fakeEdgar(routes).get, today: '2026-12-08', reconcile: false, ...quiet }); };
  const r1 = await go();
  assert.deepEqual(r1.failedDays.map((f) => f[0]), [day]);
  assert.deepEqual([...createState(root).failures().values()].map((f) => [f.accession_number, f.runs]), [[acc1, 1], [acc2, 1]]);
  const r2 = await go();
  assert.deepEqual(r2.failedDays.map((f) => f[0]), [day]);
  assert.deepEqual([...createState(root).failures().values()].map((f) => [f.accession_number, f.runs]), [[acc1, 2]]);   // acc2 read now
  const r3 = await go();
  assert.deepEqual(r3.failedDays, []);
  assert.ok(createState(root).days().has(day));
  assert.equal(createState(root).failures().size, 0);
  assert.ok(!fs.existsSync(path.join(root, 'state', 'failures.tsv')));
  const u = createState(root).unreadable().get(acc1);
  assert.match(u.reason, /^failed in 3 runs: HTTP 403/);
  assert.equal(u.first_seen, '2026-12-08');
  const r4 = await go();   // the day is not read again; the filing is retried as an unreadable one
  assert.deepEqual(r4.days, []);
  assert.ok(createState(root).unreadable().has(acc1));
  assert.deepEqual(createStore(root).all().map((x) => x.cik), ['52']);
});

test('a run that stops with an error still rewrites latest.json and the README from the month files', async () => {
  const root = tmpRoot();
  const st = createState(root);
  const u = { accession_number: '0000000061-26-000001', index_day: '2026-12-04', filing_date: '2026-12-04', form_type: 'D', first_seen: '2026-12-05', ciks: ['61'], reason: 'HTTP 404' };
  st.writeUnreadable(new Map([[u.accession_number, u]]));
  const readme = '# x\n<!-- composition:start -->\nold\n<!-- composition:end -->\n<!-- largest:start -->\nold\n<!-- largest:end -->\n';
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  const e = fakeEdgar({ [doc('61', u.accession_number)]: vcXml('61', 'Sixty One Ventures, L.P.'), [QTR4]: new HttpError(500, QTR4) });
  await assert.rejects(runUpdate({ root, get: e.get, today: '2026-12-08', reconcile: false, ...quiet }), /HTTP 500/);
  const latest = JSON.parse(fs.readFileSync(path.join(root, 'data', 'latest.json'), 'utf8'));
  assert.deepEqual(latest.filings.map((f) => f.accession_number), [u.accession_number]);
  const after = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(after, /1 filings from 1 issuers/);
  assert.match(after, /Sixty One Ventures/);
});
