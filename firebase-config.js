// Firebase Realtime Database initialization (Modular SDK v10 via CDN)
// ----------------------------------------------------------------------
// Configured for Firebase project: new-mexico-tour-2026

export const firebaseConfig = {
  apiKey: "AIzaSyBSxhO_YOLLVsgQ4qxKycBo9QZkqU2Ej1M",
  authDomain: "new-mexico-tour-2026.firebaseapp.com",
  databaseURL: "https://new-mexico-tour-2026-default-rtdb.firebaseio.com",
  projectId: "new-mexico-tour-2026",
  storageBucket: "new-mexico-tour-2026.firebasestorage.app",
  messagingSenderId: "675323830156",
  appId: "1:675323830156:web:695f80ecc9b1c11a9440a9",
};

export function isFirebaseConfigured() {
  return (
    Boolean(firebaseConfig.apiKey) &&
    !firebaseConfig.apiKey.startsWith("YOUR_") &&
    Boolean(firebaseConfig.databaseURL) &&
    !firebaseConfig.databaseURL.includes("YOUR_PROJECT_ID")
  );
}

let dbInstance = null;
let sdkModules = null;

/**
 * Lazily loads Firebase Modular JS SDK v10 from gstatic CDN only when configured.
 * Returns { db, ref, set, onValue } or null if in Local-Only Mode / offline load failure.
 */
export async function initFirebase() {
  if (!isFirebaseConfigured()) {
    return null;
  }
  if (dbInstance && sdkModules) {
    return { db: dbInstance, ...sdkModules };
  }
  try {
    const [appMod, dbMod, authMod] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js"),
      import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js"),
    ]);
    const app = appMod.initializeApp(firebaseConfig);
    dbInstance = dbMod.getDatabase(app);
    const auth = authMod.getAuth(app);
    sdkModules = {
      auth,
      ref: dbMod.ref,
      set: dbMod.set,
      onValue: dbMod.onValue,
      GoogleAuthProvider: authMod.GoogleAuthProvider,
      signInWithPopup: authMod.signInWithPopup,
      signInWithRedirect: authMod.signInWithRedirect,
      getRedirectResult: authMod.getRedirectResult,
      signOut: authMod.signOut,
      onAuthStateChanged: authMod.onAuthStateChanged,
    };
    return { db: dbInstance, ...sdkModules };
  } catch (err) {
    console.warn("Firebase SDK could not be initialized; using Local-Only Mode.", err);
    return null;
  }
}
