'use strict';
// Every row of data/ as one gzipped CSV: the asset vc-fund-form-d.csv.gz of the GitHub release "latest". The columns
// and values are those of the monthly CSVs, oldest filing first; the file is not kept in git.

const zlib = require('zlib');
const { COLUMNS } = require('./formd');
const { toCsv } = require('./csv');
const { createStore, writeAtomic } = require('./store');

function exportCsvGz(root, out) {
  const rows = createStore(root).all();
  const buf = zlib.gzipSync(toCsv(COLUMNS, rows), { level: 9 });
  writeAtomic(out, buf);
  return { rows: rows.length, bytes: buf.length };
}

module.exports = { exportCsvGz };
