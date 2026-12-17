// Capacitor configuration — wraps the static web app (public/) in a native
// Android shell. The app talks to Firebase directly, so no server is involved.
module.exports = {
  appId: 'com.nex186.chatter',
  appName: 'Chatter',
  webDir: 'public',
  backgroundColor: '#0d1017',
  android: {
    allowMixedContent: false
  }
};
