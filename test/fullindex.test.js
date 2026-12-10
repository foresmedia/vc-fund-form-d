'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HttpError } = require('../lib/edgar');
const { lastReceived, parseFullIndex, fullIndexUrl } = require('../lib/fullindex');
const { runUpdate, weekdays } = require('../lib/jobs');
const { createStore } = require('../lib/store');
const { createState } = require('../lib/state');
const { fx, tmpRoot, fakeEdgar } = require('./helpers');

const A = 'https://www.sec.gov/Archives/edgar';
const doc = (cik, acc, name = 'primary_doc.xml') => `${A}/data/${cik}/${acc.replace(/-/g, '')}/${name}`;
const QTR4 = `${A}/daily-index/2026/QTR4/index.json`;
const FULL4 = `${A}/full-index/2026/QTR4/form.idx`;
const idxUrl = (d) => `${A}/daily-index/2026/QTR4/form.${d.replace(/-/g, '')}.idx`;
const dayList = (...days) => JSON.stringify({ directory: { item: days.map((d) => ({ name: `form.${d.replace(/-/g, '')}.idx` })) } });
const idxLine = (form, name, cik, day, acc) => `${form.padEnd(17)}${name.padEnd(62)}${cik.padEnd(12)}${day.replace(/-/g, '').padEnd(12)}edgar/data/${cik}/${acc}.txt`;
const fullLine = (form, name, cik, day, acc) => `${form.padEnd(17)}${name.padEnd(62)}${cik.padEnd(12)}${day.padEnd(12)}edgar/data/${cik}/${acc}.txt         `;
const fullIdx = (received, lines) => `Description:           Master Index of EDGAR Dissemination Feed by Form Type\nLast Data Received:    ${received}\nComments:              webmaster@sec.gov\n\n` + lines.join('\n') + '\n';
const vcXml = (cik, name) => fx('primary_doc_vc.xml').replace('<cik>0009999901</cik>', `<cik>${cik}</cik>`).replace('<entityName>Example Ventures Fund VI-A, L.P.</entityName>', `<entityName>${name}</entityName>`);
const collect = () => { const logs = [], warnings = []; return { logs, warnings, log: (...a) => logs.push(a.join(' ')), warn: (m) => warnings.push(m) }; };

// accessions in the fixture full-index-form.idx
const ACC7 = '0009999910-26-000001', ACC8 = '0009999901-26-000004', ACC9 = '0009999912-26-000001';

test('full index: "Last Data Received", the days with any filing, Form D / D/A entries with dashed dates', () => {
  const fi = parseFullIndex(fx('full-index-form.idx'));
  assert.equal(fi.lastReceived, '2026-12-09');
  assert.deepEqual([...fi.filingDays].sort(), ['2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09']);
  assert.deepEqual(fi.entries.map((e) => [e.formType, e.accession, e.filingDate, e.ciks.join(' ')]), [
    ['D', ACC7, '2026-12-07', '9999910 9999911'],
    ['D', ACC9, '2026-12-09', '9999912'],
    ['D', '0009999913-26-000001', '2026-12-04', '9999913'],
    ['D/A', ACC8, '2026-12-08', '9999901'],
  ]);
  assert.equal(fi.entries[1].names[0], 'Fund  With  Spaces 3');
  assert.equal(lastReceived('Last Data Received:    Dec 4, 2026'), null);   // the daily index's short month: not a full index
  assert.equal(lastReceived('Description: x\n'), null);
  assert.equal(fullIndexUrl('2026/QTR4'), FULL4);
});

test('weekdays: Monday to Friday, both ends included', () => {
  assert.deepEqual(weekdays('2026-12-04', '2026-12-08'), ['2026-12-04', '2026-12-07', '2026-12-08']);
  assert.deepEqual(weekdays('2026-12-05', '2026-12-06'), []);
  assert.deepEqual(weekdays('2026-12-09', '2026-12-08'), []);
});

test('weekdays without a daily index are read from the full index; when the daily index appears, the day is read from it, one row per accession', async () => {
  const root = tmpRoot();
  const routes = {
    [QTR4]: dayList('2026-12-03', '2026-12-04'),
    [idxUrl('2026-12-03')]: 'header\n',
    [idxUrl('2026-12-04')]: 'header\n',
    [FULL4]: fx('full-index-form.idx'),
    [doc('9999910', ACC7)]: vcXml('9999910', 'Example Ventures Fund VII, L.P.'),
    [doc('9999901', ACC8)]: fx('primary_doc_pe.xml'),                                // not a venture capital fund
    [doc('9999912', ACC9)]: vcXml('9999912', 'Fund With Spaces 3, L.P.'),
  };
  const c1 = collect(), e1 = fakeEdgar(routes);
  const r1 = await runUpdate({ root, get: e1.get, today: '2026-12-11', from: '2026-12-03', reconcile: false, log: c1.log, warn: c1.warn });
  assert.deepEqual(r1.days, ['2026-12-03', '2026-12-04']);
  assert.deepEqual(r1.fullIndexDays, ['2026-12-07', '2026-12-08', '2026-12-09']);
  assert.deepEqual(r1.failedDays, []);
  assert.equal(e1.calls.filter((u) => u === FULL4).length, 1, 'one full-index request for the quarter');
  assert.ok(!e1.calls.includes(doc('9999913', '0009999913-26-000001')), 'a day read from its daily index is not read from the full index');
  assert.deepEqual(createStore(root).all().map((x) => [x.filing_date, x.accession_number]), [['2026-12-07', ACC7], ['2026-12-09', ACC9]]);
  assert.deepEqual([...createState(root).days()].sort(), ['2026-12-03', '2026-12-04']);
  assert.deepEqual([...createState(root).fullIndexDays()].sort(), ['2026-12-07', '2026-12-08', '2026-12-09']);
  assert.equal(c1.warnings.length, 3);
  assert.match(c1.warnings[0], /^2026-12-07: EDGAR has not published this day's daily index; its 1 Form D filings were read from the full index 2026\/QTR4$/);
  assert.ok(c1.logs.some((l) => /^2026-12-10: no daily index; the full index has filings up to 2026-12-09/.test(l)), 'a day after "Last Data Received" waits');

  // the next run: nothing new, no full-index request
  const e2 = fakeEdgar(routes);
  const r2 = await runUpdate({ root, get: e2.get, today: '2026-12-11', from: '2026-12-03', to: '2026-12-09', reconcile: false, ...collect() });
  assert.deepEqual([r2.days, r2.fullIndexDays, r2.failedDays], [[], [], []]);
  assert.ok(!e2.calls.includes(FULL4));

  // EDGAR publishes the daily index of 2026-12-07, with one filing the full index did not have
  const acc7b = '0009999915-26-000001';
  routes[QTR4] = dayList('2026-12-03', '2026-12-04', '2026-12-07');
  routes[idxUrl('2026-12-07')] = [idxLine('D', 'Example Ventures Fund VII, L.P.', '9999910', '2026-12-07', ACC7), idxLine('D', 'Example Ventures Fund VII QP, L.P.', '9999911', '2026-12-07', ACC7),
    idxLine('D', 'Late Example Fund, L.P.', '9999915', '2026-12-07', acc7b)].join('\n') + '\n';
  routes[doc('9999915', acc7b)] = vcXml('9999915', 'Late Example Fund, L.P.');
  const c3 = collect(), e3 = fakeEdgar(routes);
  const r3 = await runUpdate({ root, get: e3.get, today: '2026-12-11', from: '2026-12-03', to: '2026-12-09', reconcile: false, log: c3.log, warn: c3.warn });
  assert.deepEqual([r3.days, r3.fullIndexDays, r3.failedDays], [['2026-12-07'], [], []]);
  assert.deepEqual([r3.totals.added, r3.totals.vc], [1, 2]);
  assert.ok(c3.logs.some((l) => /^2026-12-07 \(daily index; read from the full index by an earlier run\): 2 Form D filings, 2 venture capital fund, 1 new, 0 changed$/.test(l)));
  assert.deepEqual(createStore(root).all().map((x) => x.accession_number), [ACC7, acc7b, ACC9]);
  assert.deepEqual([...createState(root).days()].sort(), ['2026-12-03', '2026-12-04', '2026-12-07']);
  assert.deepEqual([...createState(root).fullIndexDays()].sort(), ['2026-12-08', '2026-12-09']);
  assert.ok(!e3.calls.includes(FULL4));
});

test('a listed daily index that EDGAR refuses (403) is read from the full index; without the full index the day fails as before', async () => {
  const routes = {
    [QTR4]: dayList('2026-12-07'),
    [idxUrl('2026-12-07')]: new HttpError(403, idxUrl('2026-12-07')),
    [FULL4]: fx('full-index-form.idx'),
    [doc('9999910', ACC7)]: vcXml('9999910', 'Example Ventures Fund VII, L.P.'),
  };
  const root = tmpRoot();
  const r = await runUpdate({ root, get: fakeEdgar(routes).get, today: '2026-12-08', from: '2026-12-07', reconcile: false, ...collect() });
  assert.deepEqual([r.days, r.fullIndexDays, r.failedDays], [['2026-12-07'], ['2026-12-07'], []]);
  assert.deepEqual(createStore(root).all().map((x) => x.accession_number), [ACC7]);

  const root2 = tmpRoot();
  const e2 = fakeEdgar(routes);
  const r2 = await runUpdate({ root: root2, get: e2.get, today: '2026-12-08', from: '2026-12-07', reconcile: false, fullIndex: false, ...collect() });
  assert.deepEqual(r2.failedDays.map((f) => f[0]), ['2026-12-07']);
  assert.match(r2.failedDays[0][1], /HTTP 403/);
  assert.ok(!e2.calls.includes(FULL4));
});

test('a weekday with no filing of any form in the full index (EDGAR closed) is recorded and not looked up again; a full-index error fails the gap days', async () => {
  const root = tmpRoot();
  const full = fullIdx('November 27, 2026', [
    fullLine('D', 'Example Ventures Fund VIII, L.P.', '9999920', '2026-11-25', '0009999920-26-000001'),
    fullLine('8-K', 'Some Listed Co', '12345', '2026-11-27', '0000012345-26-000012'),
  ]);
  const routes = { [QTR4]: dayList('2026-11-25', '2026-11-27'), [idxUrl('2026-11-25')]: 'header\n', [idxUrl('2026-11-27')]: 'header\n', [FULL4]: full };
  const c = collect();
  const r = await runUpdate({ root, get: fakeEdgar(routes).get, today: '2026-12-01', from: '2026-11-25', reconcile: false, log: c.log, warn: c.warn });
  assert.deepEqual([r.fullIndexDays, r.failedDays, c.warnings], [[], [], []]);
  assert.deepEqual([...createState(root).fullIndexDays()], ['2026-11-26']);   // Thanksgiving
  assert.ok(c.logs.some((l) => /^2026-11-26: no daily index and no filing of any form in the full index \(EDGAR closed\)/.test(l)));
  assert.ok(c.logs.some((l) => /^2026-11-30: no daily index; the full index has filings up to 2026-11-27/.test(l)));
  assert.ok(!c.logs.some((l) => /2026-11-25: no daily index|2026-11-25 \(full index\)/.test(l)), 'a day with a daily index is not taken from the full index');

  routes[FULL4] = new HttpError(500, FULL4);
  const r2 = await runUpdate({ root, get: fakeEdgar(routes).get, today: '2026-12-01', from: '2026-11-25', reconcile: false, ...collect() });
  assert.deepEqual(r2.failedDays, [['2026-11-30', `full index 2026/QTR4: HTTP 500 for ${FULL4}`]]);   // 11-26 is not asked for again
});
