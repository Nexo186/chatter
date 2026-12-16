/* Chatter transport — Firebase edition.
   Same surface as the old socket/poll transports (on/emit with acks, plus an
   uploadFile() helper), so app.js barely changes. Preserves the old behavior:
   accounts (synthetic-email Firebase Auth + username claims), guests
   (anonymous auth + display name), rooms, DMs, presence with 45s freshness,
   typing, edit/delete, profiles, and 4 MB uploads (stored chunked in
   Firestore — Firebase Storage would need a Blaze billing plan).
   The difference: enforcement lives in firestore.rules/storage.rules, and
   guests get a stable per-browser uid — so guest messages can no longer be
   edited by a stranger who merely knows the display name. */
(function () {
  'use strict';

  const CDN = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-';
  const PRESENCE_TTL = 45000;
  const TYPING_TTL = 8000;
  const MAX_MESSAGE = 500;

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

  const take = (s, n) => [...String(s == null ? '' : s)].slice(0, n).join('');
  const lower = (s) => String(s || '').toLowerCase();
  const synthEmail = (lowerName) => `${lowerName}@users.chatter.app`;
  const validUsername = (name) => /^[\w\- ]{3,20}$/.test(name);
  const validRoomName = (name) => name.length >= 1 && /^[\w\- ]+$/.test(name);

  async function loadSdk() {
    if (window.__FB_SDK__) return window.__FB_SDK__;
    const [app, auth, fs] = await Promise.all([
      import(CDN + 'app.js'),
      import(CDN + 'auth.js'),
      import(CDN + 'firestore.js')
    ]);
    return { ...app, ...auth, ...fs };
  }

  function resolveConfig() {
    const cfg = window.FIREBASE_CONFIG || {};
    if (!cfg.projectId || String(cfg.projectId).startsWith('YOUR_')) {
      const host = (window.location && window.location.hostname) || '';
      if (host === 'localhost' || host === '127.0.0.1' || host === '') {
        return {
          config: {
            apiKey: 'demo-key',
            authDomain: 'demo-chatter.firebaseapp.com',
            projectId: 'demo-chatter',
            storageBucket: 'demo-chatter.appspot.com',
            appId: '1:0:web:demo'
          },
          emulator: true
        };
      }
      throw new Error('Firebase is not configured yet — fill in public/firebase-config.js');
    }
    const emuParam = typeof (window.location && window.location.search) === 'string'
      && new URLSearchParams(window.location.search).has('emu');
    return { config: cfg, emulator: cfg.projectId === 'demo-chatter' || cfg.useEmulator === true || emuParam };
  }

  function createBus() {
    const handlers = {};
    return {
      on(event, fn) {
        (handlers[event] || (handlers[event] = [])).push(fn);
        return this;
      },
      emitLocal(event, ...args) {
        const list = handlers[event];
        if (!list) return;
        list.slice().forEach((fn) => {
          try { fn(...args); } catch (err) { console.error(err); }
        });
      }
    };
  }

  window.createChatTransport = async function () {
    const sdk = await loadSdk();
    const { config, emulator } = resolveConfig();
    const app = sdk.initializeApp(config, 'chatter-' + Math.random().toString(36).slice(2, 8));
    const auth = sdk.getAuth(app);
    const db = sdk.getFirestore(app);
    if (emulator) {
      sdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      sdk.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }
    // Wait briefly for persisted auth so the welcome screen can restore a session.
    await Promise.race([
      new Promise((r) => sdk.onAuthStateChanged(auth, () => r(), () => r())),
      new Promise((r) => setTimeout(r, 3000))
    ]);

    const bus = createBus();
    let profile = null; // users/{uid} data for the signed-in user
    let displayName = ''; // current guest display name (accounts: profile.username)
    let room = null; // { roomId, appRoom, dmWith, unsubs, heartbeat, pid }
    let lastTypingSent = null;
    const typingSeen = new Set();

    const userRef = (uid) => sdk.doc(db, 'users', uid);
    const claimRef = (nameLower) => sdk.doc(db, 'usernames', nameLower);
    const roomRef = (roomId) => sdk.doc(db, 'rooms', roomId);
    const messagesCol = (roomId) => sdk.collection(db, 'rooms', roomId, 'messages');
    const presenceCol = (roomId) => sdk.collection(db, 'rooms', roomId, 'presence');
    const presenceRef = (roomId, pid) => sdk.doc(db, 'rooms', roomId, 'presence', pid);

    function mapErr(e, fallback) {
      const code = (e && e.code) || '';
      if (code === 'auth/too-many-requests') return 'Too many attempts. Try again later.';
      if (e && e.__msg) return e.__msg;
      return fallback;
    }
    function failWith(msg) {
      const e = new Error(msg);
      e.__msg = msg;
      return e;
    }

    async function fetchProfile(uid) {
      const snap = await sdk.getDoc(userRef(uid));
      return snap.exists() ? snap.data() : null;
    }

    async function ensureAnon() {
      if (auth.currentUser) return auth.currentUser;
      return (await sdk.signInAnonymously(auth)).user;
    }

    async function accountIdentity() {
      const u = auth.currentUser;
      if (!u || u.isAnonymous) return null;
      if (!profile) profile = await fetchProfile(u.uid);
      if (!profile || profile.guest) return null;
      return { uid: u.uid, guest: false, username: profile.username };
    }

    function publicMsg(d) {
      const data = d.data();
      return {
        id: d.id,
        username: data.username,
        text: data.text,
        time: data.createdAt && data.createdAt.toMillis ? data.createdAt.toMillis() : Date.now(),
        file: data.file || null,
        edited: Boolean(data.editedAt),
        hue: data.hue == null ? null : data.hue
      };
    }

    function applyTyping(names) {
      const mine = displayName;
      for (const name of names) {
        if (!typingSeen.has(name)) {
          typingSeen.add(name);
          bus.emitLocal('typing', { room: room && room.appRoom, username: name, isTyping: true });
        }
      }
      for (const name of [...typingSeen]) {
        if (!names.includes(name) || name === mine) {
          typingSeen.delete(name);
          if (name !== mine) bus.emitLocal('typing', { room: room && room.appRoom, username: name, isTyping: false });
        }
      }
    }

    function freshDocs(docs) {
      const now = Date.now();
      return docs.filter((d) => {
        const t = d.data().updatedAt;
        return t && t.toMillis && now - t.toMillis() < PRESENCE_TTL;
      });
    }

    async function writePresence(fields) {
      if (!room) return;
      try {
        await sdk.setDoc(presenceRef(room.roomId, room.pid), {
          username: displayName,
          usernameLower: lower(displayName),
          uid: auth.currentUser.uid,
          account: !auth.currentUser.isAnonymous,
          hue: profile && !profile.guest ? (profile.hue == null ? null : profile.hue) : null,
          typing: false,
          ...fields,
          updatedAt: sdk.serverTimestamp()
        }, { merge: true });
      } catch (e) { /* presence is best-effort */ }
    }

    async function forcedRename() {
      if (!room || !auth.currentUser) return;
      const old = displayName;
      const renamed = take(`${old}-${Math.floor(Math.random() * 900 + 100)}`, 20);
      displayName = renamed;
      room.pid = lower(renamed);
      try { await sdk.updateDoc(userRef(auth.currentUser.uid), { username: renamed, usernameLower: lower(renamed) }); } catch {}
      await writePresence({});
      bus.emitLocal('forced-rename', { username: renamed, reason: 'That display name belongs to an account.' });
    }

    function subscribeRoom() {
      const r = room;
      const unsubs = [];

      unsubs.push(sdk.onSnapshot(
        sdk.query(messagesCol(r.roomId), sdk.orderBy('createdAt', 'asc'), sdk.limitToLast(100)),
        (snap) => {
          if (room !== r) return;
          for (const change of snap.docChanges()) {
            if (change.type === 'added') bus.emitLocal('message', publicMsg(change.doc));
            else if (change.type === 'modified') {
              const m = publicMsg(change.doc);
              bus.emitLocal('message-edited', { id: m.id, text: m.text });
            } else if (change.type === 'removed') {
              bus.emitLocal('message-deleted', { id: change.doc.id });
            }
          }
        },
        () => {}
      ));

      unsubs.push(sdk.onSnapshot(presenceCol(r.roomId), (snap) => {
        if (room !== r) return;
        const docs = freshDocs(snap.docs);
        const users = docs.map((d) => d.data().username).sort((a, b) => lower(a).localeCompare(lower(b)));
        const hues = {};
        for (const d of docs) {
          const data = d.data();
          if (data.hue != null) hues[data.username] = data.hue;
        }
        bus.emitLocal('presence', { room: r.appRoom, users, hues });
        const now = Date.now();
        const typing = docs
          .filter((d) => {
            const data = d.data();
            const t = data.updatedAt;
            return data.typing && t && t.toMillis && now - t.toMillis() < TYPING_TTL;
          })
          .map((d) => d.data().username)
          .filter((n) => n !== displayName);
        applyTyping(typing);
        // Forced rename: an account took over this presence slot (guest only).
        const mine = snap.docs.find((d) => d.id === r.pid);
        if (mine && auth.currentUser && auth.currentUser.isAnonymous) {
          const data = mine.data();
          if (data.uid !== auth.currentUser.uid && data.account === true) forcedRename();
        }
      }, () => {}));

      r.unsubs.push(...unsubs);
      r.heartbeat = setInterval(() => { writePresence({}); }, 15000);
    }

    async function leaveRoom() {
      if (!room) return;
      const r = room;
      room = null;
      r.unsubs.forEach((u) => { try { u(); } catch {} });
      if (r.heartbeat) clearInterval(r.heartbeat);
      typingSeen.clear();
      lastTypingSent = null;
      if (auth.currentUser) {
        try { await sdk.deleteDoc(presenceRef(r.roomId, r.pid)); } catch {}
      }
    }

    /* ---------- operations ---------- */

    async function opRegister({ username: raw, password, confirm }) {
      const username = String(raw || '').trim();
      const pw = String(password || '');
      const confirmPw = confirm != null ? String(confirm) : pw;
      if (!validUsername(username)) return { ok: false, error: 'Username: 3-20 chars, letters/numbers/spaces/-/_ only.' };
      if (pw.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
      if (pw !== confirmPw) return { ok: false, error: 'Passwords do not match.' };
      const nameLower = lower(username);
      let cred;
      try {
        cred = await sdk.createUserWithEmailAndPassword(auth, synthEmail(nameLower), pw);
      } catch (e) {
        if (e.code === 'auth/email-already-in-use') return { ok: false, error: 'That username is already taken.' };
        return { ok: false, error: mapErr(e, 'Registration failed.') };
      }
      try {
        await sdk.runTransaction(db, async (t) => {
          const snap = await t.get(claimRef(nameLower));
          if (snap.exists()) throw failWith('That username is already taken.');
          t.set(claimRef(nameLower), { username, usernameLower: nameLower, uid: cred.user.uid });
        });
      } catch (e) {
        try { await sdk.deleteUser(cred.user); } catch {}
        return { ok: false, error: mapErr(e, 'That username is already taken.') };
      }
      profile = { username, usernameLower: nameLower, guest: false, bio: '', hue: null, lastMsgAt: null };
      await sdk.setDoc(userRef(cred.user.uid), profile);
      displayName = username;
      return { ok: true, username };
    }

    async function opLogin({ username: raw, password }) {
      const username = String(raw || '').trim();
      const pw = String(password || '');
      if (!username || !pw) return { ok: false, error: 'Enter username and password.' };
      try {
        const cred = await sdk.signInWithEmailAndPassword(auth, synthEmail(lower(username)), pw);
        profile = await fetchProfile(cred.user.uid);
        const name = profile ? profile.username : username;
        displayName = name;
        return { ok: true, username: name };
      } catch (e) {
        return { ok: false, error: mapErr(e, 'Invalid username or password.') };
      }
    }

    async function opVerify() {
      const id = await accountIdentity();
      if (!id) return { ok: false, error: 'Session expired. Please log in again.' };
      displayName = id.username;
      return { ok: true, username: id.username };
    }

    async function opLogout() {
      await leaveRoom();
      profile = null;
      displayName = '';
      try { await sdk.signOut(auth); } catch {}
      return { ok: true };
    }

    async function opChangePassword({ current, next, confirm }) {
      const id = await accountIdentity();
      if (!id) return { ok: false, error: 'Session expired. Please log in again.' };
      const cur = String(current || '');
      const nxt = String(next || '');
      const confirmPw = confirm != null ? String(confirm) : nxt;
      if (!cur || !nxt) return { ok: false, error: 'Enter your current and new password.' };
      if (nxt.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
      if (nxt !== confirmPw) return { ok: false, error: 'Passwords do not match.' };
      try {
        const cred = sdk.EmailAuthProvider.credential(synthEmail(lower(id.username)), cur);
        await sdk.reauthenticateWithCredential(auth.currentUser, cred);
      } catch (e) {
        console.error('[change-password:reauth]', e);
        return { ok: false, error: mapErr(e, 'Current password is incorrect.') };
      }
      try {
        await sdk.updatePassword(auth.currentUser, nxt);
        return { ok: true };
      } catch (e) {
        console.error('[change-password]', e);
        return { ok: false, error: mapErr(e, 'Password change failed.') };
      }
    }

    async function opJoin(payload) {
      const roomRaw = take(String((payload && payload.room) || '').trim(), 24);
      let identity = await accountIdentity();
      if (!identity) {
        const u = await ensureAnon();
        let name = take(String((payload && payload.username) || '').trim(), 20);
        if (!name) return { ok: false, error: 'Enter a display name.' };
        const claim = await sdk.getDoc(claimRef(lower(name)));
        if (claim.exists()) return { ok: false, error: 'That name belongs to an account — log in to use it.' };
        identity = { uid: u.uid, guest: true, username: name };
        profile = await fetchProfile(u.uid);
        if (!profile) {
          profile = { username: name, usernameLower: lower(name), guest: true, bio: '', hue: null, lastMsgAt: null };
          await sdk.setDoc(userRef(u.uid), profile);
        } else if (profile.username !== name) {
          profile = { ...profile, username: name, usernameLower: lower(name) };
          await sdk.updateDoc(userRef(u.uid), { username: name, usernameLower: lower(name) });
        }
      }
      displayName = identity.username;

      let roomId;
      let appRoom;
      let dmWith = null;
      let dmParts = null;
      if (roomRaw.startsWith('dm:')) {
        if (identity.guest) return { ok: false, error: 'Direct messages require an account — log in first.' };
        const parts = roomRaw.slice(3).split(':');
        if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, error: 'Invalid conversation.' };
        const meLower = lower(identity.username);
        const otherLower = parts[0] === meLower ? parts[1] : parts[1] === meLower ? parts[0] : null;
        if (!otherLower || otherLower === meLower) {
          return { ok: false, error: otherLower === meLower ? 'You cannot message yourself.' : 'You are not part of this conversation.' };
        }
        const otherClaim = await sdk.getDoc(claimRef(otherLower));
        if (!otherClaim.exists()) return { ok: false, error: 'That user does not exist.' };
        dmWith = otherClaim.data().username;
        const otherUid = otherClaim.data().uid;
        const sorted = [meLower, otherLower].sort();
        roomId = `dm:${sorted[0]}:${sorted[1]}`;
        appRoom = roomId;
        const namesByLower = { [meLower]: identity.username, [otherLower]: dmWith };
        dmParts = { participants: sorted, participantNames: sorted.map((l) => namesByLower[l]), otherUid, otherLower };
      } else {
        if (!validRoomName(roomRaw)) return { ok: false, error: 'Room names use letters, numbers, spaces, - and _.' };
        roomId = lower(roomRaw);
        appRoom = roomRaw;
      }

      await leaveRoom();

      // Ensure the room doc exists (first creator's casing wins for public rooms).
      let canonicalName = appRoom;
      await sdk.runTransaction(db, async (t) => {
        const ref = roomRef(roomId);
        const snap = await t.get(ref);
        if (!snap.exists()) {
          if (dmParts) {
            t.set(ref, { type: 'dm', participants: dmParts.participants, participantNames: dmParts.participantNames, createdAt: sdk.serverTimestamp() });
          } else {
            t.set(ref, { name: roomRaw, type: 'public', createdAt: sdk.serverTimestamp() });
          }
        } else if (!dmParts) {
          canonicalName = snap.data().name;
        }
      });
      if (!dmParts) appRoom = canonicalName;

      // Presence claim (transaction): unique name per room, accounts may take
      // over a guest's slot (the guest self-renames via its presence listener).
      const pid = lower(identity.username);
      try {
        await sdk.runTransaction(db, async (t) => {
          const ref = presenceRef(roomId, pid);
          const snap = await t.get(ref);
          const fresh = snap.exists() && snap.data().updatedAt && Date.now() - snap.data().updatedAt.toMillis() < PRESENCE_TTL;
          if (fresh && snap.data().uid !== identity.uid) {
            if (identity.guest || snap.data().account !== false) {
              throw failWith('That name is already used in this room.');
            }
          }
          t.set(ref, {
            username: identity.username,
            usernameLower: pid,
            uid: identity.uid,
            account: !identity.guest,
            hue: profile && !profile.guest ? (profile.hue == null ? null : profile.hue) : null,
            typing: false,
            updatedAt: sdk.serverTimestamp()
          });
        });
      } catch (e) {
        return { ok: false, error: mapErr(e, 'That name is already used in this room.') };
      }

      if (dmParts) {
        try {
          await sdk.setDoc(sdk.doc(db, 'users', identity.uid, 'dms', dmParts.otherLower), { room: roomId, with: dmWith });
          await sdk.setDoc(sdk.doc(db, 'users', dmParts.otherUid, 'dms', lower(identity.username)), { room: roomId, with: identity.username });
        } catch (e) { console.error('[dm-index]', e); }
      }

      room = { roomId, appRoom, dmWith, unsubs: [], heartbeat: null, pid };

      const histSnap = await sdk.getDocs(sdk.query(messagesCol(roomId), sdk.orderBy('createdAt', 'desc'), sdk.limit(100)));
      const history = histSnap.docs.map(publicMsg).reverse();
      const presSnap = await sdk.getDocs(presenceCol(roomId));
      const docs = freshDocs(presSnap.docs);
      const users = docs.map((d) => d.data().username).sort((a, b) => lower(a).localeCompare(lower(b)));
      const hues = {};
      for (const d of docs) {
        const data = d.data();
        if (data.hue != null) hues[data.username] = data.hue;
      }

      subscribeRoom();
      return { ok: true, room: appRoom, username: identity.username, guest: identity.guest, dmWith, history, users, hues };
    }

    async function opSendMessage(payload) {
      if (!room || !auth.currentUser) return;
      const data = typeof payload === 'string' ? { text: payload } : payload && typeof payload === 'object' ? payload : {};
      const text = take(String(data.text || '').trim(), MAX_MESSAGE);
      const file = data.file || null;
      if (!text && !file) return;
      const uid = auth.currentUser.uid;
      try {
        const prof = await fetchProfile(uid);
        profile = prof || profile;
        const ref = sdk.doc(messagesCol(room.roomId));
        await sdk.runTransaction(db, async (t) => {
          await t.get(userRef(uid)); // serializes the spacing stamp
          t.update(userRef(uid), { lastMsgAt: sdk.serverTimestamp() });
          t.set(ref, {
            username: displayName,
            uid,
            text,
            file: file ? {
              url: String(file.url || ''),
              fileId: String(file.fileId || ''),
              name: take(String(file.name || ''), 120),
              size: Math.max(0, Math.floor(Number(file.size) || 0)),
              type: String(file.type || '')
            } : null,
            hue: prof && !prof.guest ? (prof.hue == null ? null : prof.hue) : null,
            editedAt: null,
            createdAt: sdk.serverTimestamp()
          });
        });
      } catch (e) {
        console.error('[message]', e);
      }
    }

    async function opEditMessage(payload, cb) {
      const done = (res) => cb && cb(res);
      if (!room) return done({ ok: false, error: 'Not in a room.' });
      const text = take(String((payload && payload.text) || '').trim(), MAX_MESSAGE);
      if (!text) return done({ ok: false, error: 'Message cannot be empty.' });
      const id = String((payload && payload.id) || '');
      try {
        await sdk.updateDoc(sdk.doc(db, 'rooms', room.roomId, 'messages', id), { text, editedAt: sdk.serverTimestamp() });
        done({ ok: true, edit: { id, room: room.appRoom, text, edited: true } });
      } catch (e) {
        const msg = e.code === 'permission-denied' ? 'You can only edit your own messages.'
          : e.code === 'not-found' ? 'Message not found.'
          : 'Request failed.';
        done({ ok: false, error: msg });
      }
    }

    async function opDeleteMessage(payload, cb) {
      const done = (res) => cb && cb(res);
      if (!room) return done({ ok: false, error: 'Not in a room.' });
      const id = String((payload && payload.id) || '');
      try {
        await sdk.deleteDoc(sdk.doc(db, 'rooms', room.roomId, 'messages', id));
        done({ ok: true, delete: { id, room: room.appRoom } });
      } catch (e) {
        const msg = e.code === 'permission-denied' ? 'You can only delete your own messages.'
          : e.code === 'not-found' ? 'Message not found.'
          : 'Request failed.';
        done({ ok: false, error: msg });
      }
    }

    async function opGetProfile(payload) {
      const username = take(String((payload && payload.username) || '').trim(), 20);
      if (!username) return { ok: false, error: 'Profile not found.' };
      const claim = await sdk.getDoc(claimRef(lower(username)));
      if (!claim.exists()) return { ok: true, username, bio: '', hue: null, isAccount: false };
      const prof = await fetchProfile(claim.data().uid);
      return {
        ok: true,
        username: claim.data().username,
        bio: (prof && prof.bio) || '',
        hue: prof && prof.hue != null ? prof.hue : null,
        isAccount: true
      };
    }

    async function opUpdateProfile(payload) {
      const id = await accountIdentity();
      if (!id) return { ok: false, error: 'Profile update requires an account — log in first.' };
      const text = String(payload && payload.bio != null ? payload.bio : '').trim();
      if (text.length > 120) return { ok: false, error: 'Bio must be 120 characters or fewer.' };
      let hueVal = null;
      const hue = payload && payload.hue;
      if (hue !== undefined && hue !== null && hue !== '') {
        hueVal = Number(hue);
        if (!Number.isInteger(hueVal) || hueVal < 0 || hueVal > 359) {
          return { ok: false, error: 'Pick a color between 0 and 359.' };
        }
      }
      await sdk.updateDoc(userRef(id.uid), { bio: text, hue: hueVal });
      profile = { ...profile, bio: text, hue: hueVal };
      if (room) writePresence({ hue: hueVal });
      return { ok: true, bio: text, hue: hueVal };
    }

    async function opGetRooms() {
      try {
        const snap = await sdk.getDocs(sdk.query(sdk.collection(db, 'rooms'), sdk.where('type', '==', 'public'), sdk.orderBy('name')));
        return snap.docs.map((d) => d.data().name);
      } catch {
        return ['General'];
      }
    }

    async function opGetDms() {
      const id = await accountIdentity();
      if (!id) return [];
      try {
        const snap = await sdk.getDocs(sdk.collection(db, 'users', id.uid, 'dms'));
        return snap.docs.map((d) => ({ room: d.data().room, with: d.data().with }));
      } catch (e) {
        console.error('[get-dms]', e);
        return [];
      }
    }

    const CHUNK_BYTES = 512 * 1024;

    function bytesToBase64(bytes) {
      let bin = '';
      const SLICE = 0x8000;
      for (let i = 0; i < bytes.length; i += SLICE) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + SLICE));
      }
      return btoa(bin);
    }

    function base64ToBytes(b64) {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function randomId(len) {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const bytes = new Uint8Array(len);
      (window.crypto || globalThis.crypto).getRandomValues(bytes);
      return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
    }

    async function uploadFile(file) {
      const ext = String(file.name || '').split('.').pop().toLowerCase();
      if (!ALLOWED_EXT.has(ext)) throw new Error('File type not allowed.');
      if (!file.size) throw new Error('Empty file.');
      if (file.size > 4 * 1024 * 1024) throw new Error('File too large (max 4 MB).');
      const user = auth.currentUser || (await ensureAnon());
      const type = EXT_TYPES[ext] || 'application/octet-stream';
      const buf = new Uint8Array(await file.arrayBuffer());
      const chunks = Math.max(1, Math.ceil(buf.length / CHUNK_BYTES));
      const fileId = randomId(20);
      await sdk.setDoc(sdk.doc(db, 'files', fileId), {
        name: take(String(file.name || ''), 120),
        size: file.size,
        type,
        uid: user.uid,
        chunks,
        createdAt: sdk.serverTimestamp()
      });
      const writes = [];
      for (let i = 0; i < chunks; i++) {
        writes.push(sdk.setDoc(
          sdk.doc(db, 'files', fileId, 'chunks', String(i)),
          { index: i, data: bytesToBase64(buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)) }
        ));
      }
      await Promise.all(writes);
      return { url: `firestore://files/${fileId}`, fileId, name: file.name, size: file.size, type };
    }

    async function downloadFile(fileId) {
      const ref = sdk.doc(db, 'files', String(fileId || ''));
      const meta = await sdk.getDoc(ref);
      if (!meta.exists()) throw new Error('File not found.');
      const snap = await sdk.getDocs(sdk.query(sdk.collection(db, 'files', String(fileId), 'chunks'), sdk.orderBy('index')));
      const parts = snap.docs.map((d) => base64ToBytes(d.data().data));
      const total = parts.reduce((n, p) => n + p.length, 0);
      const all = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { all.set(p, off); off += p.length; }
      return new Blob([all], { type: meta.data().type || 'application/octet-stream' });
    }

    function ackCall(cb, promise) {
      Promise.resolve(promise).then(
        (res) => cb && cb(res),
        (e) => { console.error(e); cb && cb({ ok: false, error: 'Request failed.' }); }
      );
    }

    const transport = {
      on: bus.on,
      start() {
        bus.emitLocal('connect');
      },
      uploadFile,
      downloadFile,
      emit(event, payload, ack) {
        if (typeof payload === 'function') {
          ack = payload;
          payload = undefined;
        }
        const cb = typeof ack === 'function' ? ack : null;
        switch (event) {
          case 'register': ackCall(cb, opRegister(payload || {})); break;
          case 'login': ackCall(cb, opLogin(payload || {})); break;
          case 'auth': ackCall(cb, opVerify()); break;
          case 'logout': ackCall(cb, opLogout()); break;
          case 'change-password': ackCall(cb, opChangePassword(payload || {})); break;
          case 'join': ackCall(cb, opJoin(payload || {})); break;
          case 'get-profile': ackCall(cb, opGetProfile(payload || {})); break;
          case 'update-profile': ackCall(cb, opUpdateProfile(payload || {})); break;
          case 'get-rooms': ackCall(cb, opGetRooms()); break;
          case 'get-dms': ackCall(cb, opGetDms()); break;
          case 'edit-message': opEditMessage(payload || {}, cb); break;
          case 'delete-message': opDeleteMessage(payload || {}, cb); break;
          case 'message': opSendMessage(payload); break;
          case 'typing': {
            const val = Boolean(payload);
            if (val !== lastTypingSent && room) {
              lastTypingSent = val;
              writePresence({ typing: val });
            }
            break;
          }
          default: break;
        }
      }
    };

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => bus.emitLocal('connect'));
      window.addEventListener('offline', () => bus.emitLocal('disconnect'));
    }

    return transport;
  };
})();
