/* Integration parity suite for the Firebase transport (public/transport.js),
   run against the Auth/Firestore/Storage emulators:
     npx firebase emulators:exec --project demo-chatter --only auth,firestore,storage "node test/firebase-transport.js"
   Loads the browser transport in a vm sandbox with the npm SDK injected and
   drives it through the same scenarios the old socket/poll suites covered,
   plus regression checks for defects found in the pre-migration audit. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sdk = {
  ...require('firebase/app'),
  ...require('firebase/auth'),
  ...require('firebase/firestore'),
  ...require('firebase/storage')
};

const CONFIG = {
  apiKey: 'demo',
  authDomain: 'demo-chatter.firebaseapp.com',
  projectId: 'demo-chatter',
  storageBucket: 'demo-chatter.appspot.com',
  appId: '1:0:web:demo'
};

/* Load transport.js in THIS realm (not a vm sandbox): objects created in a
   separate vm realm fail Firestore's instanceof checks. Each client gets its
   own `window` global swapped in before its transport is created; transports
   only read `window` at creation time (plus crypto in uploadFile, which is
   the shared global object), so sequential creation is safe. */
const TRANSPORT_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'transport.js'), 'utf8');

function freshWindow() {
  const window = {
    __FB_SDK__: sdk,
    FIREBASE_CONFIG: CONFIG,
    location: { hostname: 'localhost' },
    addEventListener() {},
    crypto: globalThis.crypto
  };
  window.window = window;
  return window;
}

const results = [];
function check(name, ok) {
  results.push([name, Boolean(ok)]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 9000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(60);
  }
  return fn();
}
const emitAck = (c, ev, payload) => new Promise((r) => c.tr.emit(ev, payload, r));

async function makeClient() {
  globalThis.window = freshWindow();
  vm.runInThisContext(TRANSPORT_SRC, { filename: 'transport.js' });
  const tr = await globalThis.window.createChatTransport();
  const c = { tr, ev: { message: [], presence: [], typing: [], 'message-edited': [], 'message-deleted': [], 'forced-rename': [] } };
  for (const ev of Object.keys(c.ev)) tr.on(ev, (p) => c.ev[ev].push(p));
  tr.start();
  return c;
}

async function main() {
  const A = await makeClient();
  const B = await makeClient();
  const G = await makeClient();
  const G2 = await makeClient();

  const regA = await emitAck(A, 'register', { username: 'Alice', password: 'secret123', confirm: 'secret123' });
  check('register Alice succeeds', regA.ok === true && regA.username === 'Alice');

  const dup = await emitAck(B, 'register', { username: 'Alice', password: 'secret123', confirm: 'secret123' });
  check('duplicate username rejected', dup.ok === false && dup.error === 'That username is already taken.');

  const shortName = await emitAck(B, 'register', { username: 'Al', password: 'secret123', confirm: 'secret123' });
  check('short username rejected', shortName.ok === false);

  const regB = await emitAck(B, 'register', { username: 'Bob', password: 'hunter2000', confirm: 'hunter2000' });
  check('register Bob succeeds', regB.ok === true && regB.username === 'Bob');

  const badLogin = await emitAck(G, 'login', { username: 'Alice', password: 'wrong-password' });
  check('wrong password rejected', badLogin.ok === false && badLogin.error === 'Invalid username or password.');

  const joinG = await emitAck(G, 'join', { username: 'Dave', room: 'General' });
  check('guest Dave joins General', joinG.ok === true && joinG.guest === true && joinG.room === 'General');

  const joinA = await emitAck(A, 'join', { room: 'General' });
  check('Alice joins General', joinA.ok === true && joinA.guest === false);

  const joinB = await emitAck(B, 'join', { room: 'general' });
  check('joining as "general" lands in canonical "General"', joinB.ok === true && joinB.room === 'General');

  const stealName = await emitAck(G2, 'join', { username: 'Alice', room: 'General' });
  check('guest cannot take account name', stealName.ok === false && stealName.error === 'That name belongs to an account — log in to use it.');

  const dupGuest = await emitAck(G2, 'join', { username: 'Dave', room: 'General' });
  check('duplicate guest name in room rejected', dupGuest.ok === false && dupGuest.error === 'That name is already used in this room.');

  check(
    'presence lists Alice, Bob, Dave',
    await waitFor(() => A.ev.presence.some((p) => ['Alice', 'Bob', 'Dave'].every((n) => p.users.includes(n))))
  );

  A.tr.emit('message', 'hello room 🚀');
  check('message delivered to other client', await waitFor(() => B.ev.message.some((m) => m.text === 'hello room 🚀')));
  check('sender gets own message echo', A.ev.message.some((m) => m.text === 'hello room 🚀'));
  const helloId = (B.ev.message.find((m) => m.text === 'hello room 🚀') || {}).id;

  B.tr.emit('message', 'case probe');
  check('case-variant room: realtime delivery works (audit defect #5)',
    await waitFor(() => A.ev.message.some((m) => m.text === 'case probe')));
  const caseId = (A.ev.message.find((m) => m.text === 'case probe') || {}).id;

  A.tr.emit('typing', true);
  check('typing delivered', await waitFor(() => B.ev.typing.some((t) => t.username === 'Alice' && t.isTyping === true)));
  A.tr.emit('typing', false);
  check('typing clear delivered', await waitFor(() => B.ev.typing.some((t) => t.username === 'Alice' && t.isTyping === false)));

  await sleep(600); // clear spacing window from the previous stamp
  A.tr.emit('message', 'rapid-one');
  check('first rapid message lands', await waitFor(() => B.ev.message.some((m) => m.text === 'rapid-one')));
  A.tr.emit('message', 'rapid-two'); // immediately after receipt: inside the window
  await sleep(900);
  check('second rapid message dropped by spacing rule', !B.ev.message.some((m) => m.text === 'rapid-two'));
  A.tr.emit('message', 'rapid-three');
  check('message after spacing window lands', await waitFor(() => B.ev.message.some((m) => m.text === 'rapid-three')));

  let uploadInfo = null;
  let uploadErr = null;
  try {
    uploadInfo = await A.tr.uploadFile(new File(['hello'], 'note.txt', { type: 'text/plain' }));
  } catch (e) { uploadErr = e; }
  check('uploadFile returns firestore file ref', !uploadErr && uploadInfo && typeof uploadInfo.fileId === 'string' && uploadInfo.url === `firestore://files/${uploadInfo.fileId}`);
  if (uploadInfo) {
    await sleep(500); // clear the 334ms spacing window from rapid-three
    A.tr.emit('message', { text: '', file: uploadInfo });
    check('file message delivered with fileId', await waitFor(() => B.ev.message.some((m) => m.file && m.file.fileId === uploadInfo.fileId)));
    let dlText = null;
    try {
      const blob = await B.tr.downloadFile(uploadInfo.fileId);
      dlText = await blob.text();
    } catch {}
    check('downloadFile reassembles uploaded bytes', dlText === 'hello');
  }

  let badExtErr = null;
  try { await A.tr.uploadFile(new File(['x'], 'x.exe')); } catch (e) { badExtErr = e; }
  check('disallowed upload type rejected', badExtErr && badExtErr.message === 'File type not allowed.');

  let bigErr = null;
  try { await A.tr.uploadFile(new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'big.txt')); } catch (e) { bigErr = e; }
  check('oversized upload rejected', bigErr && bigErr.message === 'File too large (max 4 MB).');

  const editRes = await emitAck(A, 'edit-message', { id: helloId, text: 'hello v2 🎉' });
  check('edit own message succeeds', editRes.ok === true);
  check('edit broadcast with exact emoji text',
    await waitFor(() => B.ev['message-edited'].some((e) => e.id === helloId && e.text === 'hello v2 🎉')));

  const foreignEdit = await emitAck(B, 'edit-message', { id: helloId, text: 'hacked' });
  check('cannot edit others message', foreignEdit.ok === false && foreignEdit.error === 'You can only edit your own messages.');

  const guestDelete = await emitAck(G, 'delete-message', { id: caseId });
  check('guest cannot delete others message (audit defect #1)', guestDelete.ok === false && guestDelete.error === 'You can only delete your own messages.');

  const delRes = await emitAck(B, 'delete-message', { id: caseId });
  check('delete own message succeeds', delRes.ok === true);
  check('deletion broadcast', await waitFor(() => A.ev['message-deleted'].some((d) => d.id === caseId)));

  const profUp = await emitAck(A, 'update-profile', { bio: 'Alice here 🎨', hue: 210 });
  check('update profile succeeds', profUp.ok === true && profUp.hue === 210);
  const profGet = await emitAck(B, 'get-profile', { username: 'Alice' });
  check('get profile returns bio/hue', profGet.ok === true && profGet.bio === 'Alice here 🎨' && profGet.hue === 210 && profGet.isAccount === true);

  const badHue = await emitAck(A, 'update-profile', { bio: 'x', hue: 999 });
  check('out-of-range hue rejected', badHue.ok === false && badHue.error === 'Pick a color between 0 and 359.');
  const longBio = await emitAck(A, 'update-profile', { bio: 'x'.repeat(121), hue: 10 });
  check('overlong bio rejected', longBio.ok === false && longBio.error === 'Bio must be 120 characters or fewer.');
  const guestProf = await emitAck(G, 'update-profile', { bio: 'sneaky', hue: 10 });
  check('guest cannot update profile', guestProf.ok === false && guestProf.error === 'Profile update requires an account — log in first.');

  await sleep(500); // clear spacing window from the file message stamp
  A.tr.emit('message', 'huey');
  check('message carries account hue', await waitFor(() => B.ev.message.some((m) => m.text === 'huey' && m.hue === 210)));
  check('presence carries hues map', await waitFor(() => B.ev.presence.some((p) => p.hues && p.hues.Alice === 210)));

  const dmJoinA = await emitAck(A, 'join', { room: 'dm:alice:bob' });
  check('Alice opens DM with Bob', dmJoinA.ok === true && dmJoinA.dmWith === 'Bob');
  const dms = await emitAck(B, 'get-dms', {});
  check('Bob DM list shows Alice', Array.isArray(dms) && dms.some((d) => d.with === 'Alice'));
  const dmRoomId = (dms.find((d) => d.with === 'Alice') || {}).room;
  const dmJoinB = await emitAck(B, 'join', { room: dmRoomId });
  check('Bob joins DM', dmJoinB.ok === true);
  await sleep(500); // clear spacing window from the huey stamp
  A.tr.emit('message', 'secret dm 🤫');
  check('DM message delivered to participant', await waitFor(() => B.ev.message.some((m) => m.text === 'secret dm 🤫')));
  await sleep(400);
  check('DM message not leaked to non-participant', !G.ev.message.some((m) => m.text === 'secret dm 🤫'));

  const guestDm = await emitAck(G, 'join', { username: 'Dave', room: 'dm:alice:bob' });
  check('guest cannot open DM', guestDm.ok === false && guestDm.error === 'Direct messages require an account — log in first.');

  const selfDm = await emitAck(A, 'join', { room: 'dm:alice:alice' });
  check('self-DM rejected', selfDm.ok === false && selfDm.error === 'You cannot message yourself.');

  const rooms = await emitAck(B, 'get-rooms', {});
  check('get-rooms lists public rooms only', Array.isArray(rooms) && rooms.includes('General') && !rooms.some((r) => String(r).startsWith('dm:')));

  const cpBad = await emitAck(A, 'change-password', { current: 'wrong-password', next: 'secret456', confirm: 'secret456' });
  check('change-password rejects wrong current', cpBad.ok === false && cpBad.error === 'Current password is incorrect.');
  const cpOk = await emitAck(A, 'change-password', { current: 'secret123', next: 'secret456', confirm: 'secret456' });
  check('change-password succeeds', cpOk.ok === true);

  const A2 = await makeClient();
  const relogin = await emitAck(A2, 'login', { username: 'Alice', password: 'secret456' });
  check('login with new password works', relogin.ok === true && relogin.username === 'Alice');

  const authB = await emitAck(B, 'auth', {});
  check('auth verify returns username for signed-in account', authB.ok === true && authB.username === 'Bob');

  await emitAck(A, 'join', { room: 'General' });
  await emitAck(B, 'join', { room: 'General' });
  B.tr.emit('message', '🎨 poll emoji 😀');
  check('emoji message roundtrips exactly', await waitFor(() => A.ev.message.some((m) => m.text === '🎨 poll emoji 😀')));

  // Forced rename: account takes over a guest's name in the room.
  const G3 = await makeClient();
  const joinEve = await emitAck(G3, 'join', { username: 'Eve', room: 'General' });
  check('guest Eve joins', joinEve.ok === true);
  const E = await makeClient();
  await emitAck(E, 'register', { username: 'Eve', password: 'eve-secret1', confirm: 'eve-secret1' });
  const joinAccEve = await emitAck(E, 'join', { room: 'General' });
  check('account Eve joins over guest slot', joinAccEve.ok === true);
  check('guest forced-rename event fires',
    await waitFor(() => G3.ev['forced-rename'].some((f) => /^Eve-\d{3}$/.test(f.username || ''))));
  E.tr.emit('message', 'i am eve');
  check('renamed guest still receives room messages', await waitFor(() => G3.ev.message.some((m) => m.text === 'i am eve')));

  const out = await emitAck(A2, 'logout', {});
  check('logout acks ok', out.ok === true);
  const authOut = await emitAck(A2, 'auth', {});
  check('auth fails after logout', authOut.ok === false);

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
