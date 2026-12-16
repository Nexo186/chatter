/* POST /api/upload?name=<filename> — the one remaining serverless function.
   Verifies the caller's Firebase ID token (RS256 against Google's JWKS, no
   service-account secrets needed), enforces the extension allowlist + 4 MB
   cap, and stores the file in Vercel Blob at uploads/{uid}/{24hex}.{ext}.
   The message-write rules in firestore.rules only accept blob URLs of exactly
   that shape for the caller's uid. Env: BLOB_READ_WRITE_TOKEN (provisioned by
   Vercel when a Blob store is connected), FIREBASE_PROJECT_ID. */
const crypto = require('crypto');
const { put } = require('@vercel/blob');

const MAX_UPLOAD = 4 * 1024 * 1024;
const ALLOWED_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico',
  'pdf', 'txt', 'md', 'csv', 'json', 'log',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'zip', 'rar', '7z', 'tar', 'gz',
  'mp3', 'wav', 'ogg', 'mp4', 'webm', 'mov'
]);
const EXT_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  csv: 'text/csv', json: 'application/json', log: 'text/plain',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar', gz: 'application/gzip',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime'
};

let jwkCache = null;
let jwkExpires = 0;
async function getJwks() {
  if (jwkCache && Date.now() < jwkExpires) return jwkCache;
  const res = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  const data = await res.json();
  jwkCache = data.keys || [];
  jwkExpires = Date.now() + 3600_000;
  return jwkCache;
}

async function verifyFirebaseToken(token) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID not set');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const [h, p, s] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const keys = await getJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown kid');
  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'));
  if (!ok) throw new Error('bad signature');
  if (claims.aud !== projectId) throw new Error('bad audience');
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('bad issuer');
  if (!claims.sub || claims.exp * 1000 < Date.now()) throw new Error('expired');
  return claims.sub;
}

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) { over = true; chunks.length = 0; return; }
      chunks.push(chunk);
    });
    req.on('end', () => (over ? reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' })) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'Method not allowed.' });
    const authHeader = String((req.headers && req.headers.authorization) || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    let uid;
    try {
      uid = await verifyFirebaseToken(token);
    } catch {
      return json(res, 401, { ok: false, error: 'Not logged in.' });
    }
    const name = String(new URL(req.url || '/', 'http://localhost').searchParams.get('name') || '').slice(0, 120);
    const ext = name.split('.').pop().toLowerCase();
    if (!name || !ALLOWED_EXT.has(ext)) return json(res, 400, { ok: false, error: 'File type not allowed.' });
    let body;
    try {
      body = await readBody(req, MAX_UPLOAD);
    } catch (err) {
      if (err.code === 'TOO_LARGE') return json(res, 413, { ok: false, error: 'File too large (max 4 MB).' });
      throw err;
    }
    if (!body.length) return json(res, 400, { ok: false, error: 'Empty file.' });
    const hex = crypto.randomBytes(12).toString('hex');
    const blob = await put(`uploads/${uid}/${hex}.${ext}`, body, {
      access: 'public',
      contentType: EXT_TYPES[ext] || 'application/octet-stream'
    });
    return json(res, 200, { ok: true, url: blob.url, name, size: body.length, type: blob.contentType || EXT_TYPES[ext] || 'application/octet-stream' });
  } catch (err) {
    console.error('[upload]', err);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'Upload failed.' });
  }
};
