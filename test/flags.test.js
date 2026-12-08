'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isVehicle, strictName, family } = require('../lib/flags');

test('vehicle: the names FundingData treats as single-deal or side vehicles', () => {
  for (const n of [
    'Acme SPV I, LLC', 'Acme SPVs 2026', 'GMR-AA-0826 Fund III, a series of Platform Funds 2026, LP', 'Roll Up Vehicles Fund',
    'Example Series 12 LLC', 'Example Series B, LP', 'Example Feeder Fund, L.P.', 'Example Access Fund II', 'Example Co-Invest III',
    'Example Coinvest LP', 'Example Co Investment Partners', 'Example Sidecar Fund', 'Example AIV, L.P.', 'Example Parallel Fund VI',
    'Example Blocker Corp', 'Example SPC Ltd', 'The Example Trust',
  ]) assert.equal(isVehicle(n), true, n);
});

test('vehicle: main funds and look-alike words are not vehicles', () => {
  for (const n of [
    'Example Ventures Fund VI, L.P.', 'Accessible Ventures I, LP', 'Trustbridge Partners VIII', 'Seriesless Capital Fund I',
    'Example Ventures Fund VI QP, L.P.', 'Spvcore Ventures LP', 'Example Capital Opportunities Fund',
  ]) assert.equal(isVehicle(n), false, n);
});

test('strict name: lower case, accents and punctuation dropped, legal forms dropped from the end', () => {
  assert.equal(strictName('Example Ventures Fund VI-A, L.P.'), 'example ventures fund vi a');
  assert.equal(strictName('Société Générale Ventures SAS'), 'societe generale ventures');
  assert.equal(strictName('Example Ventures, S.A.S.'), 'example ventures s a s');   // as in the SQL: "s a s" is not in its list
  assert.equal(strictName('Acme Holdings Co., Inc.'), 'acme holdings');
  assert.equal(strictName('Acme Group GmbH'), 'acme group');
  assert.equal(strictName('Ørsted Ventures ApS'), 'orsted ventures aps');
  assert.equal(strictName('  22C Capital III Plus, L.P. '), '22c capital iii plus');
});

test('family: sibling vehicles of one fund share a family', () => {
  const fams = ['Example Ventures VI, L.P.', 'Example Ventures VI-A, L.P.', 'Example Ventures VI QP, L.P.', 'Example Ventures VI-B LP', 'Example Ventures VI (E), LLC'].map(family);
  assert.deepEqual([...new Set(fams)], ['example ventures vi']);
  assert.equal(family('Example Ventures VI-F, L.P.'), 'example ventures vi f');   // only A–E and QP
  assert.equal(family('Fund E'), 'fund');
});
