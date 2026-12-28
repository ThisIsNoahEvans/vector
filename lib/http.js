import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

const COMPRESSIBLE = /^(application\/json|text\/|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 512;
const staticCache = new Map();

function negotiate(acceptEncoding = '', type = '') {
  const weights = new Map(String(acceptEncoding).toLowerCase().split(',').map((part) => {
    const [name, ...params] = part.split(';').map((s) => s.trim());
    const q = params.find((p) => p.startsWith('q='));
    return [name, q ? Number(q.slice(2)) || 0 : 1]; // q=0 refuses it, and so does a weight we cannot read
  }));
  const weight = (name) => weights.get(name) ?? weights.get('*') ?? 0;
  const best = weight('gzip') > weight('br') ? 'gzip' : 'br';
  const identity = weights.has('identity') ? weights.get('identity') > 0 : weights.get('*') !== 0;
  const encoding = COMPRESSIBLE.test(type) && weight(best) > 0 && weight(best) >= (weights.get('identity') ?? 0) ? best : null;
  return { encoding, identity };
}

export const pickEncoding = (accept, type) => negotiate(accept, type).encoding;

function unacceptable(res) {
  res.writeHead(406, { vary: 'Accept-Encoding', 'cache-control': 'no-store' });
  res.end();
}

export function encodeBody(buf, encoding, identity = true) {
  if (!encoding || (identity && buf.length < MIN_COMPRESS_BYTES)) return { body: buf, encoding: null };
  if (encoding === 'br') {
    return {
      body: brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }),
      encoding: 'br',
    };
  }
  if (encoding === 'gzip') {
    return { body: gzipSync(buf, { level: 6 }), encoding: 'gzip' };
  }
  return { body: buf, encoding: null };
}

export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  return String(ifNoneMatch)
    .split(',')
    .map((s) => s.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === etag);
}

export function sendResponse(req, res, code, data, type = 'application/json', cacheControl = 'no-store') {
  // A buffer is sent as it is, including JSON that is already text.
  const raw = Buffer.isBuffer(data) ? data : Buffer.from(type === 'application/json' ? JSON.stringify(data) : String(data));
  const compressible = COMPRESSIBLE.test(type);
  const choice = negotiate(req.headers['accept-encoding'], type);
  if (!choice.identity && !choice.encoding) return unacceptable(res);
  const { body, encoding } = encodeBody(raw, choice.encoding, choice.identity);
  const headers = {
    'content-type': type,
    'cache-control': cacheControl,
    'content-length': String(body.length),
  };
  if (compressible) headers.vary = 'Accept-Encoding';
  if (encoding) headers['content-encoding'] = encoding;
  res.writeHead(code, headers);
  res.end(body);
}

export function sendStatic(req, res, filePath, type, { immutable = false } = {}) {
  const { mtimeMs, size } = statSync(filePath);
  let entry = staticCache.get(filePath);
  if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
    const raw = readFileSync(filePath);
    const etag = `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
    entry = { mtimeMs, size, raw, etag, encoded: new Map() };
    staticCache.set(filePath, entry);
  }
  const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
  const compressible = COMPRESSIBLE.test(type);
  const { encoding: want, identity } = negotiate(req.headers['accept-encoding'], type);
  if (!identity && !want) return unacceptable(res);
  if (etagMatches(req.headers['if-none-match'], entry.etag)) {
    const headers = { etag: entry.etag, 'cache-control': cacheControl };
    if (compressible) headers.vary = 'Accept-Encoding';
    res.writeHead(304, headers);
    return res.end();
  }
  const key = identity && entry.raw.length < MIN_COMPRESS_BYTES ? null : want;
  let packed = entry.encoded.get(key);
  if (!packed) {
    packed = encodeBody(entry.raw, want, identity);
    entry.encoded.set(key, packed);
  }
  const headers = {
    'content-type': type,
    'cache-control': cacheControl,
    etag: entry.etag,
    'content-length': String(packed.body.length),
  };
  if (compressible) headers.vary = 'Accept-Encoding';
  if (packed.encoding) headers['content-encoding'] = packed.encoding;
  res.writeHead(200, headers);
  res.end(packed.body);
}
