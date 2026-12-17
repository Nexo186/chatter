# Chatter

**Realtime chat that just works — open the link, pick a name, start talking.**

**Live app → [chatter-8cbc2.web.app](https://chatter-8cbc2.web.app)**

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
- Extension + content-type allowlists, owner-scoped chunked storage in Firestore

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
Open **[chatter-8cbc2.web.app](https://chatter-8cbc2.web.app)** — that's it. Nothing to install.

### Run it yourself

Chatter's backend is Firebase (Auth + Firestore + Hosting; files stored chunked in Firestore); the frontend is static files.

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com), enable **Authentication** (Email/Password *and* Anonymous) and **Firestore**. (Firebase Storage needs a paid Blaze plan, so file uploads are stored chunked in Firestore instead — same limits, free Spark plan.)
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
   Hosting is Firebase Hosting serving `public/` — deploy everything (hosting + rules) with `deploy.bat` (`firebase deploy`).

**Local development with emulators** (no Firebase project needed): `npm run dev` starts the Auth/Firestore/Hosting emulators, and `npm run serve` in another terminal serves the app — on localhost, the placeholder config automatically targets the emulators. Requires Node 18+ and Java 11+.

## Quality

110 automated checks — run them with `test.bat` (or `npm test` + `npm run test:smoke`):

| Suite | Coverage |
|---|---|
| `test/firebase-transport.js` | End-to-end parity against the emulators: accounts, guests, rooms, DMs, presence, typing, files, profiles, emoji (56) |
| `test/rules.js` | Security rules: DM privacy, edit/delete ownership, validation, flood spacing, upload shape (24) |
| `test/migrate.test.js` | Legacy SQLite → Firebase import proof: users, hashes, rooms, DMs, messages, files (16) |
| `test/smoke.js` | Static assets serve correctly, no legacy endpoints remain (14) |

## How it works

The client talks directly to Firebase — there is no app server anymore (the original Express/Socket.io/SQLite backend is preserved in Git history under the `pre-firebase-v1` tag):

- **Auth** — accounts sign in with a synthetic email derived from their username; guests use Firebase anonymous auth, so a guest's identity is bound to their browser instead of being claimable by anyone who knows the display name.
- **Firestore** — rooms, messages, DM index, presence and profiles are documents; the UI subscribes to live snapshots. Presence uses 15s heartbeats with a 45s freshness window, as before.
- **Files** — uploads are stored chunked in Firestore (`files/{id}` + 512 KB base64 chunks, reassembled in the browser). Firebase Storage would require a Blaze billing plan; chunked Firestore keeps uploads free at personal scale with identical limits.
- **Security rules** (`firestore.rules`) enforce what the old server did: DM access for participants only, edit/delete for authors only, message/file validation, a ~15 messages/5s spacing limit, and upload size/type allowlists.

The frontend is dependency-free vanilla JS plus the Firebase JS SDK loaded from CDN. Emoji artwork comes from [Twemoji](https://github.com/jdecked/twemoji), the open-source emoji set ([CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/)).

## Configuration

| File / variable | Purpose |
|---|---|
| `public/firebase-config.js` | Firebase web config (not a secret — security rules protect the data) |
| `.firebaserc` | Project id used by the Firebase CLI for rules deploys |
| `PORT` | Port for the local static dev server (`npm run serve`, default 3000) |

### Migrating existing data

If you ran the pre-Firebase version, import its database (users with password hashes — passwords keep working — profiles, rooms, DMs, messages, and local upload files):

```bash
GOOGLE_APPLICATION_CREDENTIALS=./service-account.json \
node scripts/migrate-from-sqlite.js chat.db --upload-dir=uploads
```

After migrating, smoke-test one legacy account login on the real project (the Auth emulator cannot verify imported hashes — its password check is fake — so this step can't be automated locally).

### Differences from the pre-Firebase backend

- Flood limiting is per-user rules spacing (≈15 messages/5s) instead of the old per-IP/per-socket limiter; sign-in throttling is Firebase's built-in protection.
- Changing a password does not sign out sessions on other devices (that needs a callable Cloud Function with the Admin SDK — a possible future addition).
- Guest identity persists per browser (anonymous uid) rather than per display name: a guest's messages can't be edited by a stranger, but also can't be resumed from a different browser.

## Android app

Chatter ships as a Capacitor-wrapped Android app — same web code and Firebase backend in a native shell (package `com.nex186.chatter`, compile/target SDK 37).

Build a signed release:

```bash
npm install
npx cap sync android
cd android
gradlew.bat bundleRelease     # Windows; ./gradlew bundleRelease on macOS/Linux
```

Prerequisites: Node 18+, JDK 21, Android SDK Platform 37 + Build-Tools 37 (`ANDROID_HOME` pointing at your SDK). Outputs: `android/app/build/outputs/apk/release/app-release.apk` for sideload/GitHub Release distribution (the `.aab` bundle is also produced by `bundleRelease` if you ever want store distribution).

Release signing uses `android/release.jks` + `android/keystore.properties` (both gitignored; credentials are in the local `release-signing.txt`). Back up the keystore file and password somewhere safe — losing them means future APKs won't install as updates over the published one.

Distribution is a direct APK download (no Play Store — note Firebase Hosting on the free Spark plan refuses to serve `.apk` executables): publish `app-release.apk` as a GitHub Release asset named `chatter.apk` (e.g. `gh release create v1.0.0 --title "Chatter v1.0.0" android/app/build/outputs/apk/release/app-release.apk#chatter.apk`), and the website's **Download for Android** button links to `releases/latest/download/chatter.apk`. Bump `versionCode`/`versionName` in `android/app/build.gradle` for each release.

## Project layout

```
public/            Frontend (vanilla JS; transport.js is the Firebase layer; firebase-config.js holds project config)
android/           Capacitor Android project (release signing via gitignored keystore.properties)
capacitor.config.js  Android shell config (appId, webDir)
store-assets/      App graphics (icon-512, feature graphic)
firestore.rules    Firestore security rules (authz, validation, spacing)
firebase.json      Emulator configuration
scripts/
  migrate-from-sqlite.js   One-off legacy → Firebase data migration
  dev-server.js            Tiny static server for local development
test/              Emulator suites: transport parity + rules + migration + smoke
deploy.bat         Deploy hosting + rules (firebase deploy)
test.bat           Run all test suites
```

---

**[Source on GitHub](https://github.com/muhammodnader-design/chatter)** — issues and pull requests welcome.
