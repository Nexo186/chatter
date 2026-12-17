/* Static smoke suite: serves public/ with a tiny in-test static server and
   verifies the Firebase-era frontend assets (no backend endpoints remain). */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3201;
const BASE = `http://localhost:${PORT}`;
const PUBLIC = path.join(__dirname, '..', 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.statusCode = 404;
    return res.end('not found');
  }
  res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

function get(u) {
  return fetch(BASE + u).then(async (r) => ({ status: r.status, text: await r.text() }));
}

async function main() {
  await new Promise((r) => server.listen(PORT, r));
  const results = [];
  const idx = await get('/');
  results.push(['index serves', idx.status === 200]);
  results.push(['index references transport.js', idx.text.includes('transport.js')]);
  results.push(['index references firebase-config.js', idx.text.includes('firebase-config.js')]);
  results.push(['index has no socket.io tag', !idx.text.includes('/socket.io/socket.io.js')]);
  results.push(['index has no backend api calls', !idx.text.includes('/api/')]);
  results.push(['index has profile modal markup', idx.text.includes('profile-overlay')]);
  results.push(['index has emoji picker markup', idx.text.includes('emoji-picker')]);
  results.push(['index has android download link', idx.text.includes('apk-download')]);
  const files = ['/transport.js', '/firebase-config.js', '/emoji.js', '/app.js', '/style.css'];
  for (const f of files) {
    const r = await get(f);
    results.push([`${f} serves`, r.status === 200 && r.text.length > 0]);
  }
  const api = await get('/api/capabilities');
  results.push(['old backend endpoint 404s', api.status === 404]);
  const traversal = await get('/../firestore.rules');
  results.push(['path traversal outside public/ blocked', traversal.status === 404]);

  server.close();
  let failed = 0;
  for (const [name, ok] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}`);
    if (!ok) failed++;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exit(1);
});
