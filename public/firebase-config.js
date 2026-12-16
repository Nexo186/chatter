/* Firebase project config for Chatter.
   1. Create/select a project at console.firebase.google.com
   2. Enable Authentication (Email/Password + Anonymous), Firestore, Storage
   3. Project settings -> "Your apps" -> Web app -> register -> paste the
      firebaseConfig values below, then deploy firestore.rules / storage.rules
      (`firebase deploy --only firestore:storage`).
   On localhost with the placeholder values the app talks to the Firebase
   emulator suite instead (see `npm run dev`). */
window.FIREBASE_CONFIG = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.appspot.com',
  messagingSenderId: 'YOUR_SENDER_ID',
  appId: 'YOUR_APP_ID'
};
