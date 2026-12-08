'use strict';
// SEC EDGAR access. SEC fair-access policy: every request declares a User-Agent with a contact, and a client sends
// at most 10 requests a second (https://www.sec.gov/os/accessing-edgar-data). All requests of this process share one
// pacing slot, so concurrent fetches together stay at or below 1000 / SEC_GAP_MS requests a second (default 8).

const https = require('https');
const zlib = require('zlib');

// The company User-Agent FundingData uses for EDGAR (brand, site, role inbox; never a person's address).
// A fork should set SEC_UA to its own name and contact.
const DEFAULT_UA = 'FundingData/1.0 (+https://fundingdata.com; contact@fundingdata.com)';
const UA = String(process.env.SEC_UA || '').trim() || DEFAULT_UA;
const GAP_MS = Math.max(100, Number(process.env.SEC_GAP_MS) || 125);   // never below 100 ms → never above 10 req/s
const RETRIES = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let nextSlot = 0;
async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS;
  if (at > now) await sleep(at - now);
}

class HttpError extends Error {
  constructor(status, url, retryAfter = null) {
    super(`HTTP ${status} for ${url}` + (status === 403
      ? ' (SEC answers 403 to a missing file and to a blocked client; if every request fails, check the User-Agent in SEC_UA)'
      : ''));
    this.status = status;
    this.url = url;
    this.retryAfter = retryAfter;   // seconds, from a Retry-After header
  }
}

// Retry-After: seconds, or an HTTP date → seconds from now; null when absent or unreadable
function retryAfterSeconds(v, now = Date.now()) {
  if (v == null || v === '') return null;
  if (/^\d+$/.test(String(v).trim())) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, Math.ceil((t - now) / 1000)) : null;
}

function get1(url, { binary = false, timeoutMs = 60000 } = {}, depth = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip', Accept: '*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 5) {
        res.resume();
        return resolve(get1(new URL(res.headers.location, url).toString(), { binary, timeoutMs }, depth + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new HttpError(res.statusCode, url, retryAfterSeconds(res.headers['retry-after']))); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        try { if (/gzip/i.test(res.headers['content-encoding'] || '')) buf = zlib.gunzipSync(buf); }
        catch (e) { return reject(new Error(`gzip: ${e.message} for ${url}`)); }
        resolve(binary ? buf : buf.toString('utf8'));
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs} ms for ${url}`)));
  });
}

// GET with pacing; 429, 5xx, resets and timeouts are retried with a growing pause (2, 4, 8, 16 s), or after the
// server's Retry-After (at most 2 minutes) when it sends one.
const MAX_RETRY_AFTER_S = 120;
const pauseMs = (e, i) => (e.retryAfter != null ? Math.min(e.retryAfter, MAX_RETRY_AFTER_S) * 1000 : 2000 * 2 ** i);
async function get(url, opts = {}) {
  for (let i = 0; ; i++) {
    await slot();
    try { return await get1(url, opts); }
    catch (e) {
      const transient = e.status === 429 || (e.status >= 500 && e.status < 600) || (!e.status && !/^gzip/.test(e.message));
      if (!transient || i >= RETRIES) throw e;
      await sleep(pauseMs(e, i));
    }
  }
}

// Run fn over items with at most `n` in flight (the pacing slot still caps the request rate).
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

const ARCHIVES = 'https://www.sec.gov/Archives/edgar';
const accNoDash = (acc) => String(acc).replace(/-/g, '');
const stripCik = (cik) => String(cik == null ? '' : cik).replace(/^0+/, '');
const filingUrl = (cik, acc) => `${ARCHIVES}/data/${stripCik(cik)}/${accNoDash(acc)}/${acc}-index.htm`;
const docUrl = (cik, acc, name) => `${ARCHIVES}/data/${stripCik(cik)}/${accNoDash(acc)}/${encodeURIComponent(name)}`;

module.exports = { UA, DEFAULT_UA, GAP_MS, HttpError, retryAfterSeconds, pauseMs, get, pool, sleep, ARCHIVES, filingUrl, docUrl, stripCik, accNoDash };
