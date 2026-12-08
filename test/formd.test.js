'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rowFromPrimaryDoc, parsePrimaryDoc, parseDataset, parseTsv, COLUMNS, isoDay, amount, xmlText } = require('../lib/formd');
const { parseFormIndex } = require('../lib/dailyindex');
const { toCsv, parseCsv } = require('../lib/csv');
const { typed } = require('../lib/store');
const { fx, tsv } = require('./helpers');

const meta = { accession: '0009999901-26-000003', filingDate: '2026-12-04', formType: 'D/A' };

test('primary_doc.xml → row: every column', () => {
  const r = rowFromPrimaryDoc(fx('primary_doc_vc.xml'), meta);
  assert.deepEqual(Object.keys(r), COLUMNS);
  assert.deepEqual(r, {
    accession_number: '0009999901-26-000003', filing_date: '2026-12-04', form_type: 'D/A', amendment: true,
    previous_accession_number: '0009999901-26-000001',
    cik: '9999901', entity_name: 'Example Ventures Fund VI-A, L.P.', issuer_city: 'Example City', state_or_country: 'CA',
    state_or_country_description: 'CALIFORNIA', jurisdiction_of_inc: 'DELAWARE',
    co_issuer_ciks: '9999907', co_issuer_names: 'Example Ventures Fund VI QP, L.P.',   // a ';' inside a name becomes ','
    investment_fund_type: 'Venture Capital Fund', is_40_act: false, federal_exemptions: '06b;3C;3C.1',
    total_offering_amount: 150000000, offering_indefinite: false, total_amount_sold: 42500000, total_remaining: 107500000,
    remaining_indefinite: false,
    clarification_of_response: 'The General Partner may accept more or less than the Total Offering Amount.',   // Item 13 only
    date_of_first_sale: '2026-09-22', first_sale_yet_to_occur: false, minimum_investment_accepted: 250000,
    has_non_accredited_investors: false, total_number_already_invested: 37,
    vehicle: false, family: 'example ventures fund vi',
    filing_url: 'https://www.sec.gov/Archives/edgar/data/9999901/000999990126000003/0009999901-26-000003-index.htm',
  });
});

test('related persons and signers never reach a row', () => {
  for (const f of ['primary_doc_vc.xml', 'primary_doc_coissuer.xml']) {
    const doc = parsePrimaryDoc(fx(f));
    const r = rowFromPrimaryDoc(fx(f), { ...meta, ciks: ['1'] });
    for (const s of [JSON.stringify(doc), JSON.stringify(r), toCsv(COLUMNS, [r])]) {
      assert.ok(!/Placeholderperson|Jane|Private Road|Hometown|Unit 0/.test(s), `${f}: a related-person value leaked: ${s.slice(0, 200)}`);
    }
  }
});

test('a real EDGAR filing (anonymised): co-issuer, CDATA, self-closing tags, attributes, comments', () => {
  const r = rowFromPrimaryDoc(fx('primary_doc_coissuer.xml'), { accession: '0002148024-26-000001', filingDate: '2026-09-29', formType: 'D' });
  assert.ok(r, 'the comment holding <testOrLive>TEST</testOrLive> must not be read');
  assert.equal(r.cik, '2148024');
  assert.equal(r.entity_name, 'Friends of Erebor (C1), a series of Roll Up Vehicles, LP');
  assert.equal(r.issuer_city, 'Lynnwood');
  assert.equal(r.co_issuer_ciks, '2147655');
  assert.equal(r.co_issuer_names, 'Friends of Erebor (C2), a series of Roll Up Vehicles, LP');
  assert.equal(r.federal_exemptions, '06b;3C;3C.1;3C.7');
  // CDATA content is taken as written: no entity decoding, no markup
  assert.equal(r.clarification_of_response, 'Series C1 & C2 together; <b>not markup</b> &amp; kept as written');
  assert.equal(r.previous_accession_number, null);   // <previousAccessionNumber/>
  assert.equal(r.amendment, false);
  assert.equal(r.total_offering_amount, 19954675);
  assert.equal(r.total_number_already_invested, 312);
  assert.equal(r.minimum_investment_accepted, 1000);
  assert.equal(r.vehicle, true);
});

test('not a venture capital fund → null; Indefinite amounts → empty plus a flag; first sale yet to occur', () => {
  assert.equal(rowFromPrimaryDoc(fx('primary_doc_pe.xml'), meta), null);
  const r = rowFromPrimaryDoc(fx('primary_doc_spv.xml'), { ...meta, formType: 'D' });
  assert.equal(r.entity_name, 'Tech & Bio Seed SPV I, LLC');
  assert.equal(r.total_offering_amount, null);
  assert.equal(r.offering_indefinite, true);
  assert.equal(r.total_remaining, null);
  assert.equal(r.remaining_indefinite, true);
  assert.equal(typeof r.total_amount_sold, 'number');
  assert.equal(r.date_of_first_sale, null);
  assert.equal(r.first_sale_yet_to_occur, true);
  assert.equal(r.amendment, false);
  assert.equal(r.co_issuer_ciks, null);
  assert.equal(r.vehicle, true);
  assert.equal(r.family, 'tech bio seed spv i');
});

test('a TEST filing and a non-Form D document', () => {
  assert.equal(rowFromPrimaryDoc(fx('primary_doc_vc.xml').replace('<testOrLive>LIVE', '<testOrLive>TEST'), meta), null);
  assert.throws(() => rowFromPrimaryDoc('<html>not found</html>', meta), /edgarSubmission/);
});

test('value cleaning', () => {
  assert.equal(isoDay('30-SEP-2026'), '2026-09-30');
  assert.equal(isoDay('2026-09-30'), '2026-09-30');
  assert.equal(isoDay('20260930'), '2026-09-30');
  assert.equal(isoDay(''), null);
  assert.equal(amount('1,500,000'), 1500000);
  assert.equal(amount('indefinite'), 'Indefinite');
  assert.equal(amount(''), null);
  assert.equal(amount('n/a'), null);
  assert.equal(xmlText('A &amp; B<![CDATA[ & C &amp; ]]>&lt;D&gt;'), 'A & B & C &amp; <D>');
});

test('daily form index: D and D/A only, one entry per accession, co-issuers grouped', () => {
  const e = parseFormIndex(fx('form.20261204.idx'));
  assert.deepEqual(e.map((x) => [x.formType, x.accession, x.ciks.join(' ')]), [
    ['D', '0009999900-26-000002', '9999900 9999902'],
    ['D', '0009999903-26-000001', '9999903'],
    ['D/A', '0009999901-26-000003', '9999901'],
  ]);
  assert.equal(e[1].names[0], 'Fund  With  Spaces 2');
  assert.equal(e[0].filingDate, '2026-12-04');
});

// The same filing as an SEC data-set row gives the same row as its primary_doc.xml.
function dataset() {
  return {
    '2026Q4_d/FORMDSUBMISSION.tsv': tsv(['ACCESSIONNUMBER', 'FILE_NUM', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE'], [
      { ACCESSIONNUMBER: '0009999901-26-000003', FILING_DATE: '04-DEC-2026', SUBMISSIONTYPE: 'D/A', TESTORLIVE: 'LIVE' },
      { ACCESSIONNUMBER: '0009999909-26-000001', FILING_DATE: '04-DEC-2026', SUBMISSIONTYPE: 'D', TESTORLIVE: 'LIVE' },
      { ACCESSIONNUMBER: '0009999908-26-000001', FILING_DATE: '04-DEC-2026', SUBMISSIONTYPE: 'D', TESTORLIVE: 'TEST' },
    ]),
    '2026Q4_d/ISSUERS.tsv': tsv(['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'ISSUER_SEQ_KEY', 'CIK', 'ENTITYNAME', 'CITY', 'STATEORCOUNTRY', 'STATEORCOUNTRYDESCRIPTION', 'JURISDICTIONOFINC'], [
      { ACCESSIONNUMBER: '0009999901-26-000003', IS_PRIMARYISSUER_FLAG: 'NO', ISSUER_SEQ_KEY: '2', CIK: '0009999907', ENTITYNAME: 'Example Ventures Fund VI QP; L.P.', CITY: 'Example City', STATEORCOUNTRY: 'CA' },
      { ACCESSIONNUMBER: '0009999901-26-000003', IS_PRIMARYISSUER_FLAG: 'YES', ISSUER_SEQ_KEY: '1', CIK: '0009999901', ENTITYNAME: 'Example Ventures Fund VI-A, L.P.', CITY: 'Example City', STATEORCOUNTRY: 'CA', STATEORCOUNTRYDESCRIPTION: 'CALIFORNIA', JURISDICTIONOFINC: 'DELAWARE' },
      { ACCESSIONNUMBER: '0009999909-26-000001', IS_PRIMARYISSUER_FLAG: 'YES', ISSUER_SEQ_KEY: '1', CIK: '0009999909', ENTITYNAME: 'Other Hedge Fund LP', STATEORCOUNTRY: 'NY' },
      { ACCESSIONNUMBER: '0009999908-26-000001', IS_PRIMARYISSUER_FLAG: 'YES', ISSUER_SEQ_KEY: '1', CIK: '0009999908', ENTITYNAME: 'Test Ventures LP', STATEORCOUNTRY: 'NY' },
    ]),
    '2026Q4_d/OFFERING.tsv': tsv(['ACCESSIONNUMBER', 'INDUSTRYGROUPTYPE', 'INVESTMENTFUNDTYPE', 'IS40ACT', 'FEDERALEXEMPTIONS_ITEMS_LIST', 'ISAMENDMENT', 'PREVIOUSACCESSIONNUMBER', 'SALE_DATE', 'YETTOOCCUR', 'MINIMUMINVESTMENTACCEPTED', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD', 'TOTALREMAINING', 'SALESAMTCLARIFICATIONOFRESP', 'HASNONACCREDITEDINVESTORS', 'TOTALNUMBERALREADYINVESTED'], [
      { ACCESSIONNUMBER: '0009999901-26-000003', INDUSTRYGROUPTYPE: 'Pooled Investment Fund', INVESTMENTFUNDTYPE: 'Venture Capital Fund', IS40ACT: 'false', FEDERALEXEMPTIONS_ITEMS_LIST: '06b, 3C, 3C.1', ISAMENDMENT: 'true', PREVIOUSACCESSIONNUMBER: '0009999901-26-000001', SALE_DATE: '2026-09-22', MINIMUMINVESTMENTACCEPTED: '250000', TOTALOFFERINGAMOUNT: '150000000', TOTALAMOUNTSOLD: '42500000', TOTALREMAINING: '107500000', SALESAMTCLARIFICATIONOFRESP: 'The General Partner may accept more or less than the Total Offering Amount.', HASNONACCREDITEDINVESTORS: 'false', TOTALNUMBERALREADYINVESTED: '37' },
      { ACCESSIONNUMBER: '0009999909-26-000001', INDUSTRYGROUPTYPE: 'Pooled Investment Fund', INVESTMENTFUNDTYPE: 'Hedge Fund', ISAMENDMENT: 'false', YETTOOCCUR: 'true', TOTALOFFERINGAMOUNT: 'Indefinite', TOTALAMOUNTSOLD: '0', TOTALREMAINING: 'Indefinite' },
      { ACCESSIONNUMBER: '0009999908-26-000001', INDUSTRYGROUPTYPE: 'Pooled Investment Fund', INVESTMENTFUNDTYPE: 'Venture Capital Fund', ISAMENDMENT: 'false', TOTALOFFERINGAMOUNT: '1', TOTALAMOUNTSOLD: '0' },
    ]),
    // never opened
    '2026Q4_d/RELATEDPERSONS.tsv': Buffer.from('ACCESSIONNUMBER\tFIRSTNAME\tLASTNAME\n0009999901-26-000003\tJane\tPlaceholderperson\n'),
  };
}

test('data set → the same row as primary_doc.xml; TEST and non-VC skipped', () => {
  const { rows, stats, accessions } = parseDataset(dataset());
  assert.equal(stats.vc, 1);
  assert.equal(stats.notLive, 1);
  assert.equal(accessions.size, 3);
  assert.deepEqual(rows, [rowFromPrimaryDoc(fx('primary_doc_vc.xml'), meta)]);
});

test('TSV: a field with a line break is rejoined', () => {
  const { rows, bad } = parseTsv('A\tB\tC\n1\tfirst\nsecond\t3\n4\t5\t6\n');
  assert.equal(bad, 0);
  assert.deepEqual(rows, [{ A: '1', B: 'first\nsecond', C: '3' }, { A: '4', B: '5', C: '6' }]);
});

test('CSV round trip keeps types (numbers, booleans, empty nullable booleans)', () => {
  const r = rowFromPrimaryDoc(fx('primary_doc_vc.xml'), meta);
  const s = rowFromPrimaryDoc(fx('primary_doc_spv.xml'), { ...meta, accession: '0009999901-26-000004' });
  const t = rowFromPrimaryDoc(fx('primary_doc_vc.xml').replace('<is40Act>false</is40Act>', '<is40Act></is40Act>'), { ...meta, accession: '0009999901-26-000005' });
  assert.equal(t.is_40_act, null);
  const back = parseCsv(toCsv(COLUMNS, [r, s, t])).map(typed);
  assert.deepEqual(back, [r, s, t]);
});

test('a malformed CIK never reaches filing_url; the index CIK is used instead', () => {
  const xml = fx('primary_doc_vc.xml').replace('<cik>0009999901</cik>', '<cik>99/../../evil</cik>');
  const r = rowFromPrimaryDoc(xml, { ...meta, ciks: ['9999901'] });
  assert.equal(r.cik, '9999901');
  assert.match(r.filing_url, /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/9999901\//);
  const r2 = rowFromPrimaryDoc(xml, meta);
  assert.equal(r2.cik, null);
  assert.equal(r2.filing_url, null);
  assert.throws(() => rowFromPrimaryDoc(fx('primary_doc_vc.xml'), { ...meta, accession: '../x' }), /malformed accession/);
});
