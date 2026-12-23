# TeslaMate → EV Road Trip Co-Pilot Bridge

Connect a self-hosted **TeslaMate** (`teslamate-org/teslamate`) instance to the **New Mexico Winter EV Road Trip Co-Pilot** web app so checkpoints auto-complete and live **SoC %, charging kW, outside temp, TPMS, nav ETA, and GPS** stream securely to your signed-in owner cockpit.

## Security Design
- **One-way, read-only telemetry:** Zero Tesla tokens, VINs, or vehicle command APIs ever leave your host.
- **Fail-closed Firebase Auth:** The bridge refuses to read or write unless `FIREBASE_API_KEY`, `FIREBASE_BRIDGE_EMAIL`, and `FIREBASE_BRIDGE_PASSWORD` are set.
- **Home GPS masking:** When parked within `HOME_MASK_MI` of `HOME_LAT`/`HOME_LNG`, exact coordinates are stripped and replaced with `atHome: true`.
- **Localhost-only dashboards:** TeslaMate (`127.0.0.1:4040`) and Grafana (`127.0.0.1:3005`) are bound to loopback so they aren't exposed on your LAN.

## Setup
1. Create a `.env` file in this folder (gitignored — keep `chmod 600 .env`):
   ```bash
   ENCRYPTION_KEY=<random-32-char-secret>
   DATABASE_PASS=<strong-db-password>
   CAR_ID=1
   TRIP_ID=my-ev-trip
   FIREBASE_DB_URL=https://<your-project>-default-rtdb.firebaseio.com
   FIREBASE_API_KEY=<your-firebase-web-api-key>
   FIREBASE_BRIDGE_EMAIL=<bridge-service-account-email>
   FIREBASE_BRIDGE_PASSWORD=<strong-random-password>
   HOME_LAT=<home-latitude>
   HOME_LNG=<home-longitude>
   HOME_MASK_MI=0.5
   ```
2. Start the stack:
   ```bash
   chmod 600 .env
   docker compose up -d --build
   ```
3. Open `http://127.0.0.1:4040`, sign into TeslaMate locally, and sign into the web app as the owner via **Google SSO**.
