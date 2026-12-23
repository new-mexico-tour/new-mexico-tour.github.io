// Live GPS Auto-Track + Rich TeslaMate Telemetry Engine
// Receives telemetry pushed by homelab mqtt_to_firebase.py via Firebase RTDB (telemetry/<tripId>).
// Includes 4-corner TPMS, live Tesla Nav, Supercharger session HUD, security/cabin alerts,
// elevation/power/odometer, geofence auto-checkoff, and auto Arrival/Departure SoC logging.

import { ROUTE_LEGS } from "./trip-data.js";

const CONFIG_KEY = "modelx_tm_telemetry_cfg_v1";

const DEFAULT_CONFIG = {
  mode: "firebase",
  autoCheckoff: true,
  geofenceMi: 2.0,
};

let cfg = loadTelemetryConfig();
let live = null;
let ownerMode = false;
let hudExpanded = false;
let gpsWatchId = null;
let lastPos = null;
let lastTeslaMateAt = 0;
let lastStatusText = "Waiting for owner sign-in…";
let lastArrivedWpId = null;
let prevChargingState = null;

let hooks = {
  onTelemetry: null,
  onAutoArrive: null,
  onAutoDepart: null,
  onStatus: null,
  getChecks: () => ({}),
  getNextWaypoint: () => null,
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function milesBetween(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bearingBetween(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const dLng = toRad(lng2 - lng1);
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const y = Math.sin(dLng) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function loadTelemetryConfig() {
  try {
    const raw = window.localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    const mode = parsed?.mode === "off" ? "off" : "firebase";
    return {
      mode,
      autoCheckoff: parsed?.autoCheckoff !== undefined ? Boolean(parsed.autoCheckoff) : true,
      geofenceMi: Math.max(0.2, Math.min(20, Number(parsed?.geofenceMi) || 2.0)),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveTelemetryConfig(next) {
  cfg = {
    mode: next?.mode === "off" ? "off" : "firebase",
    geofenceMi: Math.max(0.2, Math.min(20, Number(next?.geofenceMi) || 2.0)),
    autoCheckoff: Boolean(next?.autoCheckoff),
  };
  try {
    window.localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage errors
  }
  return cfg;
}

export function getTelemetryConfig() {
  return { ...cfg };
}

export function getLiveTelemetry() {
  return live ? { ...live } : null;
}

export function getTelemetryStatus() {
  return lastStatusText;
}

export function isGpsTracking() {
  return gpsWatchId !== null;
}

function setStatus(msg) {
  lastStatusText = msg;
  if (typeof hooks.onStatus === "function") hooks.onStatus(msg);
}

export function initTelemetry(callbacks = {}) {
  hooks = { ...hooks, ...callbacks };
  document.addEventListener("click", (e) => {
    if (e.target.closest("#lcbHudToggle")) {
      hudExpanded = !hudExpanded;
      renderLiveCarBar();
    }
  });
  renderLiveCarBar();
}

function startOwnerGpsWatch() {
  if (gpsWatchId !== null || !navigator.geolocation || !ownerMode) return;
  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (!ownerMode) return;
      // Keep TeslaMate primary whenever it reported a fresh GPS position within 15s
      if (Date.now() - lastTeslaMateAt < 15000) return;
      const { latitude, longitude, speed, heading } = pos.coords;
      const speedMph = typeof speed === "number" && speed >= 0 ? speed * 2.23694 : null;
      processSample({
        source: "GPS",
        lat: latitude,
        lng: longitude,
        heading: numOrNull(heading),
        speedMph,
        updatedAt: Date.now(),
      });
    },
    () => {
      // Silently stop browser GPS watch if denied; TeslaMate Firebase RTDB still works
      stopOwnerGpsWatch();
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
  );
}

function stopOwnerGpsWatch() {
  if (gpsWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(gpsWatchId);
  }
  gpsWatchId = null;
}

export function setTelemetryOwnerMode(enabled) {
  ownerMode = Boolean(enabled);
  if (!ownerMode) {
    stopTeslaMate();
    stopOwnerGpsWatch();
    live = null;
    lastPos = null;
    lastTeslaMateAt = 0;
    hudExpanded = false;
    prevChargingState = null;
    lastArrivedWpId = null;
    setStatus("Sample Mode — owner sign-in required for live telemetry");
    renderLiveCarBar();
    return;
  }
  live = null;
  lastPos = null;
  lastTeslaMateAt = 0;
  hudExpanded = false;
  renderLiveCarBar();
  startTeslaMate();
  // Auto-track ON by default for logged-in owner
  startOwnerGpsWatch();
}

function getAllRouteWaypoints() {
  const list = [];
  for (const [tabId, legs] of Object.entries(ROUTE_LEGS)) {
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        if (typeof wp.lat === "number" && typeof wp.lng === "number") {
          list.push({ ...wp, tabId });
        }
      }
    }
  }
  return list;
}

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function processSample(sample) {
  if (!sample || typeof sample !== "object") return;
  if (!ownerMode) return;
  const now = Date.now();
  const maskedAtHome =
    sample.atHome === true &&
    numOrNull(sample.lat) === null &&
    numOrNull(sample.lng) === null;
  const nextLat = maskedAtHome ? null : numOrNull(sample.lat) ?? live?.lat ?? null;
  const nextLng = maskedAtHome ? null : numOrNull(sample.lng) ?? live?.lng ?? null;
  if (sample.source === "TeslaMate" && !maskedAtHome && numOrNull(sample.lat) !== null && numOrNull(sample.lng) !== null) {
    lastTeslaMateAt = now;
  }
  let nextHeading = numOrNull(sample.heading);
  if (nextHeading === null && nextLat !== null && nextLng !== null && lastPos) {
    if (milesBetween(lastPos.lat, lastPos.lng, nextLat, nextLng) >= 0.01) {
      nextHeading = bearingBetween(lastPos.lat, lastPos.lng, nextLat, nextLng);
    }
  }
  if (nextHeading === null) nextHeading = live?.heading ?? 0;
  if (nextLat !== null && nextLng !== null) {
    lastPos = { lat: nextLat, lng: nextLng };
  }
  live = {
    source: sample.source || "TeslaMate",
    carName: sample.carName || live?.carName || null,
    atHome: sample.atHome !== undefined ? Boolean(sample.atHome) : Boolean(live?.atHome),
    lat: nextLat,
    lng: nextLng,
    heading: ((Math.round(nextHeading) % 360) + 360) % 360,
    soc: numOrNull(sample.soc) !== null ? Math.round(sample.soc) : live?.soc ?? null,
    rangeMi:
      numOrNull(sample.rangeMi) !== null
        ? Math.round(sample.rangeMi)
        : numOrNull(sample.ratedRangeMi) !== null
        ? Math.round(sample.ratedRangeMi)
        : live?.rangeMi ?? null,
    ratedRangeMi:
      numOrNull(sample.ratedRangeMi) !== null
        ? Math.round(sample.ratedRangeMi)
        : live?.ratedRangeMi ?? null,
    chargerPower: numOrNull(sample.chargerPower),
    chargeAddedKwh: numOrNull(sample.chargeAddedKwh),
    chargeLimitSoc: numOrNull(sample.chargeLimitSoc),
    chargingState: sample.chargingState ?? live?.chargingState ?? null,
    pluggedIn: sample.pluggedIn !== undefined ? Boolean(sample.pluggedIn) : Boolean(live?.pluggedIn),
    state: sample.state || live?.state || null,
    shiftState: sample.shiftState ?? live?.shiftState ?? null,
    outsideTempF:
      numOrNull(sample.outsideTempF) !== null
        ? Math.round(sample.outsideTempF)
        : live?.outsideTempF ?? null,
    insideTempF:
      numOrNull(sample.insideTempF) !== null
        ? Math.round(sample.insideTempF)
        : live?.insideTempF ?? null,
    climateOn: sample.climateOn !== undefined ? Boolean(sample.climateOn) : Boolean(live?.climateOn),
    preconditioning:
      sample.preconditioning !== undefined ? Boolean(sample.preconditioning) : Boolean(live?.preconditioning),
    locked: sample.locked !== undefined ? Boolean(sample.locked) : live?.locked ?? null,
    sentryOn: sample.sentryOn !== undefined ? Boolean(sample.sentryOn) : Boolean(live?.sentryOn),
    windowsOpen: sample.windowsOpen !== undefined ? Boolean(sample.windowsOpen) : Boolean(live?.windowsOpen),
    doorsOpen: sample.doorsOpen !== undefined ? Boolean(sample.doorsOpen) : Boolean(live?.doorsOpen),
    frunkOpen: sample.frunkOpen !== undefined ? Boolean(sample.frunkOpen) : Boolean(live?.frunkOpen),
    trunkOpen: sample.trunkOpen !== undefined ? Boolean(sample.trunkOpen) : Boolean(live?.trunkOpen),
    speedMph: numOrNull(sample.speedMph) !== null ? Math.round(sample.speedMph) : null,
    powerKw: numOrNull(sample.powerKw),
    elevationFt:
      numOrNull(sample.elevationFt) !== null
        ? Math.round(sample.elevationFt)
        : live?.elevationFt ?? null,
    odometerMi:
      numOrNull(sample.odometerMi) !== null
        ? Math.round(sample.odometerMi)
        : live?.odometerMi ?? null,
    actualTripMi: numOrNull(sample.actualTripMi) ?? live?.actualTripMi ?? null,
    maxElevFt: numOrNull(sample.maxElevFt) ?? live?.maxElevFt ?? null,
    peakChargeKw: numOrNull(sample.peakChargeKw) ?? live?.peakChargeKw ?? null,
    totalChargedKwh: numOrNull(sample.totalChargedKwh) ?? live?.totalChargedKwh ?? null,
    minSocObserved: numOrNull(sample.minSocObserved) ?? live?.minSocObserved ?? null,
    timeToFullMin:
      numOrNull(sample.timeToFullMin) !== null ? Math.round(sample.timeToFullMin) : null,
    // 4-corner TPMS
    tpmsFlPsi: numOrNull(sample.tpmsFlPsi) ?? live?.tpmsFlPsi ?? null,
    tpmsFrPsi: numOrNull(sample.tpmsFrPsi) ?? live?.tpmsFrPsi ?? null,
    tpmsRlPsi: numOrNull(sample.tpmsRlPsi) ?? live?.tpmsRlPsi ?? null,
    tpmsRrPsi: numOrNull(sample.tpmsRrPsi) ?? live?.tpmsRrPsi ?? null,
    tpmsWarn: Boolean(sample.tpmsWarn),
    // Live Tesla Nav
    navDest: sample.navDest !== undefined ? sample.navDest : live?.navDest ?? null,
    navArrivalSoc:
      sample.navArrivalSoc !== undefined ? numOrNull(sample.navArrivalSoc) : live?.navArrivalSoc ?? null,
    navMilesLeft:
      sample.navMilesLeft !== undefined ? numOrNull(sample.navMilesLeft) : live?.navMilesLeft ?? null,
    navMinutesLeft:
      sample.navMinutesLeft !== undefined ? numOrNull(sample.navMinutesLeft) : live?.navMinutesLeft ?? null,
    navTrafficDelayMin:
      sample.navTrafficDelayMin !== undefined
        ? numOrNull(sample.navTrafficDelayMin)
        : live?.navTrafficDelayMin ?? null,
    updatedAt: Number(sample.updatedAt) || now,
  };

  if (cfg.autoCheckoff && typeof live.lat === "number" && typeof live.lng === "number") {
    const checks = hooks.getChecks() || {};
    const radius = Number(cfg.geofenceMi) || 2.0;

    for (const wp of getAllRouteWaypoints()) {
      if (checks[wp.id]) continue;
      const dist = milesBetween(live.lat, live.lng, wp.lat, wp.lng);
      if (dist <= radius) {
        if (typeof hooks.onAutoArrive === "function") {
          hooks.onAutoArrive(wp, live, dist);
        }
        if (wp.kind === "supercharger") {
          lastArrivedWpId = wp.id;
        }
        break;
      }
    }

    if (lastArrivedWpId) {
      const targetWp = getAllRouteWaypoints().find((w) => w.id === lastArrivedWpId);
      if (targetWp) {
        const dist = milesBetween(live.lat, live.lng, targetWp.lat, targetWp.lng);
        const stoppedCharging =
          prevChargingState === "charging" && live.state && live.state !== "charging";
        if ((dist > radius + 0.6 || stoppedCharging) && typeof live.soc === "number") {
          if (typeof hooks.onAutoDepart === "function") {
            hooks.onAutoDepart(lastArrivedWpId, live);
          }
          lastArrivedWpId = null;
        }
      }
    }
  }

  prevChargingState = live.state;
  renderLiveCarBar();
  if (typeof hooks.onTelemetry === "function") hooks.onTelemetry(live);
}

// --- Browser GPS Auto-Track ---
export function toggleGpsAutoTrack(onToast, onStateChange) {
  if (!navigator.geolocation) {
    if (onToast) onToast("GPS not supported in this browser");
    if (onStateChange) onStateChange(false);
    return false;
  }
  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
    if (live?.source === "GPS") live = null;
    if (onToast) onToast("GPS Auto-Track paused");
    if (onStateChange) onStateChange(false);
    renderLiveCarBar();
    return false;
  }

  if (onToast) onToast("GPS Auto-Track active — checkpoints auto-complete");
  if (onStateChange) onStateChange(true);
  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, speed } = pos.coords;
      const speedMph = typeof speed === "number" && speed >= 0 ? speed * 2.23694 : null;
      processSample({
        source: ownerMode && live?.source === "TeslaMate" ? "TeslaMate" : "GPS",
        lat: latitude,
        lng: longitude,
        speedMph,
        updatedAt: Date.now(),
      });
    },
    () => {
      if (onToast) onToast("GPS permission denied or unavailable");
      if (gpsWatchId !== null) {
        navigator.geolocation.clearWatch(gpsWatchId);
        gpsWatchId = null;
      }
      if (live?.source === "GPS") live = null;
      if (onStateChange) onStateChange(false);
      renderLiveCarBar();
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
  );
  return true;
}

// --- TeslaMate Bridge Status ---
export function stopTeslaMate() {
  // Firebase RTDB listener lifecycle is managed by app.js auth state.
}

export function startTeslaMate() {
  stopTeslaMate();

  if (!ownerMode) {
    setStatus("Sample Mode — owner sign-in required for live telemetry");
    return;
  }

  if (cfg.mode === "off") {
    setStatus("TeslaMate disabled (manual / GPS only)");
    return;
  }
  setStatus("Listening to Firebase telemetry/<tripId> bridge…");
}

export function handleFirebaseTelemetry(remote) {
  if (!ownerMode || cfg.mode !== "firebase") return;
  if (!remote || typeof remote !== "object") {
    setStatus("No bridge data yet — check local teslamate-bridge");
    return;
  }
  const ageMs = Date.now() - (Number(remote.updatedAt) || 0);
  if (ageMs > 6 * 60 * 60 * 1000) {
    setStatus("Bridge snapshot is stale (>6 hr old)");
    return;
  }
  setStatus(
    `${remote.carName || "TeslaMate"} connected · ${new Date(Number(remote.updatedAt)).toLocaleTimeString()}`
  );
  processSample({
    ...remote,
    source: "TeslaMate",
  });
}

// --- Rich Live Car Bar + Expandable HUD Renderer ---
function tpmsCell(label, psi) {
  const has = typeof psi === "number";
  const cls = !has ? "" : psi < 35 ? "is-low" : psi < 39 ? "is-warn" : "is-ok";
  return `<div class="tpms-cell ${cls}"><span>${label}</span><strong>${has ? `${Math.round(psi)}` : "—"}</strong><small>PSI</small></div>`;
}

export function renderLiveCarBar() {
  const host = document.getElementById("liveCarBar");
  if (!host) return;
  if (!ownerMode) {
    host.classList.add("active");
    if (live && live.source === "GPS" && typeof live.lat === "number" && typeof live.lng === "number") {
      const next = hooks.getNextWaypoint ? hooks.getNextWaypoint() : null;
      const distChip =
        next && typeof next.lat === "number"
          ? `<span class="lcb-chip"><strong>${milesBetween(live.lat, live.lng, next.lat, next.lng).toFixed(1)} mi</strong> next</span>`
          : "";
      const spdChip =
        typeof live.speedMph === "number"
          ? `<span class="lcb-chip">${live.speedMph} mph</span>`
          : "";
      host.innerHTML = `
        <div class="lcb-top">
          <span class="lcb-badge"><i class="lcb-dot"></i>MY GPS</span>
          <div class="lcb-chips">
            ${spdChip}
            ${distChip}
            <span class="lcb-chip is-sample">Local browser only</span>
          </div>
          <button type="button" class="lcb-login-link" data-open-login="1">Owner Sign In</button>
        </div>
      `;
      return;
    }
    host.innerHTML = `
      <div class="lcb-top">
        <span class="lcb-badge is-sample-badge"><i class="lcb-dot is-sample-dot"></i>SAMPLE DEMO</span>
        <div class="lcb-chips">
          <span class="lcb-chip is-sample"><strong>78%</strong> · 214 mi</span>
          <span class="lcb-chip is-sample">34°F</span>
          <span class="lcb-chip is-sample">7,199 ft</span>
          <span class="lcb-chip is-sample">Simulated vehicle</span>
        </div>
        <button type="button" class="lcb-login-link" data-open-login="1">Owner Sign In</button>
      </div>
    `;
    return;
  }
  if (!live) {
    host.innerHTML = "";
    host.classList.remove("active");
    return;
  }

  host.classList.add("active");
  const next = hooks.getNextWaypoint ? hooks.getNextWaypoint() : null;
  let distTxt = "";
  const hasCoords = typeof live.lat === "number" && typeof live.lng === "number";
  if (live.atHome && !hasCoords) {
    distTxt = `<span class="lcb-chip is-home">🏠 Home · GPS hidden</span>`;
  } else if (live.atHome && hasCoords) {
    const nextDist =
      next && typeof next.lat === "number"
        ? ` · <strong>${milesBetween(live.lat, live.lng, next.lat, next.lng).toFixed(1)} mi</strong> next`
        : "";
    distTxt = `<span class="lcb-chip is-home">🏠 Home${nextDist}</span>`;
  } else if (next && hasCoords && typeof next.lat === "number") {
    const mi = milesBetween(live.lat, live.lng, next.lat, next.lng);
    distTxt = `<span class="lcb-chip"><strong>${mi.toFixed(1)} mi</strong> next</span>`;
  }

  const socChip =
    typeof live.soc === "number"
      ? `<span class="lcb-chip ${live.soc < 15 ? "is-low" : live.soc >= 70 ? "is-ok" : ""}"><strong>${live.soc}%</strong>${live.rangeMi ? ` · ${live.rangeMi} mi` : ""}</span>`
      : "";

  const isCharging =
    live.state === "charging" ||
    live.chargingState === "Charging" ||
    (live.chargerPower && live.chargerPower > 0);

  let stateChip = "";
  if (isCharging) {
    const added =
      typeof live.chargeAddedKwh === "number" && live.chargeAddedKwh > 0
        ? ` · +${live.chargeAddedKwh.toFixed(1)} kWh`
        : "";
    const lim = live.chargeLimitSoc ? ` → ${live.chargeLimitSoc}%` : "";
    const mins = live.timeToFullMin && live.timeToFullMin > 0 ? ` · ${live.timeToFullMin}m` : "";
    stateChip = `<span class="lcb-chip is-chg">⚡ ${Math.round(live.chargerPower || 0)} kW${added}${lim}${mins}</span>`;
  } else if (live.state === "driving" && typeof live.powerKw === "number") {
    const pwrLabel = live.powerKw < 0 ? `${live.powerKw} kW regen` : `+${live.powerKw} kW`;
    stateChip = `<span class="lcb-chip ${live.powerKw < 0 ? "is-ok" : ""}">${live.speedMph ?? 0} mph · ${pwrLabel}</span>`;
  } else if (live.state) {
    stateChip = `<span class="lcb-chip">${esc(live.state)}</span>`;
  }

  const tempChip =
    typeof live.outsideTempF === "number"
      ? `<span class="lcb-chip">${live.outsideTempF}°F</span>`
      : "";

  const elevChip =
    typeof live.elevationFt === "number"
      ? `<span class="lcb-chip">${live.elevationFt.toLocaleString()} ft</span>`
      : "";

  // Live Tesla Nav Row (appears automatically when car has an active route)
  const navRow = live.navDest
    ? `<div class="lcb-nav-row${live.navArrivalSoc !== null && live.navArrivalSoc < 15 ? " is-low" : ""}">
        <span>🧭 Nav → <strong>${esc(live.navDest)}</strong></span>
        <span>${live.navMilesLeft !== null ? `${live.navMilesLeft} mi` : ""}${live.navMinutesLeft !== null ? ` · ${live.navMinutesLeft} min` : ""}${live.navTrafficDelayMin > 0 ? ` (+${live.navTrafficDelayMin}m traffic)` : ""}${live.navArrivalSoc !== null ? ` · Est. <strong>${live.navArrivalSoc}%</strong>` : ""}</span>
      </div>`
    : "";

  // Security & Cold-Soak Chips
  const sentryWarn = live.sentryOn && !live.pluggedIn && (live.outsideTempF === null || live.outsideTempF <= 40);
  const secChips = [
    live.locked === true
      ? `<span class="sec-chip is-ok">🔒 Locked</span>`
      : live.locked === false
      ? `<span class="sec-chip is-warn">🔓 Unlocked</span>`
      : "",
    live.windowsOpen ? `<span class="sec-chip is-warn">🪟 Window Open</span>` : "",
    live.frunkOpen ? `<span class="sec-chip is-warn">Frunk Open</span>` : "",
    live.trunkOpen ? `<span class="sec-chip is-warn">Trunk Open</span>` : "",
    live.doorsOpen ? `<span class="sec-chip is-warn">Door Open</span>` : "",
    live.sentryOn
      ? `<span class="sec-chip${sentryWarn ? " is-warn" : ""}">${sentryWarn ? "⚠ Sentry ON (drain)" : "◉ Sentry ON"}</span>`
      : `<span class="sec-chip">Sentry OFF</span>`,
    live.preconditioning
      ? `<span class="sec-chip is-chg">🔥 Defrost / Precond</span>`
      : live.climateOn
      ? `<span class="sec-chip is-chg">❄/🔥 Climate ON</span>`
      : "",
    typeof live.insideTempF === "number"
      ? `<span class="sec-chip">Cabin ${live.insideTempF}°F</span>`
      : "",
    typeof live.odometerMi === "number"
      ? `<span class="sec-chip">Odo ${live.odometerMi.toLocaleString()} mi</span>`
      : "",
    typeof live.actualTripMi === "number" && live.actualTripMi > 0
      ? `<span class="sec-chip">Trip ${live.actualTripMi.toFixed(1)} mi</span>`
      : "",
  ]
    .filter(Boolean)
    .join("");

  const badgeName = live.carName ? live.carName.toUpperCase() : live.source.toUpperCase();
  const hasAnyAlert = live.tpmsWarn || sentryWarn || live.windowsOpen || live.doorsOpen || live.frunkOpen || live.trunkOpen;

  host.innerHTML = `
    <div class="lcb-top">
      <span class="lcb-badge"><i class="lcb-dot"></i>${esc(badgeName)}</span>
      <div class="lcb-chips">
        ${socChip}
        ${stateChip}
        ${tempChip}
        ${elevChip}
        ${distTxt}
      </div>
      <button type="button" id="lcbHudToggle" class="lcb-hud-toggle${hasAnyAlert ? " has-alert" : ""}">
        ${hudExpanded ? "HUD ▴" : hasAnyAlert ? "⚠ HUD ▾" : "HUD ▾"}
      </button>
    </div>
    ${navRow}
    <div class="lcb-hud${hudExpanded ? " open" : ""}">
      <div class="tpms-grid${live.tpmsWarn ? " is-warn" : ""}">
        ${tpmsCell("FL", live.tpmsFlPsi)}
        ${tpmsCell("FR", live.tpmsFrPsi)}
        ${tpmsCell("RL", live.tpmsRlPsi)}
        ${tpmsCell("RR", live.tpmsRrPsi)}
      </div>
      <div class="sec-chips">${secChips}</div>
    </div>
  `;
}
