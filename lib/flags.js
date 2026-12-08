'use strict';
// The descriptive flags, with the rules FundingData uses on fundingdata.com/filings (as of 2026-12-08).
// They describe a row; no row is dropped because of a flag.

// vehicle: the entity name reads as a single-deal or side vehicle rather than a main fund: SPV, "a series of", a
// numbered or lettered series, feeder, access, co-invest, sidecar, AIV, parallel, blocker, roll-up vehicle, SPC, trust.
// Case-insensitive; \b is a word boundary.
const VEHICLE_RE = /(\bspvs?\b|series of|\bseries [0-9a-z]+\b|feeder|\baccess\b|co[- ]?invest|sidecar|\baiv\b|parallel|blocker|roll up vehicles|\bspc\b|\btrust\b)/i;
const isVehicle = (name) => VEHICLE_RE.test(String(name || ''));

// PostgreSQL unaccent() for the letters fund names use: combining marks dropped, plus the letters NFKD leaves alone.
const LETTERS = { ß: 'ss', æ: 'ae', Æ: 'AE', ø: 'o', Ø: 'O', œ: 'oe', Œ: 'OE', ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', þ: 'th', Þ: 'TH', ð: 'd', Ð: 'D', ı: 'i' };
const unaccent = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[ßæÆøØœŒłŁđĐþÞðÐı]/g, (c) => LETTERS[c]);

// strictName: lower case, accents and punctuation dropped, trailing legal forms dropped (Inc, Corp, Ltd, LLC,
// L.P., PBC, GmbH, AG …). Holdings, Group, Capital and Partners are kept.
const LEGAL_TAIL_RE = /(\s+(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|llc|l l c|lp|l p|pbc|p b c|sa|ag|gmbh|nv|bv|srl|sas|ab|as|oy|pte))+\s*$/;
function strictName(name) {
  return unaccent(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(LEGAL_TAIL_RE, '').trim();
}

// family: the strict name without a trailing single letter A–E or "QP", so sibling vehicles of one fund group
// together ("Example Ventures VI", "Example Ventures VI-A", "Example Ventures VI QP" → "example ventures vi").
const family = (name) => strictName(name).replace(/\s+(qp|[a-e])$/, '');

module.exports = { VEHICLE_RE, isVehicle, unaccent, strictName, family };
