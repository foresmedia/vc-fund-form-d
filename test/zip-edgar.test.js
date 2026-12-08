'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zip = require('../lib/zip');
const { readZip } = require('../lib/datasets');
const { retryAfterSeconds, pauseMs, HttpError, filingUrl, docUrl } = require('../lib/edgar');
const { makeZip, tsv } = require('./helpers');

test('zip: stored and deflated members are read back; folders in names are kept', () => {
  const big = 'ACCESSIONNUMBER\tX\n' + '0000000001-26-000001\tvalue\n'.repeat(2000);
  const buf = makeZip({ '2026Q4_d/A.tsv': 'stored text', '2026Q4_d/B.tsv': big, 'C.txt': Buffer.from([0, 1, 2]) });
  const e = zip.entries(buf);
  assert.deepEqual(e.map((x) => [x.name, x.method]), [['2026Q4_d/A.tsv', 0], ['2026Q4_d/B.tsv', 8], ['C.txt', 0]]);
  assert.equal(zip.read(buf, e[0]).toString(), 'stored text');
  assert.equal(zip.read(buf, e[1]).toString(), big);
  assert.deepEqual([...zip.read(buf, e[2])], [0, 1, 2]);
  assert.throws(() => zip.entries(Buffer.from('not a zip archive at all, just text')), /end of central directory/);
});

test('zip → data set: RELATEDPERSONS is not read', () => {
  const buf = makeZip({
    'q/FORMDSUBMISSION.tsv': tsv(['ACCESSIONNUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE'], [{ ACCESSIONNUMBER: '0000000001-26-000001', FILING_DATE: '01-OCT-2026', SUBMISSIONTYPE: 'D', TESTORLIVE: 'LIVE' }]),
    'q/ISSUERS.tsv': tsv(['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'CIK', 'ENTITYNAME'], [{ ACCESSIONNUMBER: '0000000001-26-000001', IS_PRIMARYISSUER_FLAG: 'YES', CIK: '1', ENTITYNAME: 'One Ventures I, L.P.' }]),
    'q/OFFERING.tsv': tsv(['ACCESSIONNUMBER', 'INVESTMENTFUNDTYPE', 'TOTALOFFERINGAMOUNT'], [{ ACCESSIONNUMBER: '0000000001-26-000001', INVESTMENTFUNDTYPE: 'Venture Capital Fund', TOTALOFFERINGAMOUNT: 'Indefinite' }]),
    'q/RELATEDPERSONS.tsv': 'ACCESSIONNUMBER\tFIRSTNAME\tLASTNAME\n0000000001-26-000001\tJane\tPlaceholderperson\n',
  });
  const { rows } = readZip(buf);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].offering_indefinite, true);
  assert.ok(!JSON.stringify(rows).includes('Placeholderperson'));
});

test('Retry-After: seconds or an HTTP date; the pause follows it (at most 2 minutes), else 2, 4, 8, 16 s', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  assert.equal(retryAfterSeconds('30'), 30);
  assert.equal(retryAfterSeconds('Tue, 08 Dec 2026 10:01:00 GMT', now), 60);
  assert.equal(retryAfterSeconds('soon'), null);
  assert.equal(retryAfterSeconds(undefined), null);
  assert.equal(pauseMs(new HttpError(429, 'u', 10), 0), 10000);
  assert.equal(pauseMs(new HttpError(429, 'u', 3600), 0), 120000);
  assert.equal(pauseMs(new HttpError(503, 'u'), 2), 8000);
});

test('EDGAR addresses', () => {
  assert.equal(filingUrl('0002128400', '0002128400-26-000006'), 'https://www.sec.gov/Archives/edgar/data/2128400/000212840026000006/0002128400-26-000006-index.htm');
  assert.equal(docUrl('1', '0000000001-26-000001', 'a b.xml'), 'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/a%20b.xml');
});
