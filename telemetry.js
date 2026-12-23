// Live GPS Auto-Track + Rich TeslaMate Telemetry Engine
// Receives telemetry pushed by homelab mqtt_to_firebase.py via Firebase RTDB (telemetry/<tripId>).
// Includes 4-corner TPMS, live Tesla Nav, Supercharger session HUD, security/cabin alerts,
// elevation/power/odometer, geofence auto-checkoff, and auto Arrival/Departure SoC logging.

import { ROUTE_LEGS } from "./trip-data.js";
import { SUPERCHARGERS } from "./superchargers.js";

const CONFIG_KEY = "modelx_tm_telemetry_cfg_v1";

const DEFAULT_CONFIG = {
  mode: "firebase",
  autoCheckoff: true,
  geofenceMi: 3.0,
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

// Live Range Calculator + Map Mask state
let selectedRangeDestId = "";
let rangeOverlayEnabled = true;
let rangeOverlayPinned = false;
const rangeRouteCache = new Map();
let rangeFetchKey = null;
let lastZoneChargers = [];
let lastRangeContext = null;

let hooks = {
  onTelemetry: null,
  onAutoArrive: null,
  onAutoDepart: null,
  onStatus: null,
  onRangeOverlay: null,
  onFitRange: null,
  getChecks: () => ({}),
  getCustomStops: () => [],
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
      geofenceMi: Math.max(0.2, Math.min(20, Number(parsed?.geofenceMi) || 3.0)),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveTelemetryConfig(next) {
  cfg = {
    mode: next?.mode === "off" ? "off" : "firebase",
    geofenceMi: Math.max(0.2, Math.min(20, Number(next?.geofenceMi) || 3.0)),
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

let listenersBound = false;

export function initTelemetry(callbacks = {}) {
  hooks = { ...hooks, ...callbacks };
  if (listenersBound) {
    renderLiveCarBar();
    return;
  }
  listenersBound = true;
  document.addEventListener("click", (e) => {
    if (e.target.closest("#lcbHudToggle")) {
      hudExpanded = !hudExpanded;
      renderLiveCarBar();
      return;
    }
    if (e.target.closest("#hudRangeMaskToggle")) {
      rangeOverlayEnabled = !rangeOverlayEnabled;
      rangeOverlayPinned = rangeOverlayEnabled;
      renderLiveCarBar();
      return;
    }
    if (e.target.closest("#hudRangeFitBtn")) {
      const dest = resolveRangeDestination();
      if (dest && live && typeof live.lat === "number" && typeof live.lng === "number") {
        if (!rangeOverlayEnabled) {
          rangeOverlayEnabled = true;
          rangeOverlayPinned = true;
          renderLiveCarBar();
        }
        if (typeof hooks.onFitRange === "function") {
          const checks = typeof hooks.getChecks === "function" ? hooks.getChecks() || {} : {};
          const custom = typeof hooks.getCustomStops === "function" ? hooks.getCustomStops() || [] : [];
          const viaStops = getViaDetoursForDestination(dest.id, checks, custom);
          const pts = [
            [live.lat, live.lng],
            ...viaStops.map((s) => [s.lat, s.lng]),
            [dest.lat, dest.lng],
          ];
          hooks.onFitRange(pts);
        }
      }
    }
  });
  document.addEventListener("change", (e) => {
    if (e.target && e.target.id === "hudRangeDest") {
      selectedRangeDestId = e.target.value;
      renderLiveCarBar();
      const dest = resolveRangeDestination();
      if (
        dest &&
        rangeOverlayEnabled &&
        live &&
        typeof live.lat === "number" &&
        typeof live.lng === "number" &&
        typeof hooks.onFitRange === "function"
      ) {
        const checks = typeof hooks.getChecks === "function" ? hooks.getChecks() || {} : {};
        const custom = typeof hooks.getCustomStops === "function" ? hooks.getCustomStops() || [] : [];
        const viaStops = getViaDetoursForDestination(dest.id, checks, custom);
        const pts = [
          [live.lat, live.lng],
          ...viaStops.map((s) => [s.lat, s.lng]),
          [dest.lat, dest.lng],
        ];
        hooks.onFitRange(pts);
      }
    }
  });
  renderLiveCarBar();
}

function startOwnerGpsWatch() {
  if (gpsWatchId !== null || !navigator.geolocation || !ownerMode) return;
  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      if (!ownerMode) return;
      // Keep TeslaMate primary whenever it reported recently (5 min) or vehicle is parked/charging/asleep
      if (Date.now() - lastTeslaMateAt < 5 * 60 * 1000) return;
      if (live && live.source === "TeslaMate" && live.state && live.state !== "driving") return;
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
    selectedRangeDestId = "";
    rangeOverlayPinned = false;
    prevChargingState = null;
    lastArrivedWpId = null;
    if (typeof hooks.onRangeOverlay === "function") hooks.onRangeOverlay(null);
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

function segmentProgress(lat, lng, a, b) {
  const cosLat = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const scaleX = 69.172 * cosLat;
  const scaleY = 69.0;
  const ax = 0;
  const ay = 0;
  const bx = (b.lng - a.lng) * scaleX;
  const by = (b.lat - a.lat) * scaleY;
  const px = (lng - a.lng) * scaleX;
  const py = (lat - a.lat) * scaleY;
  const lenSq = bx * bx + by * by;
  const t = lenSq > 0 ? (px * bx + py * by) / lenSq : 0;
  const cx = ax + Math.max(0, Math.min(1, t)) * bx;
  const cy = ay + Math.max(0, Math.min(1, t)) * by;
  const perpMi = Math.hypot(px - cx, py - cy);
  const distFromA = milesBetween(lat, lng, a.lat, a.lng);
  const distToB = milesBetween(lat, lng, b.lat, b.lng);
  const distAB = milesBetween(a.lat, a.lng, b.lat, b.lng);
  return { t, perpMi, distFromA, distToB, distAB };
}

const DEPART_TARGET_IDS = {
  "wp-depart-austin": "wp-waco",
  "wp-depart-dallas": "wp-wichita-falls",
  "wp-sat-depart": "wp-socorro",
};

/**
 * Pure route-progress auto-checkoff evaluator.
 * Handles practical departure detection (e.g. Georgetown -> Depart Austin),
 * metro/park/charger radii, duplicate-city guards, custom detours, and finish guards.
 */
export function evaluateAutoCheckoffs(sample, checks = {}, customStops = [], baseRadiusMi = 3.0) {
  if (!sample || typeof sample.lat !== "number" || typeof sample.lng !== "number") {
    return [];
  }
  const lat = sample.lat;
  const lng = sample.lng;
  const parkedAtHome = Boolean(
    sample.atHome && sample.state !== "driving" && (Number(sample.speedMph) || 0) < 10
  );
  const scRadius = Math.max(Number(baseRadiusMi) || 3.0, 3.0);
  const allWps = getAllRouteWaypoints();
  const wpById = new Map(allWps.map((w) => [w.id, w]));
  const stateChecks = { ...(checks || {}) };
  const hits = [];

  // 1. Saved custom detours (e.g. friend's house in Irving)
  const customList = Array.isArray(customStops) ? customStops : [];
  for (const stop of customList) {
    if (!stop || !stop.id || stateChecks[stop.id]) continue;
    if (typeof stop.lat !== "number" || typeof stop.lng !== "number") continue;
    const dist = milesBetween(lat, lng, stop.lat, stop.lng);
    if (dist <= 0.75) {
      hits.push({
        wp: { ...stop, isCustom: true },
        distMi: dist,
        reason: "custom",
      });
      stateChecks[stop.id] = true;
      // Arriving at a saved overnight detour anchored to Dallas also satisfies Arrive NW Dallas
      if (stop.kind === "overnight" && stop.afterWpId === "wp-arrive-dallas" && !stateChecks["wp-arrive-dallas"]) {
        const dallasWp = wpById.get("wp-arrive-dallas");
        if (dallasWp) {
          hits.push({
            wp: dallasWp,
            distMi: milesBetween(lat, lng, dallasWp.lat, dallasWp.lng),
            reason: "detour-anchor",
          });
          stateChecks["wp-arrive-dallas"] = true;
        }
      }
    }
  }

  // 2. Route waypoints (two passes so chained prerequisites like custom->Dallas resolve cleanly)
  for (const wp of allWps) {
    if (stateChecks[wp.id]) continue;
    const dist = milesBetween(lat, lng, wp.lat, wp.lng);

    // Rule A: Departure / Start checkpoints trigger once leaving metro toward the next stop
    if (wp.kind === "start") {
      if (parkedAtHome) continue;
      const nextId = DEPART_TARGET_IDS[wp.id];
      const nextWp = nextId ? wpById.get(nextId) : null;
      if (!nextWp) continue;
      const prog = segmentProgress(lat, lng, wp, nextWp);
      if (wp.id === "wp-depart-dallas") {
        const okPrereq =
          Boolean(stateChecks["wp-arrive-dallas"]) ||
          (prog.distFromA >= 16 && prog.perpMi <= 18);
        if (!okPrereq) continue;
      } else if (wp.id === "wp-sat-depart") {
        const okPrereq = Boolean(
          stateChecks["wp-santa-fe-out"] || stateChecks["wp-fri-climb"] || stateChecks["wp-fri-evening"]
        );
        if (!okPrereq) continue;
      }
      if (
        prog.distFromA >= 15 &&
        prog.t >= 0.14 &&
        prog.t <= 1.05 &&
        prog.perpMi <= 20 &&
        prog.distToB < prog.distAB - 10
      ) {
        hits.push({ wp, distMi: prog.distFromA, reason: "departed" });
        stateChecks[wp.id] = true;
      }
      continue;
    }

    // Rule B: Finish checkpoint (never fire on Day 1 leaving Austin)
    if (wp.kind === "finish") {
      const returnStarted = Boolean(
        stateChecks["wp-fredericksburg"] ||
          stateChecks["wp-junction"] ||
          stateChecks["wp-ozona"] ||
          stateChecks["wp-fort-stockton"]
      );
      if (!returnStarted) continue;
      if (dist <= 15 || sample.atHome === true) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
      continue;
    }

    // Rule C: Duplicate-location sequential guards
    if (wp.id === "wp-alamogordo-out" && !stateChecks["wp-white-sands"]) continue;
    if (wp.id === "wp-fri-evening" && !(stateChecks["wp-fri-climb"] || stateChecks["wp-canyon-road"])) continue;
    if (wp.id === "wp-canyon-road" && !stateChecks["wp-santa-fe-out"] && dist > 1.2) continue;

    // Rule D: Practical arrival radii by waypoint type
    if (wp.id === "wp-arrive-dallas") {
      const okPrereq = Boolean(stateChecks["wp-depart-austin"] || stateChecks["wp-waco"]);
      if (dist <= 12 && (okPrereq || dist <= 8)) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
    } else if (wp.kind === "overnight") {
      const okPrereq = Boolean(stateChecks["wp-alamogordo-out"] || stateChecks["wp-white-sands"]);
      if (dist <= 6 && (okPrereq || dist <= 4)) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
    } else if (wp.kind === "park") {
      if (wp.id === "wp-carlsbad-caverns" && !stateChecks["wp-carlsbad-arrive"] && dist > 3) continue;
      if (dist <= 5) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
    } else if (wp.kind === "scenic") {
      const r = wp.id === "wp-canyon-road" ? 1.5 : 4.0;
      if (dist <= r) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
    } else if (wp.kind === "supercharger") {
      if (dist <= scRadius) {
        hits.push({ wp, distMi: dist, reason: "arrived" });
        stateChecks[wp.id] = true;
      }
    }
  }

  return hits;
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
    const customStops = typeof hooks.getCustomStops === "function" ? hooks.getCustomStops() || [] : [];
    const radius = Number(cfg.geofenceMi) || 3.0;
    const hits = evaluateAutoCheckoffs(live, checks, customStops, radius);

    for (const hit of hits) {
      if (typeof hooks.onAutoArrive === "function") {
        hooks.onAutoArrive(hit.wp, live, hit.distMi, hit.reason);
      }
      if (!hit.wp.isCustom && hit.wp.kind === "supercharger") {
        lastArrivedWpId = hit.wp.id;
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
  if (ageMs > 48 * 60 * 60 * 1000) {
    setStatus("Bridge snapshot is stale (>48 hr old)");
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

// --- Live Range & Arrival SoC Calculator (HUD) ---
export function computeRangeEstimate({
  soc,
  outsideTempF = 55,
  originElevFt = null,
  destElevFt = null,
  distanceMi = 0,
}) {
  const USABLE_KWH = 95;
  const BASE_WH_MI = 355;
  const tempF = typeof outsideTempF === "number" && Number.isFinite(outsideTempF) ? outsideTempF : 55;
  const coldFactor = tempF < 50 ? 1 + Math.min(0.45, Math.max(0, 50 - tempF) * 0.011) : 1;
  const whPerMi = BASE_WH_MI * coldFactor;

  const elevDeltaFt =
    typeof originElevFt === "number" && typeof destElevFt === "number"
      ? destElevFt - originElevFt
      : 0;
  const elevKwh =
    elevDeltaFt > 0 ? (elevDeltaFt / 1000) * 3.5 : (elevDeltaFt / 1000) * 2.2;

  const usableKwhNow = Math.max(0, (Math.max(0, Math.min(100, Number(soc) || 0)) / 100) * USABLE_KWH);
  const safeKwhNow = Math.max(0, ((Math.max(0, Math.min(100, Number(soc) || 0)) - 10) / 100) * USABLE_KWH);
  const kwhAbove20 = Math.max(0, ((Math.max(0, Math.min(100, Number(soc) || 0)) - 20) / 100) * USABLE_KWH);
  const maxReachMi = Math.max(0, (usableKwhNow * 1000) / whPerMi);
  const safeReachMi = Math.max(0, (safeKwhNow * 1000) / whPerMi);
  const reach20Mi = Math.max(0, (kwhAbove20 * 1000) / whPerMi);
  const tripKwh = (Math.max(0, distanceMi) * whPerMi) / 1000 + elevKwh;
  const arrivalSoc = Math.round(((usableKwhNow - tripKwh) / USABLE_KWH) * 100);
  const needChargePct = arrivalSoc < 10 ? Math.min(100, Math.max(0, 10 - arrivalSoc)) : 0;

  return {
    whPerMi: Math.round(whPerMi),
    maxReachMi: Math.round(maxReachMi),
    safeReachMi: Math.round(safeReachMi),
    reach20Mi: Math.round(reach20Mi),
    arrivalSoc,
    needChargePct,
    elevDeltaFt: Math.round(elevDeltaFt),
  };
}

export function findZoneSuperchargers({
  lat,
  lng,
  soc,
  whPerMi,
  maxReachMi,
  safeReachMi,
  reach20Mi,
  arrivalSoc,
  routeCoords,
  distMi,
}) {
  if (
    arrivalSoc >= 20 ||
    !Array.isArray(routeCoords) ||
    routeCoords.length < 2 ||
    !whPerMi ||
    !(maxReachMi > 5)
  ) {
    return [];
  }

  // Sample routeCoords every ~2.5 mi (always including start and end)
  const samples = [];
  let cum = 0;
  let lastSampleCum = -10;
  samples.push({ lat: routeCoords[0][0], lng: routeCoords[0][1], cumMi: 0 });
  lastSampleCum = 0;
  for (let i = 1; i < routeCoords.length; i++) {
    const a = routeCoords[i - 1];
    const b = routeCoords[i];
    cum += milesBetween(a[0], a[1], b[0], b[1]);
    if (cum - lastSampleCum >= 2.5 || i === routeCoords.length - 1) {
      samples.push({ lat: b[0], lng: b[1], cumMi: cum });
      lastSampleCum = cum;
    }
  }

  const USABLE_KWH = 95;
  const clampedSoc = Math.max(0, Math.min(100, Number(soc) || 0));
  const usableKwhNow = (clampedSoc / 100) * USABLE_KWH;
  const minSoc = clampedSoc > 20 ? 8 : 3;
  const maxSoc = clampedSoc > 20 ? 24 : Math.max(20, Math.round(clampedSoc));
  const maxReachBuffer = clampedSoc > 20 ? 4 : 3;
  const routeLimitMi = typeof distMi === "number" && distMi > 0 ? distMi + 5 : cum + 5;

  const candidates = [];
  const fallbackCandidates = [];
  for (const sc of SUPERCHARGERS) {
    let bestPt = null;
    let offRouteAirMi = Infinity;
    for (let i = 0; i < samples.length; i++) {
      const pt = samples[i];
      const d = milesBetween(pt.lat, pt.lng, sc.lat, sc.lng);
      if (d < offRouteAirMi) {
        offRouteAirMi = d;
        bestPt = pt;
      }
    }
    if (!bestPt || offRouteAirMi > 15 || bestPt.cumMi > routeLimitMi) continue;

    const estDriveMi = Math.max(
      bestPt.cumMi + offRouteAirMi * 1.18,
      milesBetween(lat, lng, sc.lat, sc.lng) * 1.12
    );
    if (estDriveMi > maxReachMi - maxReachBuffer) continue;

    const scArrivalSoc = Math.round(((usableKwhNow - (estDriveMi * whPerMi) / 1000) / USABLE_KWH) * 100);
    const detourMi = Math.round(offRouteAirMi * 1.18 * 10) / 10;

    if (scArrivalSoc > maxSoc && scArrivalSoc <= clampedSoc - 5) {
      fallbackCandidates.push({
        ...sc,
        estDriveMi: Math.round(estDriveMi * 10) / 10,
        detourMi,
        arrivalSoc: scArrivalSoc,
        routeMi: Math.round(bestPt.cumMi * 10) / 10,
        inCoreBand: false,
        _off: offRouteAirMi,
      });
      continue;
    }

    if (scArrivalSoc < minSoc || scArrivalSoc > maxSoc) continue;

    const inCoreBand = scArrivalSoc >= 10 && scArrivalSoc <= 20;
    const score =
      offRouteAirMi * 2.5 -
      (sc.kw >= 325 ? 6 : sc.kw >= 250 ? 3 : 0) -
      Math.min(sc.stalls || 0, 24) * 0.15 +
      Math.abs(scArrivalSoc - 15) * 0.35;

    candidates.push({
      ...sc,
      estDriveMi: Math.round(estDriveMi * 10) / 10,
      detourMi,
      arrivalSoc: scArrivalSoc,
      routeMi: Math.round(bestPt.cumMi * 10) / 10,
      inCoreBand,
      _score: score,
    });
  }

  if (candidates.length === 0 && fallbackCandidates.length > 0) {
    fallbackCandidates.sort((a, b) => {
      if (a.arrivalSoc !== b.arrivalSoc) return a.arrivalSoc - b.arrivalSoc;
      if (Math.abs(a._off - b._off) > 0.5) return a._off - b._off;
      return (b.kw || 0) - (a.kw || 0);
    });
    return fallbackCandidates.slice(0, 4).map(({ _off, ...rest }) => rest);
  }

  candidates.sort((a, b) => {
    if (a.inCoreBand !== b.inCoreBand) return a.inCoreBand ? -1 : 1;
    return a._score - b._score;
  });

  return candidates.slice(0, 8).map(({ _score, ...rest }) => rest);
}

export function getZoneChargerById(id) {
  return lastZoneChargers.find((sc) => sc.id === id) || null;
}

export function getLastRangeContext() {
  return lastRangeContext ? { ...lastRangeContext } : null;
}

export function buildOrderedPlanStops(customStops = []) {
  const customList = Array.isArray(customStops) ? customStops : [];
  const ordered = [];
  for (const tabId of ["outbound", "ski", "return"]) {
    const tabCustom = customList.filter(
      (s) => s && s.tabId === tabId && typeof s.lat === "number" && typeof s.lng === "number"
    );
    const placed = new Set();
    for (const leg of ROUTE_LEGS[tabId] || []) {
      for (const wp of leg.waypoints) {
        if (typeof wp.lat !== "number" || typeof wp.lng !== "number") continue;
        ordered.push({
          id: wp.id,
          name: wp.name,
          lat: wp.lat,
          lng: wp.lng,
          elevFt: typeof wp.elevFt === "number" ? wp.elevFt : null,
          tabId,
          isCustom: false,
        });
        for (const cs of tabCustom) {
          if (cs.afterWpId === wp.id && !placed.has(cs.id)) {
            placed.add(cs.id);
            ordered.push({
              id: cs.id,
              name: cs.name,
              lat: cs.lat,
              lng: cs.lng,
              elevFt: null,
              tabId,
              afterWpId: cs.afterWpId,
              isCustom: true,
            });
          }
        }
      }
    }
    for (const cs of tabCustom) {
      if (!placed.has(cs.id)) {
        placed.add(cs.id);
        ordered.push({
          id: cs.id,
          name: cs.name,
          lat: cs.lat,
          lng: cs.lng,
          elevFt: null,
          tabId,
          afterWpId: cs.afterWpId,
          isCustom: true,
        });
      }
    }
  }
  return ordered;
}

export function getViaDetoursForDestination(destId, checks = {}, customStops = []) {
  if (!destId) return [];
  const ordered = buildOrderedPlanStops(customStops);
  const destIdx = ordered.findIndex((s) => s.id === destId);
  if (destIdx <= 0) return [];
  let lastCheckedIdx = -1;
  for (let i = 0; i < ordered.length; i++) {
    if (checks && checks[ordered[i].id]) lastCheckedIdx = i;
  }
  const via = [];
  for (let i = Math.max(0, lastCheckedIdx + 1); i < destIdx; i++) {
    if (ordered[i].isCustom && !(checks && checks[ordered[i].id])) {
      via.push(ordered[i]);
      if (via.length >= 6) break;
    }
  }
  return via;
}

function getRangeDestinations() {
  const custom = typeof hooks.getCustomStops === "function" ? hooks.getCustomStops() || [] : [];
  const orderedCustom = buildOrderedPlanStops(custom).filter((s) => s.isCustom);
  const groups = [];
  if (orderedCustom.length) {
    groups.push({
      label: "Saved Detours",
      items: orderedCustom.map((s) => ({
        id: s.id,
        name: `★ ${s.name}`,
        lat: s.lat,
        lng: s.lng,
        elevFt: null,
        isCustom: true,
      })),
    });
  }
  const legLabels = {
    outbound: "Outbound",
    ski: "Ski & Dunes",
    return: "Return",
  };
  for (const tabId of ["outbound", "ski", "return"]) {
    const items = [];
    for (const leg of ROUTE_LEGS[tabId] || []) {
      for (const wp of leg.waypoints) {
        if (typeof wp.lat !== "number" || typeof wp.lng !== "number") continue;
        items.push({
          id: wp.id,
          name: wp.name,
          lat: wp.lat,
          lng: wp.lng,
          elevFt: typeof wp.elevFt === "number" ? wp.elevFt : null,
          isCustom: false,
        });
      }
    }
    if (items.length) groups.push({ label: legLabels[tabId], items });
  }
  return { groups, flat: groups.flatMap((g) => g.items) };
}

function resolveRangeDestination() {
  const { flat } = getRangeDestinations();
  if (!flat.length) return null;
  if (selectedRangeDestId) {
    const match = flat.find((d) => d.id === selectedRangeDestId);
    if (match) return match;
  }
  const next = hooks.getNextWaypoint ? hooks.getNextWaypoint() : null;
  if (next) {
    const match = flat.find((d) => d.id === next.id);
    if (match) return match;
  }
  return flat[0];
}

function formatDurationMin(mins) {
  const m = Math.max(0, Math.round(mins || 0));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function fetchRangeRouteIfNeeded(cacheKey, waypoints) {
  if (rangeRouteCache.has(cacheKey) || rangeFetchKey === cacheKey || !Array.isArray(waypoints) || waypoints.length < 2) {
    return;
  }
  rangeFetchKey = cacheKey;
  const coordStr = waypoints.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(";");
  const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`;
  fetch(url, { signal: AbortSignal.timeout(8000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const route = data?.routes?.[0];
      if (route?.geometry?.coordinates?.length) {
        if (rangeRouteCache.size >= 25) {
          const oldest = rangeRouteCache.keys().next().value;
          if (oldest !== undefined) rangeRouteCache.delete(oldest);
        }
        rangeRouteCache.set(cacheKey, {
          distMi: route.distance / 1609.344,
          durMin: Math.max(1, Math.round(route.duration / 60)),
          coords: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
          exact: true,
        });
      }
    })
    .catch(() => {
      // Keep fallback straight-line estimate silently if offline
    })
    .finally(() => {
      if (rangeFetchKey === cacheKey) rangeFetchKey = null;
      renderLiveCarBar();
    });
}

function computeLiveRangePanel() {
  const showOverlay = Boolean(ownerMode && rangeOverlayEnabled && (hudExpanded || rangeOverlayPinned));
  if (!ownerMode || !live || typeof live.lat !== "number" || typeof live.lng !== "number" || typeof live.soc !== "number") {
    if (typeof hooks.onRangeOverlay === "function") hooks.onRangeOverlay(null);
    return "";
  }
  const { groups } = getRangeDestinations();
  const dest = resolveRangeDestination();
  if (!dest) {
    if (typeof hooks.onRangeOverlay === "function") hooks.onRangeOverlay(null);
    return "";
  }
  if (selectedRangeDestId !== dest.id) selectedRangeDestId = dest.id;

  const checks = typeof hooks.getChecks === "function" ? hooks.getChecks() || {} : {};
  const custom = typeof hooks.getCustomStops === "function" ? hooks.getCustomStops() || [] : [];
  const viaStops = getViaDetoursForDestination(dest.id, checks, custom);
  const waypoints = [{ lat: live.lat, lng: live.lng }, ...viaStops, dest];
  const viaKey = viaStops.map((s) => s.id).join(",");

  const cacheKey = `${live.lat.toFixed(2)},${live.lng.toFixed(2)}->${viaKey}->${dest.id}`;
  const cached = rangeRouteCache.get(cacheKey);
  if (!cached && (hudExpanded || rangeOverlayPinned)) {
    fetchRangeRouteIfNeeded(cacheKey, waypoints);
  }

  let airMi = 0;
  for (let i = 1; i < waypoints.length; i++) {
    airMi += milesBetween(waypoints[i - 1].lat, waypoints[i - 1].lng, waypoints[i].lat, waypoints[i].lng);
  }
  const distMi = cached ? cached.distMi : airMi * 1.16;
  const durMin = cached ? cached.durMin : Math.max(1, Math.round((distMi / 65) * 60));
  const routeCoords = cached ? cached.coords : waypoints.map((p) => [p.lat, p.lng]);

  const est = computeRangeEstimate({
    soc: live.soc,
    outsideTempF: live.outsideTempF,
    originElevFt: live.elevationFt,
    destElevFt: dest.elevFt,
    distanceMi: distMi,
  });

  const zoneChargers = findZoneSuperchargers({
    lat: live.lat,
    lng: live.lng,
    soc: live.soc,
    whPerMi: est.whPerMi,
    maxReachMi: est.maxReachMi,
    safeReachMi: est.safeReachMi,
    reach20Mi: est.reach20Mi,
    arrivalSoc: est.arrivalSoc,
    routeCoords,
    distMi,
  });
  lastZoneChargers = zoneChargers;
  lastRangeContext = { dest, live: { ...live }, zoneChargers };

  if (typeof hooks.onRangeOverlay === "function") {
    hooks.onRangeOverlay({
      enabled: showOverlay,
      lat: live.lat,
      lng: live.lng,
      soc: live.soc,
      safeReachMi: est.safeReachMi,
      reach20Mi: est.reach20Mi,
      maxReachMi: est.maxReachMi,
      whPerMi: est.whPerMi,
      dest,
      viaStops,
      zoneChargers,
      routeCoords,
      distMi,
      durMin,
      arrivalSoc: est.arrivalSoc,
    });
  }

  const optionsHtml = groups
    .map(
      (g) =>
        `<optgroup label="${esc(g.label)}">${g.items
          .map(
            (item) =>
              `<option value="${esc(item.id)}"${item.id === dest.id ? " selected" : ""}>${esc(item.name)}</option>`
          )
          .join("")}</optgroup>`
    )
    .join("");

  const arrCls = est.arrivalSoc >= 15 ? "is-ok" : est.arrivalSoc >= 5 ? "is-warn" : "is-low";
  const arrSub =
    est.arrivalSoc >= 10
      ? "≥10% reserve"
      : est.arrivalSoc >= 0
      ? `Need +${est.needChargePct}%`
      : `Short ${Math.round(distMi - est.maxReachMi)} mi`;

  const viaHtml = viaStops.length
    ? `<div class="hud-range-via">↪ Via ${viaStops.length} detour${viaStops.length > 1 ? "s" : ""}: ${esc(viaStops.map((s) => s.name).join(" → "))}</div>`
    : "";

  const isZoneFallback = zoneChargers.length > 0 && !zoneChargers.some((c) => c.arrivalSoc <= 24);
  const zoneScHead = isZoneFallback
    ? `⚡ LAST REACHABLE CHARGERS (${zoneChargers.length} before 20% gap)`
    : `⚡ 10–20% ZONE CHARGERS (${zoneChargers.length} in reach)`;
  const zoneScHtml = zoneChargers.length
    ? `<div class="hud-range-sc">
        <div class="hud-range-sc-head">${zoneScHead}</div>
        <div class="hud-range-sc-list">
          ${zoneChargers
            .slice(0, 4)
            .map(
              (sc) => `<div class="hud-range-sc-row" data-focus-zone-sc="${esc(sc.id)}" role="button" tabindex="0">
                <div class="hud-range-sc-main">
                  <strong>${esc(sc.name)}</strong>
                  <small>${sc.kw} kW · ${sc.stalls}st · ~${sc.estDriveMi} mi · ${sc.detourMi <= 1.5 ? "on route" : `+${sc.detourMi} mi off`}</small>
                </div>
                <span class="hud-range-sc-soc${sc.inCoreBand ? " is-core" : ""}">~${sc.arrivalSoc}%</span>
                <button type="button" class="hud-range-sc-add" data-add-zone-sc="${esc(sc.id)}" title="Add Supercharger to trip plan">+ Plan</button>
              </div>`
            )
            .join("")}
        </div>
      </div>`
    : "";

  return `
    <div class="hud-range-box">
      <div class="hud-range-top">
        <span class="hud-range-kicker">DESTINATION RANGE</span>
        <div class="hud-range-btns">
          <button type="button" id="hudRangeMaskToggle" class="hud-range-btn${rangeOverlayEnabled ? " active" : ""}">${rangeOverlayEnabled ? "🟢 Map Mask" : "Map Mask"}</button>
          <button type="button" id="hudRangeFitBtn" class="hud-range-btn" title="Zoom map to show range and destination">Fit</button>
        </div>
      </div>
      <select id="hudRangeDest" class="hud-range-select" aria-label="Select destination for range calculation">${optionsHtml}</select>
      ${viaHtml}
      <div class="hud-range-grid">
        <div class="hud-range-cell">
          <span>DISTANCE</span>
          <strong>${distMi.toFixed(1)} mi</strong>
          <small>~${formatDurationMin(durMin)}${cached?.exact ? " road" : " est"}</small>
        </div>
        <div class="hud-range-cell ${arrCls}">
          <span>EST. ARRIVE</span>
          <strong>${est.arrivalSoc}%</strong>
          <small>${esc(arrSub)}</small>
        </div>
        <div class="hud-range-cell">
          <span>CURRENT REACH</span>
          <strong>${est.safeReachMi} mi</strong>
          <small>${est.maxReachMi} max · ${est.whPerMi} Wh/mi</small>
        </div>
      </div>
      ${zoneScHtml}
    </div>
  `;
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
  const rangePanelHtml = computeLiveRangePanel();

  // Avoid collapsing the open destination dropdown during 2.5s live telemetry ticks
  if (document.activeElement && document.activeElement.id === "hudRangeDest") {
    return;
  }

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
      ${rangePanelHtml}
    </div>
  `;
}
