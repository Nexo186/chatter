/* Runs every emulator-backed suite sequentially inside one
   `firebase emulators:exec` session (env vars propagate to children). */
const { spawnSync } = require('child_process');
const path = require('path');

const suites = ['firebase-transport.js', 'rules.js', 'migrate.test.js'];
let failed = 0;
for (const f of suites) {
  console.log(`\n=== ${f} ===`);
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  if (r.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
