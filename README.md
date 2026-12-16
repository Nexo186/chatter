# Chatter

**Realtime chat that just works — open the link, pick a name, start talking.**

**Live app → [chat-app-lovat-tau-34.vercel.app](https://chat-app-lovat-tau-34.vercel.app)**

Chatter is a modern chat product for communities, teams and friends: rooms, direct messages, file sharing, presence and typing indicators — wrapped in a clean, responsive interface that runs in any modern browser, on desktop and phone. No ads. No tracking. Nothing to install.

## Why Chatter

- **Instant onboarding** — join as a guest in one click, or create an account in seconds. Sessions are remembered, so you come back to where you left off.
- **Truly realtime** — messages, presence and typing indicators appear instantly via Firebase listeners. Guests included — no account needed to start chatting.
- **Rich messages** — images render inline, files appear as download chips, and everything can be edited or deleted with an `(edited)` tag.
- **Private by design** — passwords are handled by Firebase Auth; direct messages are enforced by Firestore security rules, so nobody can read a DM they're not part of; zero third-party trackers.
- **Yours to customize** — dark/light theme, text size, notification sound, enter-to-send, join/leave filters — all in the settings tab.
- **Protected from abuse** — message-rate spacing enforced in security rules, upload size/type allowlists on both client and server rules, and Firebase's built-in sign-in throttling.

## Features

### Messaging
- Public rooms — create one simply by joining its name
- Direct messages between accounts, private by security rules
- Realtime delivery with live presence list and typing indicators
- Emoji — built-in picker, rendered with open-source Twemoji (CC-BY 4.0)
- Edit and delete your own messages; full history persists in Firestore

### Sharing
- Attach files up to 4 MB — images inline, other types as named chips
- Extension + content-type allowlists, owner-scoped Blob paths

### Accounts
- Register or log in — or stay anonymous as a guest (username + room, nothing else)
- Profile cards — click any member to view their bio and avatar color; edit your own bio and color
- Automatic session restore, password change from the settings tab

### Experience
- Responsive layout: mobile drawer, safe-area insets, 44px touch targets
- Settings: theme, text size, enter-to-send, system messages, sound on new messages
- Keyboard-friendly with labelled controls throughout

## Getting started

### Use Chatter
Open **[chat-app-lovat-tau-34.vercel.app](https://chat-app-lovat-tau-34.vercel.app)** — that's it. Nothing to install.

### Run it yourself

Chatter's backend is Firebase (Auth + Firestore; uploads via Vercel Blob); the frontend is static files.

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com), enable **Authentication** (Email/Password *and* Anonymous) and **Firestore**. (Firebase Storage needs a paid Blaze plan, so file uploads use Vercel Blob instead — see step 5.)
2. In the project settings, register a **Web app** and paste its config into [`public/firebase-config.js`](public/firebase-config.js).
3. Put your project id in `.firebaserc`, then deploy the security rules:
   ```bash
   npm install
   npx firebase login
   npx firebase deploy --only firestore
   ```
4. Serve the frontend and open it:
   ```bash
   npm run serve        # → http://localhost:3000
   ```
   Hosting is plain static files — deploy `public/` anywhere (the repo includes a Vercel config; `deploy.bat` runs `vercel --prod`).
5. For file uploads, create a **Blob store** for the project in the Vercel dashboard (project → Storage → Create Blob). Vercel provisions `BLOB_READ_WRITE_TOKEN` automatically; also set the env var `FIREBASE_PROJECT_ID` on the project so the upload function can verify Firebase ID tokens.

**Local development with emulators** (no Firebase project needed): `npm run dev` starts the Auth/Firestore emulators, and `npm run serve` in another terminal serves the app — on localhost, the placeholder config automatically targets the emulators. Requires Node 18+ and Java 11+.

## Quality

106 automated checks — run them with `test.bat` (or `npm test` + `npm run test:smoke`):

| Suite | Coverage |
|---|---|
| `test/firebase-transport.js` | End-to-end parity against the emulators: accounts, guests, rooms, DMs, presence, typing, files, profiles, emoji (55) |
| `test/rules.js` | Security rules: DM privacy, edit/delete ownership, validation, flood spacing, upload shape (21) |
| `test/migrate.test.js` | Legacy SQLite → Firebase import proof: users, hashes, rooms, DMs, messages, files (16) |
| `test/smoke.js` | Static assets serve correctly, no legacy endpoints remain (14) |

## How it works

Almost everything talks directly to Firebase — the only server code left is the tiny upload function (the original Express/Socket.io/SQLite backend is preserved in Git history under the `pre-firebase-v1` tag):

- **Auth** — accounts sign in with a synthetic email derived from their username; guests use Firebase anonymous auth, so a guest's identity is bound to their browser instead of being claimable by anyone who knows the display name.
- **Firestore** — rooms, messages, DM index, presence and profiles are documents; the UI subscribes to live snapshots. Presence uses 15s heartbeats with a 45s freshness window, as before.
- **Blob (Vercel)** — uploads go through a tiny `api/upload` function that verifies the Firebase ID token, enforces the allowlist + 4 MB cap, and stores at `uploads/{uid}/{random}.{ext}`. (Firebase Storage would require a Blaze billing plan; Blob keeps uploads free at personal scale.)
- **Security rules** (`firestore.rules`, plus the upload function's allowlist) enforce what the old server did: DM access for participants only, edit/delete for authors only, message/file validation, a ~15 messages/5s spacing limit, and upload size/type allowlists.

The frontend is dependency-free vanilla JS plus the Firebase JS SDK loaded from CDN. Emoji artwork comes from [Twemoji](https://github.com/jdecked/twemoji), the open-source emoji set ([CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

## Configuration

| File / variable | Purpose |
|---|---|
| `public/firebase-config.js` | Firebase web config (not a secret — security rules protect the data) |
| `.firebaserc` | Project id used by the Firebase CLI for rules deploys |
| `PORT` | Port for the local static dev server (`npm run serve`, default 3000) |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob token for the upload function (auto-provisioned when a Blob store is connected) |
| `FIREBASE_PROJECT_ID` | Server env for `api/upload` — used to verify Firebase ID tokens |

### Migrating existing data

If you ran the pre-Firebase version, import its database (users with password hashes — passwords keep working — profiles, rooms, DMs, messages, and local upload files):

```bash
GOOGLE_APPLICATION_CREDENTIALS=./service-account.json \
BLOB_READ_WRITE_TOKEN=vercel_blob_rw_... \
node scripts/migrate-from-sqlite.js chat.db --upload-dir=uploads
```

After migrating, smoke-test one legacy account login on the real project (the Auth emulator cannot verify imported hashes — its password check is fake — so this step can't be automated locally).

### Differences from the pre-Firebase backend

- Flood limiting is per-user rules spacing (≈15 messages/5s) instead of the old per-IP/per-socket limiter; sign-in throttling is Firebase's built-in protection.
- Changing a password does not sign out sessions on other devices (that needs a callable Cloud Function with the Admin SDK — a possible future addition).
- Guest identity persists per browser (anonymous uid) rather than per display name: a guest's messages can't be edited by a stranger, but also can't be resumed from a different browser.

## Project layout

```
public/            Frontend (vanilla JS; transport.js is the Firebase layer; firebase-config.js holds project config)
api/upload.js      Upload endpoint (verifies Firebase ID token, stores to Vercel Blob)
firestore.rules    Firestore security rules (authz, validation, spacing)
firebase.json      Emulator configuration
scripts/
  migrate-from-sqlite.js   One-off legacy → Firebase data migration
  dev-server.js            Tiny static server for local development
test/              Emulator suites: transport parity + rules + migration + smoke
deploy.bat         Deploy rules reminder + vercel --prod (static frontend)
test.bat           Run all test suites
```

---

**[Source on GitHub](https://github.com/muhammodnader-design/chatter)** — issues and pull requests welcome.
