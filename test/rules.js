/* Security-rules suite (@firebase/rules-unit-testing against emulators).
   Proves the enforcement that used to live in lib/actions.js now holds in
   firestore.rules / storage.rules: DM privacy, edit/delete ownership,
   message validation, flood spacing, and storage path/type/size limits. */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const {
  doc, collection, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  writeBatch, serverTimestamp, Timestamp
} = require('firebase/firestore');
const { ref, uploadBytes, getDownloadURL } = require('firebase/storage');

const results = [];
function check(name, ok) {
  results.push([name, Boolean(ok)]);
}
async function expectFail(name, promise) {
  try { await assertFails(promise); check(name, true); }
  catch { check(name, false); }
}
async function expectOk(name, promise) {
  try { await assertSucceeds(promise); check(name, true); return true; }
  catch { check(name, false); return false; }
}

async function main() {
  const testEnv = await initializeTestEnvironment({
    projectId: 'demo-chatter',
    firestore: { rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') },
    storage: { rules: fs.readFileSync(path.join(__dirname, '..', 'storage.rules'), 'utf8') }
  });
  await testEnv.clearFirestore();

  const now = Timestamp.now();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', 'alice-uid'), { username: 'Alice', usernameLower: 'alice', guest: false, bio: '', hue: 210, lastMsgAt: null });
    await setDoc(doc(db, 'users', 'bob-uid'), { username: 'Bob', usernameLower: 'bob', guest: false, bio: '', hue: null, lastMsgAt: null });
    await setDoc(doc(db, 'users', 'charlie-uid'), { username: 'Charlie', usernameLower: 'charlie', guest: false, bio: '', hue: null, lastMsgAt: null });
    await setDoc(doc(db, 'usernames', 'alice'), { username: 'Alice', usernameLower: 'alice', uid: 'alice-uid' });
    await setDoc(doc(db, 'usernames', 'bob'), { username: 'Bob', usernameLower: 'bob', uid: 'bob-uid' });
    await setDoc(doc(db, 'usernames', 'charlie'), { username: 'Charlie', usernameLower: 'charlie', uid: 'charlie-uid' });
    await setDoc(doc(db, 'rooms', 'general'), { name: 'General', type: 'public', createdAt: now });
    await setDoc(doc(db, 'rooms', 'dm:alice:bob'), { type: 'dm', participants: ['alice', 'bob'], participantNames: ['Alice', 'Bob'], createdAt: now });
    await setDoc(doc(db, 'rooms', 'dm:alice:bob', 'messages', 'seed1'), {
      username: 'Alice', uid: 'alice-uid', text: 'secret', file: null, hue: 210, editedAt: null, createdAt: now
    });
    await setDoc(doc(db, 'users', 'bob-uid', 'dms', 'alice'), { room: 'dm:alice:bob', with: 'Alice' });
  });

  const alice = testEnv.authenticatedContext('alice-uid');
  const bob = testEnv.authenticatedContext('bob-uid');
  const charlie = testEnv.authenticatedContext('charlie-uid');
  const anon = testEnv.unauthenticatedContext();
  const aDb = alice.firestore();
  const bDb = bob.firestore();
  const cDb = charlie.firestore();

  await expectFail('unauthenticated cannot read profiles', getDoc(doc(anon.firestore(), 'users', 'alice-uid')));
  await expectOk('signed-in can read other profile', getDoc(doc(aDb, 'users', 'bob-uid')));
  await expectFail('cannot update another user doc', updateDoc(doc(aDb, 'users', 'bob-uid'), { bio: 'hacked' }));
  await expectFail('cannot claim a username for someone else',
    setDoc(doc(aDb, 'usernames', 'mallory'), { username: 'Mallory', usernameLower: 'mallory', uid: 'bob-uid' }));

  // Valid message create (stamp + message atomically) — captures the id for ownership tests.
  const msgRef = doc(collection(aDb, 'rooms', 'general', 'messages'));
  const postBatch = (db, uid, data, stampUid) => {
    const b = writeBatch(db);
    b.update(doc(db, 'users', stampUid), { lastMsgAt: serverTimestamp() });
    const r = data.__ref || doc(collection(db, 'rooms', 'general', 'messages'));
    b.set(r, data.doc);
    return { promise: b.commit(), ref: r };
  };
  const first = postBatch(aDb, 'alice-uid', {
    __ref: msgRef,
    doc: { username: 'Alice', uid: 'alice-uid', text: 'rules hello', file: null, hue: 210, editedAt: null, createdAt: serverTimestamp() }
  }, 'alice-uid');
  await expectOk('valid message create succeeds (with stamp)', first.promise);

  await expectFail('non-author cannot edit message',
    updateDoc(doc(bDb, 'rooms', 'general', 'messages', msgRef.id), { text: 'hacked', editedAt: serverTimestamp() }));
  await expectOk('author can edit own message',
    updateDoc(doc(aDb, 'rooms', 'general', 'messages', msgRef.id), { text: 'edited', editedAt: serverTimestamp() }));
  await expectFail('non-author cannot delete message',
    deleteDoc(doc(bDb, 'rooms', 'general', 'messages', msgRef.id)));

  const rapid = postBatch(aDb, 'alice-uid', {
    doc: { username: 'Alice', uid: 'alice-uid', text: 'too fast', file: null, hue: 210, editedAt: null, createdAt: serverTimestamp() }
  }, 'alice-uid');
  await expectFail('second message inside spacing window rejected', rapid.promise);

  const oversize = postBatch(aDb, 'alice-uid', {
    doc: { username: 'Alice', uid: 'alice-uid', text: 'x'.repeat(3000), file: null, hue: 210, editedAt: null, createdAt: serverTimestamp() }
  }, 'alice-uid');
  await expectFail('oversized text rejected', oversize.promise);

  const foreign = postBatch(aDb, 'alice-uid', {
    doc: {
      username: 'Alice', uid: 'alice-uid', text: '', hue: 210, editedAt: null, createdAt: serverTimestamp(),
      file: { url: 'https://otherstore.public.blob.vercel-storage.com/junk/x.png', name: 'x.png', size: 1, type: 'image/png' }
    }
  }, 'alice-uid');
  await expectFail('foreign blob url attachment rejected', foreign.promise);

  await expectFail('non-participant cannot read DM messages',
    getDocs(collection(cDb, 'rooms', 'dm:alice:bob', 'messages')));
  await expectOk('participant can read DM messages',
    getDocs(collection(aDb, 'rooms', 'dm:alice:bob', 'messages')));

  const dmPost = writeBatch(cDb);
  dmPost.update(doc(cDb, 'users', 'charlie-uid'), { lastMsgAt: serverTimestamp() });
  dmPost.set(doc(collection(cDb, 'rooms', 'dm:alice:bob', 'messages')), {
    username: 'Charlie', uid: 'charlie-uid', text: 'intrusion', file: null, hue: null, editedAt: null, createdAt: serverTimestamp()
  });
  await expectFail('non-participant cannot post to DM', dmPost.commit());

  await expectOk('own presence create succeeds', setDoc(doc(aDb, 'rooms', 'general', 'presence', 'alice'), {
    username: 'Alice', usernameLower: 'alice', uid: 'alice-uid', account: true, hue: 210, typing: false, updatedAt: serverTimestamp()
  }));
  await expectFail('presence create for someone else rejected', setDoc(doc(aDb, 'rooms', 'general', 'presence', 'bob'), {
    username: 'Bob', usernameLower: 'bob', uid: 'bob-uid', account: true, hue: null, typing: false, updatedAt: serverTimestamp()
  }));

  await expectOk('own profile update succeeds', updateDoc(doc(aDb, 'users', 'alice-uid'), { bio: 'new bio' }));
  await expectFail('room doc cannot be overwritten', setDoc(doc(cDb, 'rooms', 'general'), {
    name: 'General', type: 'public', createdAt: serverTimestamp()
  }));

  await expectFail('cannot read another user DM index', getDoc(doc(aDb, 'users', 'bob-uid', 'dms', 'alice')));
  await expectOk('owner can read own DM index', getDoc(doc(bDb, 'users', 'bob-uid', 'dms', 'alice')));

  const aStore = alice.storage();
  const bStore = bob.storage();
  const anonStore = anon.storage();
  const goodName = `${'a'.repeat(24)}.txt`;
  await expectOk('storage upload to own path succeeds',
    uploadBytes(ref(aStore, `uploads/alice-uid/${goodName}`), new Uint8Array([104, 105]), { contentType: 'text/plain' }));
  await expectFail('storage upload to other user path rejected',
    uploadBytes(ref(bStore, `uploads/alice-uid/${goodName}`), new Uint8Array([104, 105]), { contentType: 'text/plain' }));
  await expectFail('storage upload with disallowed content type rejected',
    uploadBytes(ref(aStore, `uploads/alice-uid/${'b'.repeat(24)}.html`), new Uint8Array([104, 105]), { contentType: 'text/html' }));
  await expectFail('storage upload over 4 MB rejected',
    uploadBytes(ref(aStore, `uploads/alice-uid/${'c'.repeat(24)}.txt`), new Uint8Array(4 * 1024 * 1024 + 1), { contentType: 'text/plain' }));
  await expectFail('unauthenticated storage read rejected',
    getDownloadURL(ref(anonStore, `uploads/alice-uid/${goodName}`)));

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
