'use strict';
// Minimal ZIP reader (zero dependencies) for the SEC's quarterly Form D data-set archives: the central directory →
// entries; stored (0) or deflate (8) members inflated with node:zlib. ZIP64 member sizes are read from the 0x0001
// extra field; a ZIP64 end record (> 65 535 entries or a central directory past 4 GB) and encryption are not
// supported. Anything else throws, so a format change fails loudly instead of yielding empty data.

const zlib = require('zlib');

const EOCD_SIG = 0x06054b50, CEN_SIG = 0x02014b50, LOC_SIG = 0x04034b50;

// buf → [{ name, method, size, compressedSize, offset }]
function entries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('zip: not a buffer / too short');
  // the end-of-central-directory record sits in the last 22 + 65535 (comment) bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('zip: ZIP64 archives are not supported');
  const out = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== CEN_SIG) throw new Error('zip: bad central directory entry at ' + p);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    let offset = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
    if (flags & 0x1) throw new Error('zip: encrypted entry ' + name);
    // ZIP64 extra field: the 64-bit values appear in this order, and only for the 32-bit fields set to 0xffffffff
    let sz = size, csz = compressedSize;
    if (sz === 0xffffffff || csz === 0xffffffff || offset === 0xffffffff) {
      let x = p + 46 + nameLen, end = x + extraLen, found = false;
      while (x + 4 <= end) {
        const id = buf.readUInt16LE(x), len = buf.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          const next = () => { const v = Number(buf.readBigUInt64LE(q)); q += 8; return v; };
          if (sz === 0xffffffff) sz = next();
          if (csz === 0xffffffff) csz = next();
          if (offset === 0xffffffff) offset = next();
          found = true; break;
        }
        x += 4 + len;
      }
      if (!found) throw new Error('zip: ZIP64 sizes without a ZIP64 extra field for ' + name);
    }
    out.push({ name, method, size: sz, compressedSize: csz, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// One entry's bytes. The local header repeats name/extra with its own lengths; sizes come from the
// central directory (a streamed archive leaves them zero in the local header).
function read(buf, e) {
  const p = e.offset;
  if (buf.readUInt32LE(p) !== LOC_SIG) throw new Error('zip: bad local header for ' + e.name);
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) {
    const out = zlib.inflateRawSync(data);
    if (out.length !== e.size) throw new Error('zip: size mismatch for ' + e.name + ' (' + out.length + ' != ' + e.size + ')');
    return out;
  }
  throw new Error('zip: unsupported compression method ' + e.method + ' for ' + e.name);
}

module.exports = { entries, read };
