/* One-off data migration: legacy SQLite (chat.db) -> Firebase.
 *
 * Usage (against a real project):
 *   GOOGLE_APPLICATION_CREDENTIALS=./service-account.json \
 *   node scripts/migrate-from-sqlite.js [path/to/chat.db] [--upload-dir=uploads]
 *
 * Against the emulators (used by test/migrate.test.js) pass initialized
 * Admin SDK services via runMigration({...}).
 *
 * Legacy password hashes were Node crypto.scryptSync(password, saltHex, 64)
 * with default params (N=16384, r=8, p=1), stored as `${saltHex}:${hashHex}`
 * where the salt fed to scrypt is the hex *string's* UTF-8 bytes. They import
 * as Firebase STANDARD_SCRYPT (raw RFC 7914 scrypt, no HMAC signer), so
 * migrated users keep their existing passwords. Note: the Auth emulator
 * cannot verify imported hashes (its password check is fake), so login
 * parity for migrated accounts must be smoke-tested once on a real project. */
const fs = require('fs');
const path = require('path');
const { Timestamp, FieldValue } = require('firebase-admin/firestore');

const synthEmail = (lowerName) => `${lowerName}@users.chatter.app`;

async function runMigration({ dbPath, uploadDir, firestore, auth }) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const summary = { users: 0, rooms: 0, messages: 0, filesUploaded: 0, filesMissing: 0 };

  const users = db.prepare('SELECT id, username, pass, bio, hue, created_at FROM users ORDER BY id').all();
  const roomsRows = db.prepare('SELECT name, created_at FROM rooms ORDER BY created_at').all();
  const dmRows = db.prepare('SELECT room, user_a, user_b, created_at FROM dms').all();
  const msgs = db.prepare('SELECT id, room, username, text, file, sender_id, edited_at, created_at FROM messages ORDER BY id').all();
  db.close();

  const byLower = new Map(users.map((u) => [u.username.toLowerCase(), u]));
  const uidOf = (id) => `user_${id}`;

  // --- Auth users with password-hash import ---
  const records = users.map((u) => {
    const [salt, hash] = String(u.pass || '').split(':');
    return {
      uid: uidOf(u.id),
      email: synthEmail(u.username.toLowerCase()),
      displayName: u.username,
      emailVerified: true,
      passwordHash: Buffer.from(hash || '', 'hex'),
      passwordSalt: Buffer.from(salt || '', 'utf8')
    };
  });
  if (records.length) {
    const res = await auth.importUsers(records, {
      hash: {
        algorithm: 'STANDARD_SCRYPT',
        memoryCost: 16384,
        blockSize: 8,
        parallelization: 1,
        derivedKeyLength: 64
      }
    });
    if (res.failureCount) {
      const details = res.errors.map((e) => `${records[e.index].email}: ${e.error.message}`).join('; ');
      throw new Error(`Auth import failed for ${res.failureCount} user(s): ${details}`);
    }
    summary.users = res.successCount;
  }

  // --- Rooms (canonical casing from the rooms table / first message) ---
  const roomDocs = new Map(); // roomId -> doc data
  for (const r of roomsRows) {
    if (String(r.name).startsWith('dm:')) continue;
    const roomId = String(r.name).toLowerCase();
    if (!roomDocs.has(roomId)) {
      roomDocs.set(roomId, { name: r.name, type: 'public', createdAt: Timestamp.fromMillis(Number(r.created_at) || Date.now()) });
    }
  }
  for (const m of msgs) {
    const roomId = String(m.room).toLowerCase();
    if (!roomDocs.has(roomId) && !roomId.startsWith('dm:')) {
      roomDocs.set(roomId, { name: m.room, type: 'public', createdAt: Timestamp.fromMillis(Number(m.created_at) || Date.now()) });
    }
  }
  for (const d of dmRows) {
    const roomId = String(d.room).toLowerCase();
    const participants = [String(d.user_a).toLowerCase(), String(d.user_b).toLowerCase()].sort();
    const participantNames = participants.map((l) => (byLower.get(l) ? byLower.get(l).username : l));
    roomDocs.set(roomId, {
      type: 'dm', participants, participantNames,
      createdAt: Timestamp.fromMillis(Number(d.created_at) || Date.now())
    });
  }

  // --- Batched Firestore writes ---
  let batch = firestore.batch();
  let ops = 0;
  const flush = async () => { if (ops) { await batch.commit(); batch = firestore.batch(); ops = 0; } };
  const put = async (ref, data) => {
    batch.set(ref, data);
    ops++;
    if (ops >= 400) await flush();
  };

  for (const u of users) {
    const lowerName = u.username.toLowerCase();
    await put(firestore.doc(`usernames/${lowerName}`), { username: u.username, usernameLower: lowerName, uid: uidOf(u.id) });
    await put(firestore.doc(`users/${uidOf(u.id)}`), {
      username: u.username,
      usernameLower: lowerName,
      guest: false,
      bio: u.bio || '',
      hue: u.hue == null ? null : Number(u.hue),
      lastMsgAt: null
    });
  }
  summary.rooms = roomDocs.size;
  for (const [roomId, data] of roomDocs) {
    await put(firestore.doc(`rooms/${roomId}`), data);
  }
  for (const d of dmRows) {
    const roomId = String(d.room).toLowerCase();
    const a = byLower.get(String(d.user_a).toLowerCase());
    const b = byLower.get(String(d.user_b).toLowerCase());
    if (!a || !b) continue;
    await put(firestore.doc(`users/${uidOf(a.id)}/dms/${b.username.toLowerCase()}`), { room: roomId, with: b.username });
    await put(firestore.doc(`users/${uidOf(b.id)}/dms/${a.username.toLowerCase()}`), { room: roomId, with: a.username });
  }

  // --- Messages (uploading local attachment files chunked into Firestore) ---
  for (const m of msgs) {
    const roomId = String(m.room).toLowerCase();
    let file = null;
    if (m.file) {
      try { file = JSON.parse(m.file); } catch { file = null; }
    }
    if (file && typeof file.url === 'string' && file.url.startsWith('/uploads/')) {
      const base = path.basename(file.url);
      const localPath = path.join(uploadDir || 'uploads', base);
      if (fs.existsSync(localPath)) {
        const ownerUid = m.sender_id != null ? uidOf(m.sender_id) : 'legacy';
        const data = fs.readFileSync(localPath);
        const fileId = base.replace(/\.[^.]+$/, '');
        const CHUNK = 512 * 1024;
        const chunks = Math.max(1, Math.ceil(data.length / CHUNK));
        await put(firestore.doc(`files/${fileId}`), {
          name: String(file.name || base).slice(0, 120),
          size: data.length,
          type: String(file.type || 'application/octet-stream'),
          uid: ownerUid,
          chunks,
          createdAt: Timestamp.fromMillis(Number(m.created_at) || Date.now())
        });
        for (let i = 0; i < chunks; i++) {
          await put(firestore.doc(`files/${fileId}/chunks/${i}`), {
            index: i,
            data: data.subarray(i * CHUNK, (i + 1) * CHUNK).toString('base64')
          });
        }
        file = { ...file, url: `firestore://files/${fileId}`, fileId };
        summary.filesUploaded++;
      } else {
        summary.filesMissing++;
      }
    }
    const sender = m.sender_id != null ? users.find((u) => u.id === m.sender_id) : null;
    await put(firestore.doc(`rooms/${roomId}/messages/${m.id}`), {
      username: m.username,
      uid: m.sender_id != null ? uidOf(m.sender_id) : null,
      text: m.text || '',
      file: file || null,
      hue: sender && sender.hue != null ? Number(sender.hue) : null,
      editedAt: m.edited_at != null ? Timestamp.fromMillis(Number(m.edited_at)) : null,
      createdAt: Timestamp.fromMillis(Number(m.created_at) || Date.now())
    });
    summary.messages++;
  }
  await flush();
  return summary;
}

async function main() {
  const args = process.argv.slice(2);
  const positional = args.find((a) => !a.startsWith('--'));
  const uploadArg = args.find((a) => a.startsWith('--upload-dir='));
  const dbPath = positional || 'chat.db';
  const uploadDir = uploadArg ? uploadArg.slice('--upload-dir='.length) : 'uploads';

  const admin = require('firebase-admin');
  if (!admin.apps.length) admin.initializeApp();
  const summary = await runMigration({
    dbPath,
    uploadDir,
    firestore: admin.firestore(),
    auth: admin.auth()
  });
  console.log(JSON.stringify({ ok: true, dbPath, summary }, null, 2));
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { runMigration };
