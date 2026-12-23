# New Mexico Winter EV Road Trip Co-Pilot

A dark-mode static web app for planning and tracking a 5-day winter EV road trip loop through Texas and New Mexico, with **Public Sample Mode** and **Owner Google SSO** for private Firebase Realtime Database sync and live vehicle telemetry.

## Features
- **Zero build step:** Pure HTML5, CSS3, and Vanilla ES Modules — deploy directly to Firebase Hosting or any static host.
- **Tesla 17" Cockpit UI + Interactive Map:** Split-pane dark-mode layout with dark OpenStreetMap + Esri Satellite toggle, color-coded route legs, Supercharger markers, toggleable I-10 weather fallback, elevation HUD, border-proximity warnings, Next Stop banner, and an EV Hotels tab.
- **5-Tab Trip Flow:** Pre-Flight checklist (19 items), Outbound, Ski & Dunes, Caverns & Return, and EV-friendly Hotels (9 picks).
- **Co-Pilot Tools:** Live weather & Cloudcroft pass strip (Open-Meteo), Smart SoC/ETA calculator, Synced Reservation Vault (owner-only), offline dead-zone emergency numbers, 4×4 road-trip bingo, and Trip Wrapped PNG recap.
- **Public Sample Mode + Owner SSO:** Unauthenticated visitors browse the interactive sample guide with simulated vehicle telemetry and locked Vault. Signing in with Google as the owner unlocks `/ownerProfile`, private trip sync, Reservation Vault, and live TeslaMate telemetry.

## 1. Set Up Firebase
1. Create a project in the [Firebase Console](https://console.firebase.google.com/).
2. Enable **Build → Realtime Database** and deploy `database.rules.json` (starts fail-closed with `.read: false, .write: false`).
3. Enable **Build → Authentication** (`Google` for owner SSO, and optionally `Email/Password` for a least-privilege telemetry bridge account).
4. Add a Web app (`</> Web`) and copy your public `firebaseConfig` into `firebase-config.js`.
5. Update `database.rules.json` with your opaque Firebase Auth UIDs (`auth.uid === '<OWNER_UID>'`) — never commit plaintext emails, passwords, or service tokens.

## 2. Optional Live Telemetry Bridge
See [`teslamate-bridge/README.md`](teslamate-bridge/README.md) to connect a self-hosted TeslaMate instance using fail-closed Firebase Auth and Home GPS masking.

## 3. Deploy to Firebase Hosting
```bash
firebase deploy --only hosting,database
```
By default, the public view uses local `sample-preview` storage and never reads or writes Firebase Realtime Database.
