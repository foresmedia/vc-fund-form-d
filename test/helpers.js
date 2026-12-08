'use strict';
// Test helpers: a temporary dataset folder, a stand-in for EDGAR, a ZIP writer, TSV rows.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { HttpError } = require('../lib/edgar');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vcfd-'));

// routes: { url: string | Buffer | Error | (() => value) }. Unknown URLs answer 404. Every request is logged.
function fakeEdgar(routes) {
  const calls = [];
  const get = async (url) => {
    calls.push(url);
    let v = routes[url];
    if (typeof v === 'function') v = v();
    if (v === undefined) throw new HttpError(404, url);
    if (v instanceof Error) throw v;
    return v;
  };
  return { get, calls };
}

// files: { name: string | Buffer } → a ZIP (entries alternate stored / deflate; no CRC, the reader does not check it)
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0, i = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const method = i++ % 2 ? 8 : 0;
    const data = method ? zlib.deflateRawSync(raw) : raw;
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    centrals.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(centrals.length / 2, 8); end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const tsv = (head, rows) => Buffer.from([head.join('\t'), ...rows.map((r) => head.map((h) => (r[h] == null ? '' : r[h])).join('\t'))].join('\n') + '\n');

module.exports = { fx, tmpRoot, fakeEdgar, makeZip, tsv };
