'use strict';
// Form D → one dataset row. Two readers produce the same row:
//   parsePrimaryDoc(xml)   a filing's primary_doc.xml (the daily path, after the newest quarterly data set)
//   parseDataset(files)    the SEC quarterly Form D data set TSVs (2008 Q1 up to the newest published quarter)
// Neither reads the related-persons section (Item 3, named individuals): the XML block is cut out before anything is
// read, and RELATEDPERSONS.tsv is never opened.

const { filingUrl, stripCik } = require('./edgar');
const { isVehicle, family } = require('./flags');

const VC = 'Venture Capital Fund';
const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;

// CSV column order. Every row of data/YYYY/YYYY-MM.csv has exactly these columns.
const COLUMNS = [
  'accession_number', 'filing_date', 'form_type', 'amendment', 'previous_accession_number',
  'cik', 'entity_name', 'issuer_city', 'state_or_country', 'state_or_country_description', 'jurisdiction_of_inc',
  'co_issuer_ciks', 'co_issuer_names',
  'investment_fund_type', 'is_40_act', 'federal_exemptions',
  'total_offering_amount', 'offering_indefinite', 'total_amount_sold', 'total_remaining', 'remaining_indefinite',
  'clarification_of_response', 'date_of_first_sale', 'first_sale_yet_to_occur', 'minimum_investment_accepted',
  'has_non_accredited_investors', 'total_number_already_invested',
  'vehicle', 'family', 'filing_url',
];
// Column types, for latest.json and for reading the CSVs back.
const NUMBER_COLUMNS = ['total_offering_amount', 'total_amount_sold', 'total_remaining', 'minimum_investment_accepted', 'total_number_already_invested'];
const BOOLEAN_COLUMNS = ['amendment', 'offering_indefinite', 'remaining_indefinite', 'first_sale_yet_to_occur', 'vehicle'];   // always true or false
const NULLABLE_BOOLEAN_COLUMNS = ['is_40_act', 'has_non_accredited_investors'];                                             // true, false, or empty when not stated

// ── value cleaning (one place for both readers) ───────────────────────────────────────────────────────────────────
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s) => String(s == null ? '' : s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => ENT[n]);
// XML text content: entities decoded outside CDATA sections, CDATA content taken as is.
const xmlText = (s) => String(s == null ? '' : s).split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
  .map((part) => (part.startsWith('<![CDATA[') ? part.slice(9, -3) : unescape(part))).join('');
const text = (s) => { const t = xmlText(s).replace(/\s+/g, ' ').trim(); return t || null; };

// "Indefinite" as filed; a number as a number (commas tolerated); anything else empty.
function amount(v) {
  const t = text(v);
  if (t == null) return null;
  if (/^indefinite$/i.test(t)) return 'Indefinite';
  const n = Number(t.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
const num = (v) => { const n = amount(v); return typeof n === 'number' ? n : null; };

const MON = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
// "2026-09-30", "30-SEP-2026", "20260930" → "2026-09-30"
function isoDay(v) {
  const t = String(v == null ? '' : v).trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (m && MON[m[2].toUpperCase()]) return `${m[3]}-${MON[m[2].toUpperCase()]}-${m[1].padStart(2, '0')}`;
  return null;
}
const yes = (v) => /^(true|yes|y|1)$/i.test(String(v == null ? '' : v).trim());
// true / false as filed; null when the filing leaves it empty
const tri = (v) => { const t = String(v == null ? '' : v).trim(); return /^(true|yes|y|1)$/i.test(t) ? true : /^(false|no|n|0)$/i.test(t) ? false : null; };
const digitsCik = (v) => { const c = stripCik(text(v) || ''); return /^\d{1,10}$/.test(c) ? c : null; };
// A list cell: ';'-joined; a ';' inside one value becomes ','.
const list = (values) => { const v = values.map((x) => text(x)).filter(Boolean).map((x) => x.replace(/;/g, ',')); return v.length ? v.join(';') : null; };

// The shared row builder. src: accession, filingDate, formType, cik, entityName, city, state, stateDescription,
// jurisdiction, coIssuers [{cik, name}], fundType, is40Act, exemptions [], offering, sold, remaining, clarification,
// firstSale, yetToOccur, minInvestment, hasNonAccredited, investors, isAmendment, previousAccession.
function buildRow(src) {
  const name = text(src.entityName);
  const cik = digitsCik(src.cik);   // digits only: the CIK goes into filing_url
  const accession = String(src.accession || '').trim();
  if (!ACCESSION_RE.test(accession)) throw new Error('malformed accession number: ' + JSON.stringify(accession).slice(0, 40));
  const prev = text(src.previousAccession);
  const offering = amount(src.offering), remaining = amount(src.remaining);
  const co = (src.coIssuers || []).filter((x) => digitsCik(x.cik) || text(x.name));
  return {
    accession_number: accession,
    filing_date: isoDay(src.filingDate),
    form_type: text(src.formType),
    amendment: !!src.isAmendment,
    previous_accession_number: prev && ACCESSION_RE.test(prev) ? prev : null,
    cik,
    entity_name: name,
    issuer_city: text(src.city),
    state_or_country: text(src.state),
    state_or_country_description: text(src.stateDescription),
    jurisdiction_of_inc: text(src.jurisdiction),
    co_issuer_ciks: list(co.map((x) => digitsCik(x.cik) || '')),
    co_issuer_names: list(co.map((x) => x.name)),
    investment_fund_type: text(src.fundType),
    is_40_act: tri(src.is40Act),
    federal_exemptions: list(src.exemptions || []),
    total_offering_amount: typeof offering === 'number' ? offering : null,
    offering_indefinite: offering === 'Indefinite',
    total_amount_sold: num(src.sold),
    total_remaining: typeof remaining === 'number' ? remaining : null,
    remaining_indefinite: remaining === 'Indefinite',
    clarification_of_response: text(src.clarification),
    date_of_first_sale: src.yetToOccur ? null : isoDay(src.firstSale),
    first_sale_yet_to_occur: !!src.yetToOccur,
    minimum_investment_accepted: num(src.minInvestment),
    has_non_accredited_investors: tri(src.hasNonAccredited),
    total_number_already_invested: num(src.investors),
    vehicle: isVehicle(name),
    family: family(name) || null,
    filing_url: cik ? filingUrl(cik, accession) : null,
  };
}

// ── primary_doc.xml ───────────────────────────────────────────────────────────────────────────────────────────────
// A small reader for the Form D schema: an element may carry attributes or be self-closing (= empty).
const OPEN = (tag) => `<${tag}(?:\\s[^>]*)?>`;
const blocks = (s, tag) => [...String(s || '').matchAll(new RegExp(`${OPEN(tag)}[\\s\\S]*?</${tag}>`, 'g'))].map((m) => m[0]);
const block = (s, tag) => blocks(s, tag)[0] || '';
const tag1 = (s, tag) => { const m = String(s || '').match(new RegExp(`${OPEN(tag)}([\\s\\S]*?)</${tag}>`)); return m ? m[1] : null; };
const tagAll = (s, tag) => [...String(s || '').matchAll(new RegExp(`${OPEN(tag)}([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);

// xml → the fields of buildRow except accession / filing date (the caller knows them from the index).
// Comments and the relatedPersonsList block are cut out before anything is read.
function parsePrimaryDoc(xml) {
  const doc = String(xml || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<relatedPersonsList(?:\s[^>]*)?>[\s\S]*?<\/relatedPersonsList>/g, '')
    .replace(/<relatedPersonsList(?:\s[^>]*)?\/>/g, '');
  if (!/<edgarSubmission[\s>]/.test(doc)) throw new Error('not a Form D primary_doc.xml (no <edgarSubmission>)');
  const pi = block(doc, 'primaryIssuer');
  const addr = block(pi, 'issuerAddress');
  const od = block(doc, 'offeringData');
  const tof = block(od, 'typeOfFiling');
  const fs = block(tof, 'dateOfFirstSale');
  const fund = block(od, 'investmentFundInfo');
  const sales = block(od, 'offeringSalesAmounts');
  const inv = block(od, 'investors');
  return {
    testOrLive: text(tag1(doc, 'testOrLive')),
    formType: text(tag1(doc, 'submissionType')),
    cik: text(tag1(pi, 'cik')),
    entityName: tag1(pi, 'entityName'),
    city: tag1(addr, 'city'),
    state: tag1(addr, 'stateOrCountry'),
    stateDescription: tag1(addr, 'stateOrCountryDescription'),
    jurisdiction: tag1(pi, 'jurisdictionOfInc'),
    coIssuers: blocks(block(doc, 'issuerList'), 'issuer').map((b) => ({ cik: tag1(b, 'cik'), name: tag1(b, 'entityName') })),
    fundType: tag1(fund, 'investmentFundType'),
    is40Act: text(tag1(fund, 'is40Act')),
    exemptions: tagAll(block(od, 'federalExemptionsExclusions'), 'item'),
    offering: tag1(sales, 'totalOfferingAmount'),
    sold: tag1(sales, 'totalAmountSold'),
    remaining: tag1(sales, 'totalRemaining'),
    clarification: tag1(sales, 'clarificationOfResponse'),
    firstSale: tag1(fs, 'value'),
    yetToOccur: yes(text(tag1(fs, 'yetToOccur'))),
    minInvestment: tag1(od, 'minimumInvestmentAccepted'),
    hasNonAccredited: text(tag1(inv, 'hasNonAccreditedInvestors')),
    investors: tag1(inv, 'totalNumberAlreadyInvested'),
    isAmendment: yes(text(tag1(tof, 'isAmendment'))),
    previousAccession: tag1(tof, 'previousAccessionNumber'),
  };
}

// One filing from the daily path: { accession, filingDate, formType } from the index + its primary_doc.xml.
// Returns the row, or null when the filing is not a live "Venture Capital Fund" filing.
function rowFromPrimaryDoc(xml, { accession, filingDate, formType, ciks }) {
  const d = parsePrimaryDoc(xml);
  if (d.testOrLive && d.testOrLive.toUpperCase() !== 'LIVE') return null;
  if (text(d.fundType) !== VC) return null;
  // the XML's primary-issuer CIK; the daily index's CIK when the XML one is missing or malformed
  const cik = digitsCik(d.cik) || (ciks && ciks[0]);
  return buildRow({ ...d, cik, accession, filingDate, formType: formType || d.formType });
}

// ── SEC quarterly Form D data set ─────────────────────────────────────────────────────────────────────────────────
// Tab-separated, header row, no quoting. A free-text field can hold a line break: a line with fewer fields than the
// header is joined with the next one until the count matches; a row that overshoots is dropped and counted.
function parseTsv(txt) {
  const lines = String(txt).replace(/^﻿/, '').split(/\r?\n/);
  const head = (lines.shift() || '').split('\t').map((h) => h.trim());
  const rows = [];
  let bad = 0, buf = null;
  for (const line of lines) {
    const cur = buf == null ? line : buf + '\n' + line;
    if (!cur) continue;
    const c = cur.split('\t');
    if (c.length < head.length) { buf = cur; continue; }
    buf = null;
    if (c.length > head.length) { bad++; continue; }
    const o = {};
    for (let i = 0; i < head.length; i++) o[head[i]] = c[i].trim();
    rows.push(o);
  }
  if (buf != null) bad++;
  return { rows, bad };
}

// files: { 'path/NAME.tsv': Buffer } → { rows (VC funds only), accessions (every live submission), stats }
function parseDataset(files) {
  const pick = (name) => {
    const k = Object.keys(files).find((x) => x.toUpperCase().endsWith('/' + name) || x.toUpperCase() === name);
    if (!k) throw new Error('the data set has no ' + name);
    return parseTsv(files[k].toString('utf8'));
  };
  const sub = pick('FORMDSUBMISSION.TSV'), iss = pick('ISSUERS.TSV'), off = pick('OFFERING.TSV');
  const byAcc = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.ACCESSIONNUMBER)) m.set(r.ACCESSIONNUMBER, []); m.get(r.ACCESSIONNUMBER).push(r); } return m; };
  const issuers = byAcc(iss.rows), offering = byAcc(off.rows);
  const rows = [];
  const stats = { submissions: sub.rows.length, malformed: sub.bad + iss.bad + off.bad, notLive: 0, noIssuerOrOffering: 0, vc: 0 };
  for (const s of sub.rows) {
    if (s.TESTORLIVE && s.TESTORLIVE.toUpperCase() !== 'LIVE') { stats.notLive++; continue; }
    const acc = s.ACCESSIONNUMBER;
    const ii = (issuers.get(acc) || []).slice().sort((a, b) => Number(a.ISSUER_SEQ_KEY) - Number(b.ISSUER_SEQ_KEY));
    const pi = ii.find((x) => yes(x.IS_PRIMARYISSUER_FLAG)) || ii[0];
    const od = (offering.get(acc) || [])[0];
    if (!pi || !od) { stats.noIssuerOrOffering++; continue; }
    if (text(od.INVESTMENTFUNDTYPE) !== VC) continue;
    stats.vc++;
    rows.push(buildRow({
      accession: acc, filingDate: s.FILING_DATE, formType: s.SUBMISSIONTYPE,
      cik: pi.CIK, entityName: pi.ENTITYNAME, city: pi.CITY, state: pi.STATEORCOUNTRY, stateDescription: pi.STATEORCOUNTRYDESCRIPTION,
      jurisdiction: pi.JURISDICTIONOFINC, coIssuers: ii.filter((x) => x !== pi).map((x) => ({ cik: x.CIK, name: x.ENTITYNAME })),
      fundType: od.INVESTMENTFUNDTYPE, is40Act: od.IS40ACT, exemptions: String(od.FEDERALEXEMPTIONS_ITEMS_LIST || '').split(','),
      offering: od.TOTALOFFERINGAMOUNT, sold: od.TOTALAMOUNTSOLD, remaining: od.TOTALREMAINING, clarification: od.SALESAMTCLARIFICATIONOFRESP,
      firstSale: od.SALE_DATE, yetToOccur: yes(od.YETTOOCCUR), minInvestment: od.MINIMUMINVESTMENTACCEPTED,
      hasNonAccredited: od.HASNONACCREDITEDINVESTORS, investors: od.TOTALNUMBERALREADYINVESTED,
      isAmendment: yes(od.ISAMENDMENT), previousAccession: od.PREVIOUSACCESSIONNUMBER,
    }));
  }
  return { rows, accessions: new Set(sub.rows.map((s) => s.ACCESSIONNUMBER)), stats };
}

module.exports = {
  VC, COLUMNS, NUMBER_COLUMNS, BOOLEAN_COLUMNS, NULLABLE_BOOLEAN_COLUMNS, ACCESSION_RE,
  buildRow, parsePrimaryDoc, rowFromPrimaryDoc, parseTsv, parseDataset, amount, isoDay, unescape, xmlText, text,
};
