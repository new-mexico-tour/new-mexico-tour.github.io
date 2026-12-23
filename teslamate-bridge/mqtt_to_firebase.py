"""
Rich TeslaMate MQTT -> Firebase Realtime Database push bridge.
Runs inside your homelab alongside TeslaMate & Mosquitto (no public ports needed!).
Converts all metrics to US units (mi, °F, PSI, ft, kW) and tracks real trip stats:
  - 4-corner TPMS PSI + soft warning
  - Live Tesla Nav destination, ETA, distance, predicted Arrival SoC %
  - Live Supercharger session (kW, +kWh added, limit %, mins remaining)
  - Ski-lot & hotel security (locked, windows, doors, frunk, trunk, Sentry, cabin temp/precond)
  - Elevation (ft), motor/regen power (kW), odometer, actual trip miles, peak kW, min SoC, total kWh
"""

import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import paho.mqtt.client as mqtt

MQTT_HOST = os.getenv("MQTT_HOST", "mosquitto")
MQTT_PORT = int(os.getenv("MQTT_PORT", "1883"))
MQTT_USER = os.getenv("MQTT_USER", "")
MQTT_PASS = os.getenv("MQTT_PASS", "")
MQTT_PREFIX = os.getenv("MQTT_PREFIX", "teslamate").rstrip("/")
CAR_ID = os.getenv("CAR_ID", "1")
FIREBASE_DB_URL = os.getenv(
    "FIREBASE_DB_URL",
    "https://new-mexico-tour-2026-default-rtdb.firebaseio.com",
).rstrip("/")
FIREBASE_API_KEY = os.getenv("FIREBASE_API_KEY", "").strip()
FIREBASE_BRIDGE_EMAIL = os.getenv("FIREBASE_BRIDGE_EMAIL", "").strip()
FIREBASE_BRIDGE_PASSWORD = os.getenv("FIREBASE_BRIDGE_PASSWORD", "")
HOME_LAT = os.getenv("HOME_LAT", "").strip()
HOME_LNG = os.getenv("HOME_LNG", "").strip()
HOME_MASK_MI = float(os.getenv("HOME_MASK_MI", "0.5") or "0.5")
TRIP_ID = os.getenv("TRIP_ID", "my-ev-trip")
PUSH_INTERVAL = float(os.getenv("PUSH_INTERVAL", "10"))
DRIVE_PUSH_INTERVAL = float(os.getenv("DRIVE_PUSH_INTERVAL", "2.5"))

BAR_TO_PSI = 14.5038
KM_TO_MI = 0.621371
M_TO_FT = 3.28084

state = {
    "source": "TeslaMate",
    "totalChargedKwh": 0.0,
    "peakChargeKw": 0.0,
    "maxElevFt": 0,
}
tpms_warns = {}
last_session_kwh = None
dirty = False
last_push = 0.0

_auth_id_token = None
_auth_refresh_token = None
_auth_expires_at = 0.0
_auth_warned_missing = False

TOPIC_BASE = f"{MQTT_PREFIX}/cars/{CAR_ID}"
TARGET_URL = f"{FIREBASE_DB_URL}/telemetry/{TRIP_ID}.json"


def _auth_configured():
    return bool(FIREBASE_API_KEY and FIREBASE_BRIDGE_EMAIL and FIREBASE_BRIDGE_PASSWORD)


def _sign_in_password():
    global _auth_id_token, _auth_refresh_token, _auth_expires_at
    url = f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={urllib.parse.quote(FIREBASE_API_KEY)}"
    body = json.dumps({
        "email": FIREBASE_BRIDGE_EMAIL,
        "password": FIREBASE_BRIDGE_PASSWORD,
        "returnSecureToken": True,
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        _auth_id_token = data["idToken"]
        _auth_refresh_token = data.get("refreshToken")
        expires_in = int(data.get("expiresIn", 3600))
        _auth_expires_at = time.time() + max(300, expires_in - 300)
        return _auth_id_token


def _refresh_id_token():
    global _auth_id_token, _auth_refresh_token, _auth_expires_at
    if not _auth_refresh_token:
        return _sign_in_password()
    url = f"https://securetoken.googleapis.com/v1/token?key={urllib.parse.quote(FIREBASE_API_KEY)}"
    body = urllib.parse.urlencode({
        "grant_type": "refresh_token",
        "refresh_token": _auth_refresh_token,
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        _auth_id_token = data["id_token"]
        _auth_refresh_token = data.get("refresh_token", _auth_refresh_token)
        expires_in = int(data.get("expires_in", 3600))
        _auth_expires_at = time.time() + max(300, expires_in - 300)
        return _auth_id_token


def ensure_auth_token(force_login=False):
    global _auth_warned_missing
    if not _auth_configured():
        if not _auth_warned_missing:
            print(
                "[bridge] Firebase Auth credentials not configured yet; skipping push (fail-closed).",
                flush=True,
            )
            _auth_warned_missing = True
        return None
    try:
        if force_login or not _auth_id_token:
            return _sign_in_password()
        if time.time() >= _auth_expires_at:
            return _refresh_id_token()
        return _auth_id_token
    except Exception as exc:
        print(f"[bridge] Firebase Auth failed (will retry): {type(exc).__name__}", flush=True)
        return None


def _authed_url(token):
    return f"{TARGET_URL}?auth={urllib.parse.quote(token)}"


def miles_between(lat1, lng1, lat2, lng2):
    radius_mi = 3958.8
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2) ** 2
    )
    return 2 * radius_mi * math.asin(min(1.0, math.sqrt(a)))


def _apply_home_mask(payload):
    if not HOME_LAT or not HOME_LNG:
        return
    lat = payload.get("lat")
    lng = payload.get("lng")
    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return
    try:
        h_lat = float(HOME_LAT)
        h_lng = float(HOME_LNG)
    except ValueError:
        return
    if HOME_MASK_MI <= 0:
        payload["atHome"] = miles_between(lat, lng, h_lat, h_lng) <= 0.5
        return
    if miles_between(lat, lng, h_lat, h_lng) <= HOME_MASK_MI:
        payload["atHome"] = True
        payload.pop("lat", None)
        payload.pop("lng", None)
    else:
        payload["atHome"] = False


def load_existing_stats():
    global last_session_kwh
    token = ensure_auth_token()
    if not token:
        return
    try:
        with urllib.request.urlopen(_authed_url(token), timeout=8) as resp:
            if resp.status != 200:
                return
            existing = json.loads(resp.read().decode("utf-8"))
            if not isinstance(existing, dict):
                return
            for k in (
                "tripStartOdoMi",
                "maxElevFt",
                "peakChargeKw",
                "totalChargedKwh",
                "minSocObserved",
                "lastSessionKwh",
            ):
                if existing.get(k) is not None:
                    state[k] = existing[k]
            last_session_kwh = existing.get("lastSessionKwh")
            print(f"[bridge] Restored trip stats: { {k: state.get(k) for k in ('tripStartOdoMi','maxElevFt','peakChargeKw','totalChargedKwh','minSocObserved')} }", flush=True)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            ensure_auth_token(force_login=True)
        print(f"[bridge] No prior stats restored: HTTP {exc.code}", flush=True)
    except Exception as exc:
        print(f"[bridge] No prior stats restored: {type(exc).__name__}", flush=True)


def push_snapshot(force=False):
    global dirty, last_push
    now = time.time()
    is_driving = state.get("state") == "driving" or float(state.get("speedMph") or 0) > 0.5
    interval = DRIVE_PUSH_INTERVAL if is_driving else PUSH_INTERVAL
    if not force and (not dirty or (now - last_push) < interval):
        return
    token = ensure_auth_token()
    if not token:
        return
    if state.get("odometerMi") is not None and state.get("tripStartOdoMi") is not None:
        state["actualTripMi"] = round(max(0.0, state["odometerMi"] - state["tripStartOdoMi"]), 1)
    state["tpmsWarn"] = any(tpms_warns.values())
    if last_session_kwh is not None:
        state["lastSessionKwh"] = round(last_session_kwh, 2)
    payload = dict(state)
    _apply_home_mask(payload)
    payload["updatedAt"] = int(now * 1000)
    data = json.dumps(payload).encode("utf-8")

    for attempt in (1, 2):
        req = urllib.request.Request(
            _authed_url(token),
            data=data,
            headers={"Content-Type": "application/json"},
            method="PUT",
        )
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                if resp.status == 200:
                    dirty = False
                    last_push = now
                    return
        except urllib.error.HTTPError as exc:
            if exc.code == 401 and attempt == 1:
                token = ensure_auth_token(force_login=True)
                if not token:
                    return
                continue
            print(f"[bridge] Firebase push failed: HTTP {exc.code}", flush=True)
            return
        except Exception as exc:
            print(f"[bridge] Firebase push failed: {type(exc).__name__}", flush=True)
            return


def as_bool(val):
    return val.lower() == "true"


def on_connect(client, userdata, flags, reason_code, properties=None):
    topic = f"{TOPIC_BASE}/#"
    print(f"[bridge] Connected to MQTT {MQTT_HOST}:{MQTT_PORT}, subscribing {topic}", flush=True)
    client.subscribe(topic)


def on_message(client, userdata, msg):
    global dirty, last_session_kwh
    key = msg.topic.split("/")[-1]
    val = msg.payload.decode("utf-8", errors="ignore").strip()
    if not val:
        return
    is_nil = val.lower() in ("nil", "null", "none")

    try:
        # Location
        if key == "location" and not is_nil:
            loc = json.loads(val)
            if isinstance(loc.get("latitude"), (int, float)):
                state["lat"] = float(loc["latitude"])
            if isinstance(loc.get("longitude"), (int, float)):
                state["lng"] = float(loc["longitude"])
        elif key == "latitude" and not is_nil:
            state["lat"] = float(val)
        elif key == "longitude" and not is_nil:
            state["lng"] = float(val)
        elif key == "heading" and not is_nil:
            state["heading"] = int(float(val))
        elif key == "display_name" and not is_nil:
            state["carName"] = val

        # Battery & Range
        elif key == "battery_level" and not is_nil:
            soc = int(float(val))
            state["soc"] = soc
            if soc > 0:
                cur_min = state.get("minSocObserved")
                if cur_min is None or soc < cur_min:
                    state["minSocObserved"] = soc
        elif key == "est_battery_range_km" and not is_nil:
            state["rangeMi"] = round(float(val) * KM_TO_MI, 1)
        elif key == "rated_battery_range_km" and not is_nil:
            state["ratedRangeMi"] = round(float(val) * KM_TO_MI, 1)

        # Charging Session
        elif key == "charger_power" and not is_nil:
            kw = float(val)
            state["chargerPower"] = kw
            if kw > float(state.get("peakChargeKw") or 0):
                state["peakChargeKw"] = round(kw, 1)
        elif key == "charge_energy_added" and not is_nil:
            kwh = float(val)
            state["chargeAddedKwh"] = round(kwh, 2)
            if last_session_kwh is not None:
                if kwh > last_session_kwh:
                    state["totalChargedKwh"] = round(
                        float(state.get("totalChargedKwh") or 0) + (kwh - last_session_kwh), 2
                    )
            last_session_kwh = kwh
        elif key == "charge_limit_soc" and not is_nil:
            state["chargeLimitSoc"] = int(float(val))
        elif key == "plugged_in" and not is_nil:
            state["pluggedIn"] = as_bool(val)
        elif key == "charging_state":
            state["chargingState"] = None if is_nil else val
        elif key == "time_to_full_charge" and not is_nil:
            state["timeToFullMin"] = round(float(val) * 60)

        # Temperatures & Climate
        elif key == "outside_temp" and not is_nil:
            state["outsideTempF"] = round(float(val) * 1.8 + 32, 1)
        elif key == "inside_temp" and not is_nil:
            state["insideTempF"] = round(float(val) * 1.8 + 32, 1)
        elif key == "is_climate_on" and not is_nil:
            state["climateOn"] = as_bool(val)
        elif key == "is_preconditioning" and not is_nil:
            state["preconditioning"] = as_bool(val)

        # Vehicle State, Power, Elevation, Odometer
        elif key == "state" and not is_nil:
            state["state"] = val
        elif key == "shift_state":
            state["shiftState"] = None if is_nil else val
        elif key == "speed" and not is_nil:
            state["speedMph"] = round(float(val) * KM_TO_MI, 1)
        elif key == "power" and not is_nil:
            state["powerKw"] = round(float(val), 1)
        elif key == "elevation" and not is_nil:
            elev_ft = round(float(val) * M_TO_FT)
            state["elevationFt"] = elev_ft
            if elev_ft > int(state.get("maxElevFt") or 0):
                state["maxElevFt"] = elev_ft
        elif key == "odometer" and not is_nil:
            odo_mi = round(float(val) * KM_TO_MI, 1)
            state["odometerMi"] = odo_mi
            if state.get("tripStartOdoMi") is None and odo_mi > 0:
                state["tripStartOdoMi"] = odo_mi

        # Security
        elif key == "locked" and not is_nil:
            state["locked"] = as_bool(val)
        elif key == "sentry_mode" and not is_nil:
            state["sentryOn"] = as_bool(val)
        elif key == "windows_open" and not is_nil:
            state["windowsOpen"] = as_bool(val)
        elif key == "doors_open" and not is_nil:
            state["doorsOpen"] = as_bool(val)
        elif key == "frunk_open" and not is_nil:
            state["frunkOpen"] = as_bool(val)
        elif key == "trunk_open" and not is_nil:
            state["trunkOpen"] = as_bool(val)

        # 4-Corner TPMS (bar -> PSI)
        elif key == "tpms_pressure_fl" and not is_nil:
            state["tpmsFlPsi"] = round(float(val) * BAR_TO_PSI, 1)
        elif key == "tpms_pressure_fr" and not is_nil:
            state["tpmsFrPsi"] = round(float(val) * BAR_TO_PSI, 1)
        elif key == "tpms_pressure_rl" and not is_nil:
            state["tpmsRlPsi"] = round(float(val) * BAR_TO_PSI, 1)
        elif key == "tpms_pressure_rr" and not is_nil:
            state["tpmsRrPsi"] = round(float(val) * BAR_TO_PSI, 1)
        elif key.startswith("tpms_soft_warning_") and not is_nil:
            tpms_warns[key] = as_bool(val)

        # Live Tesla Navigation
        elif key == "active_route_destination":
            state["navDest"] = None if is_nil else val
        elif key == "active_route_energy_at_arrival":
            state["navArrivalSoc"] = None if is_nil else int(float(val))
        elif key == "active_route_miles_to_arrival":
            state["navMilesLeft"] = None if is_nil else round(float(val), 1)
        elif key == "active_route_minutes_to_arrival":
            state["navMinutesLeft"] = None if is_nil else round(float(val))
        elif key == "active_route_traffic_minutes_delay":
            state["navTrafficDelayMin"] = None if is_nil else round(float(val))
        else:
            return

        dirty = True
    except Exception:
        return


def main():
    load_existing_stats()
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    if MQTT_USER:
        client.username_pw_set(MQTT_USER, MQTT_PASS)
    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(MQTT_HOST, MQTT_PORT, keepalive=60)
    client.loop_start()
    print(f"[bridge] Pushing rich telemetry -> {TARGET_URL}", flush=True)
    while True:
        push_snapshot()
        time.sleep(1)


if __name__ == "__main__":
    main()
