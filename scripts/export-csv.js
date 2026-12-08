#!/usr/bin/env node
'use strict';
// Every row of data/ as one gzipped CSV (the asset vc-fund-form-d.csv.gz of the GitHub release "latest").
//
//   node scripts/export-csv.js                      # vc-fund-form-d.csv.gz in the repository folder (git ignores it)
//   node scripts/export-csv.js /tmp/out.csv.gz

const path = require('path');
const { exportCsvGz } = require('../lib/export');
const { ROOT } = require('../lib/store');

const out = path.resolve(process.argv[2] || path.join(ROOT, 'vc-fund-form-d.csv.gz'));
const r = exportCsvGz(ROOT, out);
console.log(`[export] ${r.rows} rows, ${(r.bytes / 1e6).toFixed(1)} MB → ${out}`);
