/* Migration proof: builds a legacy-schema SQLite fixture (including legacy
   scrypt password hashes in the old `saltHex:hashHex` format), runs
   scripts/migrate-from-sqlite.js against the emulators, and verifies the
   imported data in Auth + Firestore + Storage.
   Note: the Auth emulator cannot verify imported password hashes (its
   password check is fake), so this proves import acceptance and data shape;
   actual legacy-password login is verified by STANDARD_SCRYPT construction
   and must be smoke-tested once on a real project. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { runMigration } = require('../scripts/migrate-from-sqlite');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { collection, getDocs } = require('firebase/firestore');

const results = [];
function check(name, ok) {
  results.push([name, Boolean(ok)]);
}

function legacyHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatter-migrate-'));
  const dbPath = path.join(tmp, 'legacy.db');
  const uploadDir = path.join(tmp, 'uploads');
  fs.mkdirSync(uploadDir);
  fs.writeFileSync(path.join(uploadDir, 'abcdef0123456789abcdef01.txt'), 'hello');

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pass TEXT NOT NULL, bio TEXT NOT NULL DEFAULT '', hue INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE rooms (name TEXT PRIMARY KEY COLLATE NOCASE, created_at INTEGER NOT NULL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL COLLATE NOCASE,
      username TEXT NOT NULL, text TEXT NOT NULL, file TEXT, sender_id INTEGER, edited_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE dms (room TEXT PRIMARY KEY, user_a TEXT NOT NULL COLLATE NOCASE,
      user_b TEXT NOT NULL COLLATE NOCASE, created_at INTEGER NOT NULL);
  `);
  const t = Date.now();
  db.prepare('INSERT INTO users (id, username, pass, bio, hue, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(1, 'LegacyAlice', legacyHash('secret123'), 'Alice bio', 210, t);
  db.prepare('INSERT INTO users (id, username, pass, bio, hue, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(2, 'LegacyBob', legacyHash('hunter2000'), '', null, t);
  db.prepare('INSERT INTO rooms (name, created_at) VALUES (?, ?)').run('General', t);
  db.prepare('INSERT INTO rooms (name, created_at) VALUES (?, ?)').run('Random', t);
  const insMsg = db.prepare('INSERT INTO messages (id, room, username, text, file, sender_id, edited_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insMsg.run(1, 'General', 'LegacyAlice', 'hello 🚀', null, 1, null, t);
  insMsg.run(2, 'General', 'Dave', 'guest hi', null, null, null, t + 1);
  insMsg.run(3, 'General', 'LegacyAlice', 'edited text', null, 1, t + 2, t + 1);
  insMsg.run(4, 'General', 'LegacyBob', '', JSON.stringify({ url: '/uploads/abcdef0123456789abcdef01.txt', name: 'note.txt', size: 5, type: 'text/plain' }), 2, null, t + 3);
  insMsg.run(5, 'dm:legacyalice:legacybob', 'LegacyAlice', 'secret dm', null, 1, null, t + 4);
  db.prepare('INSERT INTO dms (room, user_a, user_b, created_at) VALUES (?, ?, ?, ?)').run('dm:legacyalice:legacybob', 'LegacyAlice', 'LegacyBob', t);
  db.close();

  const admin = require('firebase-admin');
  admin.initializeApp({ projectId: 'demo-chatter' });
  const firestore = admin.firestore();
  const auth = admin.auth();
  const blobCalls = [];
  const blobPut = async ({ pathname, data, contentType }) => {
    blobCalls.push({ pathname, data: String(data), contentType });
    return `https://teststore.public.blob.vercel-storage.com/${pathname}`;
  };

  const summary = await runMigration({ dbPath, uploadDir, firestore, auth, blobPut });
  check('migration summary counts', summary.users === 2 && summary.rooms === 3 && summary.messages === 5);
  check('local file uploaded to blob store', summary.filesUploaded === 1 && summary.filesMissing === 0);

  const aliceAuth = await auth.getUserByEmail('legacyalice@users.chatter.app');
  check('imported auth user exists with mapped uid', aliceAuth.uid === 'user_1' && aliceAuth.displayName === 'LegacyAlice');

  const claim = (await firestore.doc('usernames/legacyalice').get()).data();
  check('username claim imported', claim && claim.uid === 'user_1' && claim.username === 'LegacyAlice');

  const aliceDoc = (await firestore.doc('users/user_1').get()).data();
  check('profile imported (bio/hue/guest=false)',
    aliceDoc.bio === 'Alice bio' && aliceDoc.hue === 210 && aliceDoc.guest === false);

  const general = (await firestore.doc('rooms/general').get()).data();
  check('public room canonical name preserved', general.name === 'General' && general.type === 'public');

  const gMsgs = await firestore.collection('rooms/general/messages').get();
  const byId = {};
  gMsgs.docs.forEach((d) => { byId[d.id] = d.data(); });
  check('general messages imported (migrated ids present)',
    ['1', '2', '3', '4'].every((id) => byId[id]));
  check('legacy guest message keeps null uid', byId['2'] && byId['2'].uid === null && byId['2'].username === 'Dave');
  check('edited flag preserved', byId['3'] && byId['3'].editedAt != null && byId['3'].text === 'edited text');
  check('file message url rewritten to storage',
    byId['4'] && byId['4'].file && byId['4'].file.url.includes('abcdef0123456789abcdef01.txt') && !byId['4'].file.url.startsWith('/uploads/'));
  check('blob upload recorded with expected path+bytes',
    blobCalls.length === 1
    && blobCalls[0].pathname === 'uploads/user_2/abcdef0123456789abcdef01.txt'
    && blobCalls[0].data === 'hello');

  const dm = (await firestore.doc('rooms/dm:legacyalice:legacybob').get()).data();
  check('DM room imported with participants', dm.type === 'dm' && JSON.stringify(dm.participants) === JSON.stringify(['legacyalice', 'legacybob']));
  const dmMsgs = await firestore.collection('rooms/dm:legacyalice:legacybob/messages').get();
  check('DM messages imported', dmMsgs.size === 1 && dmMsgs.docs[0].data().text === 'secret dm');
  const dmIndex = (await firestore.doc('users/user_2/dms/legacyalice').get()).data();
  check('DM index doc imported for Bob', dmIndex && dmIndex.room === 'dm:legacyalice:legacybob' && dmIndex.with === 'LegacyAlice');

  // Rules view of migrated data: participants read, outsiders don't.
  const testEnv = await initializeTestEnvironment({
    projectId: 'demo-chatter',
    firestore: { rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') }
  });
  const aliceCtx = testEnv.authenticatedContext('user_1');
  const malloryCtx = testEnv.authenticatedContext('mallory-uid');
  try {
    await assertSucceeds(getDocs(collection(aliceCtx.firestore(), 'rooms/dm:legacyalice:legacybob/messages')));
    check('migrated DM readable by participant under rules', true);
  } catch { check('migrated DM readable by participant under rules', false); }
  try {
    await assertFails(getDocs(collection(malloryCtx.firestore(), 'rooms/dm:legacyalice:legacybob/messages')));
    check('migrated DM hidden from outsider under rules', true);
  } catch { check('migrated DM hidden from outsider under rules', false); }
  await testEnv.cleanup();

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
  process.exit(1);
});
