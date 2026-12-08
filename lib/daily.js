'use strict';
// Reading filings from the EDGAR daily form index: each Form D / D/A's primary_doc.xml → a row when the filing is a
// live "Venture Capital Fund" filing. `get` is injectable so the tests can stand in for EDGAR.

const edgar = require('./edgar');
const { HttpError, docUrl, pool } = edgar;
const { formIndex } = require('./dailyindex');
const { rowFromPrimaryDoc, parsePrimaryDoc, text } = require('./formd');
const { isVehicle, family } = require('./flags');

// A filing's Form D XML. EDGAR files a filing under each issuer's CIK, so a 404 under one CIK is tried under the next;
// a filing without primary_doc.xml is looked up in its folder's index.json.
async function primaryXml(ciks, accession, get = edgar.get) {
  let last = new Error('no CIK for ' + accession);
  for (const cik of ciks) {
    try { return await get(docUrl(cik, accession, 'primary_doc.xml'), { timeoutMs: 30000 }); }
    catch (e) { if (!(e instanceof HttpError) || e.status !== 404) throw e; last = e; }
    let j;
    try { j = JSON.parse(await get(docUrl(cik, accession, 'index.json'))); }
    catch (e) { if (!(e instanceof HttpError) || e.status !== 404) throw e; last = e; continue; }
    const items = ((j.directory && j.directory.item) || []).map((x) => x.name).filter((n) => /\.xml$/i.test(n) && !/^(xsl|R\d)/i.test(n));
    if (!items.length) { const e = new Error('no XML document in the filing'); e.permanent = true; throw e; }
    return get(docUrl(cik, accession, items[0]), { timeoutMs: 30000 });
  }
  throw last;
}

// unreadable: the filing has no readable Form D document (404, no XML, not a Form D) — retried for a few days, then
// left. failed: a network or server error — the day is read again by the next run.
const isUnreadable = (err) => !!err.permanent || (err instanceof HttpError && err.status === 404);

// entries [{ accession, filingDate, formType, ciks }] → { rows, unreadable: [{ entry, error }], failed: [{ entry, error }] }
async function readFilings(entries, { get = edgar.get, concurrency = 6 } = {}) {
  const rows = [], unreadable = [], failed = [];
  await pool(entries, concurrency, async (e) => {
    let xml;
    try { xml = await primaryXml(e.ciks, e.accession, get); }
    catch (err) { (isUnreadable(err) ? unreadable : failed).push({ entry: e, error: err.message }); return; }
    try {
      const r = rowFromPrimaryDoc(xml, e);
      if (r) rows.push(r);
    } catch (err) { unreadable.push({ entry: e, error: err.message }); }
  });
  return { rows, unreadable, failed };
}

async function readDay(day, opts = {}) {
  const entries = await formIndex(day, opts.get || edgar.get);
  return { filings: entries.length, entries, ...(await readFilings(entries, opts)) };
}

// Issuer fields a quarterly data set can leave empty although the filing's XML has them: seen in 2021-2022 data sets
// (no issuer name, state description or jurisdiction) and in 2020-2022 rows that give the jurisdiction as a code
// (`DE`) and no state description where the XML has `DELAWARE`. A data-set row with an empty name, state description
// or jurisdiction takes those fields from its filing's XML: an empty field is filled, and a two-character
// jurisdiction code is replaced by the name the XML gives. Nothing the XML leaves empty changes.
const ISSUER_FIELDS = [['entity_name', 'entityName'], ['issuer_city', 'city'], ['state_or_country', 'state'], ['state_or_country_description', 'stateDescription'], ['jurisdiction_of_inc', 'jurisdiction']];
const needsIssuerFields = (r) => !r.entity_name || !r.state_or_country_description || !r.jurisdiction_of_inc;

// rows (changed in place) → { checked, filled: [{ accession, columns }], failed: [{ accession, error }] }.
// known(accession): a row already in the dataset; when it has the three fields (it was read from the XML), its values
// are used and EDGAR is not asked.
async function fillIssuerFields(rows, { get = edgar.get, concurrency = 6, known = () => null } = {}) {
  const due = rows.filter(needsIssuerFields);
  const filled = [], failed = [];
  await pool(due, concurrency, async (r) => {
    const k = known(r.accession_number);
    let src;
    if (k && !needsIssuerFields(k)) {
      src = { entityName: k.entity_name, city: k.issuer_city, state: k.state_or_country, stateDescription: k.state_or_country_description, jurisdiction: k.jurisdiction_of_inc };
    } else {
      const ciks = [...new Set([r.cik, r.accession_number.slice(0, 10).replace(/^0+/, '')].filter(Boolean))];
      try { src = parsePrimaryDoc(await primaryXml(ciks, r.accession_number, get)); }
      catch (e) { failed.push({ accession: r.accession_number, error: e.message }); return; }
    }
    const columns = [];
    for (const [col, key] of ISSUER_FIELDS) {
      const v = text(src[key]);
      if (!v || v === r[col]) continue;
      if (!r[col] || (col === 'jurisdiction_of_inc' && r[col].length <= 2 && v.length > 2)) { r[col] = v; columns.push(col); }
    }
    if (columns.includes('entity_name')) { r.vehicle = isVehicle(r.entity_name); r.family = family(r.entity_name) || null; }
    if (columns.length) filled.push({ accession: r.accession_number, columns });
  });
  filled.sort((a, b) => (a.accession < b.accession ? -1 : 1));
  return { checked: due.length, filled, failed };
}

module.exports = { primaryXml, isUnreadable, readFilings, readDay, fillIssuerFields, needsIssuerFields };
