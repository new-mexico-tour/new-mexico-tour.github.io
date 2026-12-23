import {
  SAMPLE_TRIP_ID,
  TABS,
  PREFLIGHT_CATEGORIES,
  ROUTE_LEGS,
  HOTEL_GROUPS,
} from "./trip-data.js";
import { initFirebase, isFirebaseConfigured, firebaseConfig } from "./firebase-config.js";
import {
  initMap,
  updateMapState,
  fitActiveRoute,
  fitFullLoop,
  focusWaypoint,
  focusHotel,
  focusCustomStop,
  focusZoneCharger,
  setBaseLayer,
  toggleFallback,
  toggleHotels,
  updateCarPosition,
  clearCarPosition,
  updateRangeOverlay,
  clearRangeOverlay,
  fitRangeView,
  enableAutoFollow,
  locateCar,
  invalidateSize,
} from "./map-view.js";
import {
  initTelemetry,
  setTelemetryOwnerMode,
  getTelemetryConfig,
  saveTelemetryConfig,
  getTelemetryStatus,
  getLiveTelemetry,
  startTeslaMate,
  handleFirebaseTelemetry,
  renderLiveCarBar,
  milesBetween,
  getZoneChargerById,
  getLastRangeContext,
  buildOrderedPlanStops,
} from "./telemetry.js";
import {
  initWeatherStrip,
  computeLegEtas,
  renderSocEtaModal,
  renderVaultSosModal,
  renderDetourModal,
  DETOUR_KIND_META,
  renderBingoModal,
  renderWrappedModal,
  renderRoomQr,
  renderSkiGuideModal,
  buildGrokTripBrief,
} from "./copilot.js";
import { BINGO_ITEMS } from "./trip-data.js";
import { launchConfetti } from "./confetti.js";

const STORAGE_PREFIX = "modelx_winter_trip_v1_";
const TRIP_ID_KEY = "modelx_winter_trip_active_id";
const OWNER_EMAIL_SHA256 = "e7fd4e9b78000a3c4ce221e612c30dac867f2295c32521a673126ecf632cdd6f";
const DATE_REVEAL_AT_MS = Date.parse("2026-12-28T06:00:00Z");

let activeTab = "preflight";
let currentUser = null;
let isOwner = false;
let ownerProfile = null;
let tripId = SAMPLE_TRIP_ID;
let tripState = loadLocalState(tripId);
let selectedItemId = null;
let openMemoryIds = new Set();
let firebaseCtx = null;
let firebaseUnsubscribe = null;
let telemetryUnsubscribe = null;
let ownerProfileUnsubscribe = null;
let restFallbackTimer = null;
let lastRealtimeTelemetryAt = 0;
let pendingRemotePush = false;
let toastTimer = null;
let baseLayerMode = "dark";
let mobileMapState = "normal";
let sidePanelHidden = false;

function setSidePanelHidden(hidden) {
  sidePanelHidden = Boolean(hidden);
  const grid = document.querySelector(".cockpit-grid");
  const handle = document.getElementById("sidePanelHandle");
  const chev = document.getElementById("sidePanelChevron");
  if (grid) grid.classList.toggle("panel-hidden", sidePanelHidden);
  if (handle) {
    handle.setAttribute("aria-expanded", sidePanelHidden ? "false" : "true");
    handle.setAttribute("aria-label", sidePanelHidden ? "Show side panel" : "Hide side panel");
    handle.setAttribute(
      "title",
      sidePanelHidden ? "Swipe right or tap to show side panel" : "Swipe left or tap to hide side panel"
    );
  }
  if (chev) chev.textContent = sidePanelHidden ? "›" : "‹";
  invalidateSize();
  setTimeout(() => invalidateSize(), 260);
}

function findWaypointById(tabId, wpId) {
  for (const leg of ROUTE_LEGS[tabId] || []) {
    const wp = leg.waypoints.find((w) => w.id === wpId);
    if (wp) return wp;
  }
  return null;
}

const _startWpRef = findWaypointById("outbound", "wp-depart-austin");
const _finishWpRef = findWaypointById("return", "wp-arrive-austin");
const DEFAULT_START_WP = _startWpRef
  ? { name: _startWpRef.name, lat: _startWpRef.lat, lng: _startWpRef.lng, address: _startWpRef.address, mapQuery: _startWpRef.mapQuery }
  : null;
const DEFAULT_FINISH_WP = _finishWpRef
  ? { name: _finishWpRef.name, lat: _finishWpRef.lat, lng: _finishWpRef.lng, address: _finishWpRef.address, mapQuery: _finishWpRef.mapQuery }
  : null;

function applyOwnerHomeOverride(home) {
  const startWp = findWaypointById("outbound", "wp-depart-austin");
  const finishWp = findWaypointById("return", "wp-arrive-austin");
  if (isOwner && home && typeof home.lat === "number" && typeof home.lng === "number") {
    if (startWp) {
      startWp.name = home.name || "Depart Home";
      startWp.lat = home.lat;
      startWp.lng = home.lng;
      startWp.address = home.address || "Home";
      startWp.mapQuery = `${home.lat},${home.lng}`;
    }
    if (finishWp) {
      finishWp.name = home.returnName || "Arrive Home";
      finishWp.lat = home.lat;
      finishWp.lng = home.lng;
      finishWp.address = home.address || "Home";
      finishWp.mapQuery = `${home.lat},${home.lng}`;
    }
  } else {
    if (startWp && DEFAULT_START_WP) Object.assign(startWp, DEFAULT_START_WP);
    if (finishWp && DEFAULT_FINISH_WP) Object.assign(finishWp, DEFAULT_FINISH_WP);
  }
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(String(str || "").trim().toLowerCase());
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function canShowDates() {
  return isOwner || Date.now() >= DATE_REVEAL_AT_MS;
}

function formatTripDay(offset) {
  const d = new Date(2026, 11, 23 + offset);
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

function formatDateRange() {
  const start = new Date(2026, 11, 23);
  const end = new Date(2026, 11, 27);
  const m = start.toLocaleDateString("en-US", { month: "short" });
  return `${m} ${start.getDate()}–${end.getDate()}, ${start.getFullYear()}`;
}

function formatLegTitle(leg) {
  if (!canShowDates()) return leg.title;
  const byId = {
    "leg-1": `Leg 1 · ${formatTripDay(0)} Evening`,
    "leg-2": `Leg 2 · ${formatTripDay(1)} Morning`,
    "leg-3a": `Leg 3A · Ski Day — ${formatTripDay(2)}`,
    "leg-3b": `Leg 3B · Dunes & South — ${formatTripDay(3)}`,
    "leg-4": `Leg 4 · Caverns & Return — ${formatTripDay(4)}`,
  };
  return byId[leg.id] || leg.title;
}

function formatHotelHeader(text) {
  if (!canShowDates()) return text;
  return String(text || "")
    .replace("Nights 2–3", `${formatTripDay(1)} & ${formatTripDay(2)}`)
    .replace("Night 4", formatTripDay(3))
    .replace("(Day 5)", `(${formatTripDay(4)})`);
}

// --- Storage Helpers ---
function safeGetStorage(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

function loadSavedTripId() {
  // Support ?trip=<roomId> from QR code quick join
  try {
    const param = new URLSearchParams(window.location.search).get("trip");
    if (param) {
      const cleaned = param.trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (cleaned) {
        safeSetStorage(TRIP_ID_KEY, cleaned);
        return cleaned;
      }
    }
  } catch {
    // ignore URL parse error
  }
  const saved = safeGetStorage(TRIP_ID_KEY);
  return saved && saved.trim() ? saved.trim() : "private-trip";
}

function createEmptyState() {
  return {
    updatedAt: 0,
    checks: {},
    waypoints: {},
    vault: {},
    bingo: {},
    departures: {},
    customStops: [],
  };
}

function normalizeCustomStops(raw) {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
  return arr
    .filter((s) => s && typeof s === "object" && typeof s.id === "string" && typeof s.lat === "number" && typeof s.lng === "number")
    .map((s) => ({
      ...s,
      routeCoords: Array.isArray(s.routeCoords)
        ? s.routeCoords.filter((p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number")
        : [],
    }));
}

function normalizeState(parsed) {
  return {
    updatedAt: Number(parsed?.updatedAt) || 0,
    checks: parsed?.checks && typeof parsed.checks === "object" ? parsed.checks : {},
    waypoints:
      parsed?.waypoints && typeof parsed.waypoints === "object" ? parsed.waypoints : {},
    vault: parsed?.vault && typeof parsed.vault === "object" ? parsed.vault : {},
    bingo: parsed?.bingo && typeof parsed.bingo === "object" ? parsed.bingo : {},
    departures:
      parsed?.departures && typeof parsed.departures === "object" ? parsed.departures : {},
    customStops: normalizeCustomStops(parsed?.customStops),
  };
}

function loadLocalState(id) {
  const raw = safeGetStorage(STORAGE_PREFIX + id);
  if (!raw) return createEmptyState();
  try {
    return normalizeState(JSON.parse(raw));
  } catch {
    return createEmptyState();
  }
}

function saveLocalState() {
  safeSetStorage(STORAGE_PREFIX + tripId, JSON.stringify(tripState));
}

// --- Clipboard & Toast ---
async function copyText(text, label = "Address copied") {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      throw new Error("Fallback");
    }
    showToast(label);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(label);
  }
}

function updateSyncPill(state, text) {
  const pill = document.getElementById("syncStatusPill");
  const label = document.getElementById("syncStatusText");
  if (!pill || !label) return;
  pill.dataset.state = state;
  label.textContent = text;
}

function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
  }, 2400);
}

// --- Firebase Sync & Owner Auth (Google SSO) ---
function detachFirebaseListeners() {
  if (typeof firebaseUnsubscribe === "function") {
    firebaseUnsubscribe();
    firebaseUnsubscribe = null;
  }
  if (typeof telemetryUnsubscribe === "function") {
    telemetryUnsubscribe();
    telemetryUnsubscribe = null;
  }
  if (typeof ownerProfileUnsubscribe === "function") {
    ownerProfileUnsubscribe();
    ownerProfileUnsubscribe = null;
  }
  if (restFallbackTimer) {
    clearInterval(restFallbackTimer);
    restFallbackTimer = null;
  }
}

function updateBrandAndAuthUI() {
  const brandTitle = document.getElementById("brandTitle");
  const brandDates = document.getElementById("brandDates");
  const ownerBtn = document.getElementById("ownerAuthBtn");
  const statusEl = document.getElementById("authAccountStatus");
  const actionBtn = document.getElementById("settingsAuthActionBtn");
  const ownerGroup = document.getElementById("ownerSettingsGroup");
  const showDates = canShowDates();

  if (isOwner) {
    const title = ownerProfile?.title || "Owner Private Trip";
    const tag = ownerProfile?.tag || "OWNER";
    const dates = ownerProfile?.dates || formatDateRange();
    document.title = title;
    if (brandTitle) {
      brandTitle.innerHTML = `${escapeHtml(title)} <span class="mode-tag">${escapeHtml(tag)}</span>`;
    }
    if (brandDates) brandDates.textContent = dates;
    if (ownerBtn) {
      ownerBtn.textContent = "✓ Owner";
      ownerBtn.classList.add("is-owner");
      ownerBtn.title = `Signed in as ${currentUser?.email || "owner"}`;
    }
    if (statusEl) {
      statusEl.textContent = `Signed in as ${currentUser?.email || "owner"} (Owner access enabled).`;
    }
    if (actionBtn) {
      actionBtn.textContent = "Sign Out";
      actionBtn.className = "btn btn-danger";
    }
    if (ownerGroup) ownerGroup.hidden = false;
  } else {
    document.title = "New Mexico Winter EV Road Trip · Sample Guide";
    if (brandTitle) {
      brandTitle.innerHTML = `New Mexico Winter EV Road Trip <span class="mode-tag sample-tag">SAMPLE</span>`;
    }
    if (brandDates) {
      brandDates.textContent = showDates
        ? `${formatDateRange()} · Public Guide`
        : "5-Day Winter Loop · Sample Guide";
    }
    if (ownerBtn) {
      ownerBtn.textContent = currentUser ? "🔒 Sample" : "🔒 Login";
      ownerBtn.classList.remove("is-owner");
      ownerBtn.title = "Sign in with Google as trip owner for live vehicle telemetry & vault";
    }
    if (statusEl) {
      statusEl.textContent = currentUser
        ? `Signed in as ${currentUser.email} — Owner access is restricted. Viewing Sample Mode.`
        : "Viewing public Sample Mode (non-private data).";
    }
    if (actionBtn) {
      if (currentUser) {
        actionBtn.textContent = "Sign Out";
        actionBtn.className = "btn btn-danger";
      } else {
        actionBtn.textContent = "Continue with Google";
        actionBtn.className = "btn btn-primary";
      }
    }
    if (ownerGroup) ownerGroup.hidden = true;
  }
}

async function applyAuthState(user) {
  currentUser = user || null;
  let ownerMatch = false;
  if (currentUser?.email) {
    try {
      const digest = await sha256Hex(currentUser.email);
      ownerMatch = digest === OWNER_EMAIL_SHA256;
    } catch {
      ownerMatch = false;
    }
  }
  isOwner = ownerMatch;

  detachFirebaseListeners();
  clearCarPosition();
  clearRangeOverlay();

  if (isOwner) {
    enableAutoFollow();
    ownerProfile = null;
    applyOwnerHomeOverride(null);
    tripId = loadSavedTripId();
    tripState = loadLocalState(tripId);
    const noteEl = document.getElementById("firebaseModeNote");
    if (noteEl) {
      noteEl.textContent = `Firebase Realtime Database active at /trips/${tripId}. Owner-only authenticated sync.`;
    }
    updateSyncPill("local", "Syncing…");
    updateBrandAndAuthUI();
    renderAll();
    setTelemetryOwnerMode(true);
    attachOwnerProfileListener();
    attachTripListener();
    fetchOwnerDataViaRest(true);
    restFallbackTimer = setInterval(() => {
      if (isOwner && Date.now() - lastRealtimeTelemetryAt > 12000) {
        fetchOwnerDataViaRest(false);
      }
    }, 10000);
    if (pendingRemotePush && navigator.onLine) {
      pushToFirebase();
    }
  } else {
    ownerProfile = null;
    applyOwnerHomeOverride(null);
    tripId = SAMPLE_TRIP_ID;
    tripState = loadLocalState(SAMPLE_TRIP_ID);
    pendingRemotePush = false;
    setTelemetryOwnerMode(false);
    updateBrandAndAuthUI();
    updateSyncPill(navigator.onLine ? "local" : "offline", navigator.onLine ? "Sample" : "Offline");
    renderAll();
  }
}

function applyOwnerProfile(prof) {
  if (!prof || typeof prof !== "object") return;
  ownerProfile = prof;
  applyOwnerHomeOverride(prof.home || null);
  if (prof.tripId && typeof prof.tripId === "string" && prof.tripId !== tripId) {
    const cleaned = prof.tripId.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (cleaned) {
      tripId = cleaned;
      safeSetStorage(TRIP_ID_KEY, tripId);
      tripState = loadLocalState(tripId);
      const noteEl = document.getElementById("firebaseModeNote");
      if (noteEl) {
        noteEl.textContent = `Firebase Realtime Database active at /trips/${tripId}. Owner-only authenticated sync.`;
      }
      attachTripListener();
    }
  }
  updateBrandAndAuthUI();
  renderAll();
}

async function fetchOwnerDataViaRest(includeProfileAndTrip = false) {
  if (!isOwner || !currentUser || typeof currentUser.getIdToken !== "function") return;
  try {
    const token = await currentUser.getIdToken();
    const base = String(firebaseConfig.databaseURL || "").replace(/\/+$/, "");
    if (!base || !token) return;
    const authQ = `auth=${encodeURIComponent(token)}`;
    const reqs = [];
    if (includeProfileAndTrip) {
      reqs.push(
        fetch(`${base}/ownerProfile.json?${authQ}`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((prof) => {
            if (prof && typeof prof === "object") applyOwnerProfile(prof);
          })
          .catch(() => {})
      );
      reqs.push(
        fetch(`${base}/trips/${encodeURIComponent(tripId)}.json?${authQ}`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((remote) => {
            if (remote && typeof remote === "object") {
              const remoteTs = Number(remote.updatedAt) || 0;
              if ((tripState.updatedAt || 0) === 0 || remoteTs > (tripState.updatedAt || 0)) {
                tripState = normalizeState(remote);
                saveLocalState();
                renderAll();
              }
              updateSyncPill(
                navigator.onLine ? "synced" : "offline",
                navigator.onLine ? "Synced" : "Offline"
              );
            }
          })
          .catch(() => {})
      );
    }
    reqs.push(
      fetch(`${base}/telemetry/${encodeURIComponent(tripId)}.json?${authQ}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((remote) => {
          if (remote && typeof remote === "object") {
            handleFirebaseTelemetry(remote);
            const lbl = document.getElementById("syncStatusText")?.textContent;
            if (lbl === "Syncing…" || lbl === "Sample") {
              updateSyncPill(
                navigator.onLine ? "synced" : "offline",
                navigator.onLine ? "Synced" : "Offline"
              );
            }
          }
        })
        .catch(() => {})
    );
    await Promise.all(reqs);
  } catch {
    // Silent fallback retry on next interval
  }
}

function attachOwnerProfileListener() {
  if (!firebaseCtx || !isOwner) return;
  if (typeof ownerProfileUnsubscribe === "function") {
    ownerProfileUnsubscribe();
    ownerProfileUnsubscribe = null;
  }
  const profRef = firebaseCtx.ref(firebaseCtx.db, "ownerProfile");
  ownerProfileUnsubscribe = firebaseCtx.onValue(
    profRef,
    (snapshot) => applyOwnerProfile(snapshot.val()),
    () => {}
  );
}

async function setupSync() {
  if (!isFirebaseConfigured()) {
    updateSyncPill(
      navigator.onLine ? "local" : "offline",
      navigator.onLine ? "Sample" : "Offline"
    );
    updateBrandAndAuthUI();
    return;
  }

  firebaseCtx = await initFirebase();
  if (!firebaseCtx) {
    updateSyncPill("offline", "Offline");
    updateBrandAndAuthUI();
    return;
  }

  if (typeof firebaseCtx.getRedirectResult === "function" && firebaseCtx.auth) {
    firebaseCtx.getRedirectResult(firebaseCtx.auth).catch(() => {});
  }

  if (typeof firebaseCtx.onAuthStateChanged === "function" && firebaseCtx.auth) {
    firebaseCtx.onAuthStateChanged(firebaseCtx.auth, (user) => {
      applyAuthState(user);
    });
  } else {
    applyAuthState(null);
  }
}

function attachTripListener() {
  if (!firebaseCtx || !isOwner) return;
  if (typeof firebaseUnsubscribe === "function") {
    firebaseUnsubscribe();
    firebaseUnsubscribe = null;
  }
  if (typeof telemetryUnsubscribe === "function") {
    telemetryUnsubscribe();
    telemetryUnsubscribe = null;
  }

  const tripRef = firebaseCtx.ref(firebaseCtx.db, `trips/${tripId}`);
  firebaseUnsubscribe = firebaseCtx.onValue(
    tripRef,
    (snapshot) => {
      const remote = snapshot.val();
      if (remote && typeof remote === "object") {
        const remoteTs = Number(remote.updatedAt) || 0;
        if ((tripState.updatedAt || 0) === 0 || remoteTs > (tripState.updatedAt || 0)) {
          tripState = normalizeState(remote);
          saveLocalState();
          renderAll();
        }
      }
      updateSyncPill(
        navigator.onLine ? "synced" : "offline",
        navigator.onLine ? "Synced" : "Offline"
      );
    },
    () => {
      updateSyncPill("offline", "Offline");
    }
  );

  // Separate listener for high-frequency TeslaMate telemetry snapshots
  const telRef = firebaseCtx.ref(firebaseCtx.db, `telemetry/${tripId}`);
  telemetryUnsubscribe = firebaseCtx.onValue(
    telRef,
    (snapshot) => {
      lastRealtimeTelemetryAt = Date.now();
      handleFirebaseTelemetry(snapshot.val());
    },
    () => {}
  );
}

async function pushToFirebase() {
  if (!firebaseCtx || !isOwner) return;
  if (!navigator.onLine) {
    pendingRemotePush = true;
    updateSyncPill("offline", "Queued");
    return;
  }
  try {
    const tripRef = firebaseCtx.ref(firebaseCtx.db, `trips/${tripId}`);
    await firebaseCtx.set(tripRef, tripState);
    pendingRemotePush = false;
    updateSyncPill("synced", "Synced");
  } catch {
    pendingRemotePush = true;
    updateSyncPill("offline", "Queued");
  }
}

function commitChange() {
  tripState.updatedAt = Date.now();
  saveLocalState();
  updateProgressUI();
  renderNextStopBanner();
  updateMapState(activeTab, tripState.checks, selectedItemId, tripState.customStops);
  renderLiveCarBar();
  if (firebaseCtx && isOwner) {
    pushToFirebase();
  } else {
    updateSyncPill(
      navigator.onLine ? "local" : "offline",
      navigator.onLine ? "Sample" : "Offline"
    );
  }
}

// --- Progress & Next Stop ---
function getTabItemIds(tabId) {
  if (tabId === "preflight") {
    return PREFLIGHT_CATEGORIES.flatMap((c) => c.items.map((i) => i.id));
  }
  if (tabId === "hotels") {
    return [];
  }
  const legs = ROUTE_LEGS[tabId] || [];
  const customIds = (tripState.customStops || []).filter((s) => s.tabId === tabId).map((s) => s.id);
  return legs.flatMap((leg) => leg.waypoints.map((w) => w.id)).concat(customIds);
}

function countCompleted(ids) {
  let done = 0;
  for (const id of ids) {
    if (tripState.checks[id]) done += 1;
  }
  return done;
}

function getNextUncheckedWaypoint() {
  const ordered = [];
  for (const tabId of ["outbound", "ski", "return"]) {
    const legs = ROUTE_LEGS[tabId] || [];
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        if (wp.id === "wp-rio-grande-gorge" || wp.id === "wp-canyon-road") continue;
        ordered.push({ ...wp, tabId });
      }
    }
  }
  let lastCheckedIdx = -1;
  for (let i = 0; i < ordered.length; i++) {
    if (tripState.checks[ordered[i].id]) lastCheckedIdx = i;
  }
  for (let i = lastCheckedIdx + 1; i < ordered.length; i++) {
    if (!tripState.checks[ordered[i].id]) return ordered[i];
  }
  return ordered.find((w) => !tripState.checks[w.id]) || null;
}

function renderNextStopBanner() {
  const el = document.getElementById("nextStopBanner");
  if (!el) return;
  const next = getNextUncheckedWaypoint();
  if (!next) {
    el.innerHTML = `
      <div class="next-stop-meta">
        <div class="next-stop-kicker">Mission Complete</div>
        <div class="next-stop-title">All route waypoints checked off</div>
        <div class="next-stop-sub">Welcome home to Austin!</div>
      </div>
    `;
    return;
  }

  const etas = computeLegEtas(tripState.departures);
  const metaParts = [next.power];
  if (typeof next.fromMi === "number") {
    metaParts.push(`← ${next.fromMi} mi${next.fromLabel ? ` (${next.fromLabel})` : ""}`);
  }
  if (typeof next.toMi === "number") {
    metaParts.push(`${next.toMi} mi →${next.toLabel ? ` ${next.toLabel}` : ""}`);
  }
  if (next.targetSoc) metaParts.push(`Target ${next.targetSoc}`);
  if (etas[next.id]) metaParts.push(`ETA ${etas[next.id]}`);
  const live = getLiveTelemetry();
  if (live && typeof live.lat === "number" && typeof next.lat === "number") {
    metaParts.push(`${milesBetween(live.lat, live.lng, next.lat, next.lng).toFixed(1)} mi away`);
  }

  el.innerHTML = `
    <div class="next-stop-meta">
      <div class="next-stop-kicker">Next Stop</div>
      <div class="next-stop-title">${escapeHtml(next.name)}</div>
      <div class="next-stop-sub">${escapeHtml(metaParts.join(" · "))}</div>
    </div>
    <div class="next-stop-actions">
      <button type="button" class="mini-btn mini-btn-primary" data-focus-wp="${escapeHtml(next.id)}" data-focus-tab="${escapeHtml(next.tabId)}">Map</button>
      ${
        next.address
          ? `<button type="button" class="mini-btn" data-copy-address="${escapeHtml(next.address)}">Copy</button>`
          : ""
      }
    </div>
  `;
}

function updateProgressUI() {
  let totalAll = 0;
  let doneAll = 0;

  for (const tab of TABS) {
    if (tab.isReference) continue;
    const ids = getTabItemIds(tab.id);
    const done = countCompleted(ids);
    totalAll += ids.length;
    doneAll += done;

    const badge = document.querySelector(`[data-tab-count="${tab.id}"]`);
    if (badge) {
      badge.textContent = `${done}/${ids.length}`;
    }
  }

  const pct = totalAll > 0 ? Math.round((doneAll / totalAll) * 100) : 0;
  const label = document.getElementById("overallProgressLabel");
  const fill = document.getElementById("overallProgressFill");
  if (label) label.textContent = `${doneAll} / ${totalAll} (${pct}%)`;
  if (fill) fill.style.width = `${pct}%`;

  document.querySelectorAll("[data-section-ids]").forEach((el) => {
    const ids = el.dataset.sectionIds.split(",").filter(Boolean);
    el.textContent = `${countCompleted(ids)} / ${ids.length}`;
  });
}

// --- Rendering ---
function publicSafeText(str) {
  return String(str ?? "");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderTabs() {
  const bar = document.getElementById("tabBar");
  if (!bar) return;
  bar.innerHTML = TABS.map((tab) => {
    const activeCls = tab.id === activeTab ? " active" : "";
    let countHtml = "";
    if (tab.isReference) {
      const hotelCount = HOTEL_GROUPS.reduce((sum, g) => sum + g.hotels.length, 0);
      countHtml = `<span class="tab-count">${hotelCount} EV</span>`;
    } else {
      const ids = getTabItemIds(tab.id);
      const done = countCompleted(ids);
      countHtml = `<span class="tab-count" data-tab-count="${tab.id}">${done}/${ids.length}</span>`;
    }
    return `
      <button type="button" class="tab-btn${activeCls}" data-tab="${tab.id}" aria-selected="${tab.id === activeTab}">
        <span>${escapeHtml(tab.shortLabel)}</span>
        ${countHtml}
      </button>
    `;
  }).join("");
}

function renderPreflight() {
  return PREFLIGHT_CATEGORIES.map((cat) => {
    const ids = cat.items.map((i) => i.id);
    const done = countCompleted(ids);
    const itemsHtml = cat.items
      .map((item) => {
        const checked = Boolean(tripState.checks[item.id]);
        const doneCls = checked ? " done" : "";
        const warnCls = item.warning ? " warning-item" : "";
        return `
          <article class="check-card${doneCls}${warnCls}" data-card-id="${item.id}">
            <label class="check-row">
              <input class="check-input" type="checkbox" data-check-id="${item.id}" ${checked ? "checked" : ""} />
              <div class="check-body">
                <p class="check-title">${escapeHtml(publicSafeText(item.title))}</p>
                <p class="check-detail">${escapeHtml(publicSafeText(item.detail))}</p>
              </div>
            </label>
          </article>
        `;
      })
      .join("");

    return `
      <section class="section-card">
        <div class="section-header">
          <div class="section-header-top">
            <div>
              <h2 class="section-title">${escapeHtml(cat.title)}</h2>
              <p class="section-route">${escapeHtml(cat.subtitle)}</p>
            </div>
            <span class="section-counter" data-section-ids="${ids.join(",")}">${done} / ${ids.length}</span>
          </div>
        </div>
        <div class="card-list">${itemsHtml}</div>
      </section>
    `;
  }).join("");
}

function chargeFlagPill(tier, label) {
  if (!label) return "";
  const cls = tier === "full" ? "100" : tier === "climb90" ? "90" : "80";
  return `<span class="pill pill-charge-${cls}">${escapeHtml(label)}</span>`;
}

function renderCustomStopCard(stop) {
  const checked = Boolean(tripState.checks[stop.id]);
  const selCls = selectedItemId === stop.id ? " selected" : "";
  const km = DETOUR_KIND_META[stop.kind] || DETOUR_KIND_META.detour;
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    stop.address || stop.name
  )}`;
  const extraPill =
    typeof stop.extraMi === "number" && stop.extraMi > 0
      ? `<span class="pill">+${stop.extraMi} mi${stop.extraMin ? ` (+${stop.extraMin}m)` : ""}</span>`
      : "";
  return `
    <article class="wp-card is-detour${checked ? " done" : ""}${selCls}" data-card-id="${escapeHtml(stop.id)}">
      <div class="wp-header">
        <label class="check-row" style="flex:1;">
          <input class="check-input" type="checkbox" data-check-id="${escapeHtml(stop.id)}" ${checked ? "checked" : ""} />
          <div class="check-body">
            <p class="check-title">${km.icon} ${escapeHtml(stop.name)}</p>
            <div class="wp-meta">
              <span class="pill pill-detour">DETOUR</span>
              <span class="pill">${escapeHtml(km.short)}</span>
              ${chargeFlagPill(stop.chargeTier, stop.chargeFlag)}
              ${extraPill}
            </div>
            ${stop.address ? `<p class="wp-addr">${escapeHtml(stop.address)}</p>` : ""}
            ${stop.notes ? `<p class="check-detail">${escapeHtml(stop.notes)}</p>` : ""}
          </div>
        </label>
      </div>
      <div class="wp-actions" style="margin-top:8px;">
        <button type="button" class="act-btn act-btn-primary" data-focus-custom="${escapeHtml(stop.id)}">Map</button>
        ${stop.address ? `<button type="button" class="act-btn" data-copy-address="${escapeHtml(stop.address)}">Copy</button>` : ""}
        <a class="act-btn" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
        <button type="button" class="act-btn act-btn-danger" data-remove-custom="${escapeHtml(stop.id)}">Remove</button>
      </div>
    </article>
  `;
}

function renderRouteTab(tabId) {
  const legs = ROUTE_LEGS[tabId] || [];
  const etas = computeLegEtas(tripState.departures);
  const tabCustom = (tripState.customStops || []).filter((s) => s.tabId === tabId);
  const renderedCustomIds = new Set();

  const skiQuickBar =
    tabId === "ski"
      ? `<div class="ski-quick-bar">
          <div class="ski-quick-text">
            <strong>⛷️ Ski Santa Fe · Rentals, Pricing &amp; Gear</strong>
            <span>Open Dec 25 · 9 AM–4 PM · No local clothing rentals</span>
          </div>
          <div class="ski-quick-actions">
            <button type="button" class="act-btn act-btn-primary" data-open-ski-guide>Ski Guide</button>
            <button type="button" class="act-btn ski-grok-btn" data-copy-grok-brief>🤖 Copy for Grok</button>
          </div>
        </div>`
      : "";

  return skiQuickBar + legs
    .map((leg, legIdx) => {
      const legWpIds = leg.waypoints.map((w) => w.id);
      const legCustomIds = tabCustom
        .filter((s) => legWpIds.includes(s.afterWpId))
        .map((s) => s.id);
      const ids = legWpIds.concat(legCustomIds);
      const done = countCompleted(ids);
      const wpHtml = leg.waypoints
        .map((wp) => {
          const checked = Boolean(tripState.checks[wp.id]);
          const selCls = selectedItemId === wp.id ? " selected" : "";
          const wpData = tripState.waypoints[wp.id] || {};
          const arrVal =
            wpData.arrivalSoc !== undefined && wpData.arrivalSoc !== ""
              ? wpData.arrivalSoc
              : "";
          const depVal =
            wpData.departureSoc !== undefined && wpData.departureSoc !== ""
              ? wpData.departureSoc
              : "";
          const notesVal = wpData.notes || "";
          const ratingVal = Number(wpData.rating) || 0;
          const memoryVal = wpData.memory || "";
          const hasMemory = ratingVal > 0 || memoryVal.trim() !== "";
          const isMemOpen = openMemoryIds.has(wp.id) || hasMemory;
          const lowSoc = arrVal !== "" && Number(arrVal) < 15;

          const badgeCls =
            wp.badgeType === "mandatory"
              ? "pill-mandatory"
              : wp.badgeType === "optional"
              ? "pill-optional"
              : "";

          const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
            wp.mapQuery || wp.address || wp.name
          )}`;

          const fromHtml =
            typeof wp.fromMi === "number"
              ? `<div class="dist-col"><span class="dist-k">FROM</span><strong class="dist-v">← ${wp.fromMi} mi</strong><span class="dist-lbl">${escapeHtml(wp.fromLabel || "")}</span></div>`
              : `<div class="dist-col"><span class="dist-k">START</span><strong class="dist-v">0 mi</strong><span class="dist-lbl">Leg Origin</span></div>`;

          const showSkip =
            typeof wp.fromMi === "number" &&
            typeof wp.toMi === "number" &&
            (wp.kind === "supercharger" || wp.kind === "scenic");
          const skipSpan = showSkip
            ? typeof wp.skipMi === "number"
              ? wp.skipMi
              : wp.fromMi + wp.toMi
            : null;
          const skipCls =
            skipSpan === null
              ? ""
              : skipSpan <= 135
              ? "skip-ok"
              : skipSpan <= 155
              ? "skip-tight"
              : "skip-no";
          const skipHint =
            skipSpan === null
              ? ""
              : skipSpan <= 135
              ? "OK if high SoC"
              : skipSpan <= 155
              ? "95–100% only"
              : "Do NOT skip";

          const midHtml =
            skipSpan !== null
              ? `<div class="dist-col dist-mid ${skipCls}"><span class="dist-k">IF SKIPPED</span><strong class="dist-v">${skipSpan} mi</strong><span class="dist-lbl">${skipHint}</span></div>`
              : `<div class="dist-col dist-mid"><span class="dist-k">LEG PROGRESS</span><strong class="dist-v">${wp.cumMi} / ${wp.legTotalMi}</strong><span class="dist-lbl">${Math.max(0, wp.legTotalMi - wp.cumMi)} mi left</span></div>`;

          const toHtml =
            typeof wp.toMi === "number"
              ? `<div class="dist-col dist-r"><span class="dist-k">TO NEXT</span><strong class="dist-v">${wp.toMi} mi →</strong><span class="dist-lbl">${escapeHtml(wp.toLabel || "")}</span></div>`
              : `<div class="dist-col dist-r"><span class="dist-k">END</span><strong class="dist-v">${wp.cumMi} mi</strong><span class="dist-lbl">Leg Complete</span></div>`;

          const starsHtml = [1, 2, 3, 4, 5]
            .map(
              (n) =>
                `<button type="button" class="star-btn${n <= ratingVal ? " active" : ""}" data-star-wp="${escapeHtml(wp.id)}" data-star-val="${n}" aria-label="Rate ${n} stars">★</button>`
            )
            .join("");

          return `
            <article class="wp-card${checked ? " done" : ""}${selCls}" data-card-id="${wp.id}">
              <div class="wp-header">
                <label class="check-row" style="flex:1;">
                  <input class="check-input" type="checkbox" data-check-id="${wp.id}" ${checked ? "checked" : ""} />
                  <div class="check-body">
                    <p class="check-title">${escapeHtml(wp.name)}</p>
                    <div class="wp-meta">
                      <span class="pill pill-power">${escapeHtml(wp.power)}</span>
                      <span class="pill">${escapeHtml(wp.distance)}</span>
                      ${wp.targetSoc ? `<span class="pill pill-soc">Target ${escapeHtml(wp.targetSoc)}</span>` : ""}
                      ${chargeFlagPill(wp.chargeTier, wp.chargeFlag)}
                      ${etas[wp.id] ? `<span class="pill eta-pill">ETA ${escapeHtml(etas[wp.id])}</span>` : ""}
                      ${typeof wp.elevFt === "number" ? `<span class="pill">${wp.elevFt.toLocaleString()} ft</span>` : ""}
                      ${wp.badge ? `<span class="pill ${badgeCls}">${escapeHtml(wp.badge)}</span>` : ""}
                    </div>
                    ${wp.address ? `<p class="wp-addr">${escapeHtml(wp.address)}</p>` : ""}
                    <p class="check-detail">${escapeHtml(publicSafeText(wp.notes))}</p>
                    ${wp.localTip ? `<p class="wp-tip">🍽️ ${escapeHtml(publicSafeText(wp.localTip))}</p>` : ""}
                  </div>
                </label>
              </div>
              <div class="wp-dist-bar">
                ${fromHtml}
                ${midHtml}
                ${toHtml}
              </div>
              <div class="wp-controls">
                <div class="field-group">
                  <label class="field-label" for="arr-${wp.id}">
                    <span>Arrival SoC %</span>
                    ${lowSoc ? `<span class="low-soc-warn">&lt;15%</span>` : ""}
                  </label>
                  <input
                    id="arr-${wp.id}"
                    class="field-input${lowSoc ? " low-soc" : ""}"
                    type="number"
                    inputmode="numeric"
                    min="0"
                    max="100"
                    placeholder="e.g. 22"
                    value="${escapeHtml(arrVal)}"
                    data-wp-id="${wp.id}"
                    data-wp-field="arrivalSoc"
                  />
                </div>
                <div class="field-group">
                  <label class="field-label" for="dep-${wp.id}">Departure SoC %</label>
                  <input
                    id="dep-${wp.id}"
                    class="field-input"
                    type="number"
                    inputmode="numeric"
                    min="0"
                    max="100"
                    placeholder="e.g. 85"
                    value="${escapeHtml(depVal)}"
                    data-wp-id="${wp.id}"
                    data-wp-field="departureSoc"
                  />
                </div>
                <div class="field-group full-span">
                  <label class="field-label" for="note-${wp.id}">Stop Notes</label>
                  <input
                    id="note-${wp.id}"
                    class="field-input"
                    type="text"
                    placeholder="Charge time, stalls, weather..."
                    value="${escapeHtml(notesVal)}"
                    data-wp-id="${wp.id}"
                    data-wp-field="notes"
                  />
                </div>
                <div class="wp-actions">
                  <button type="button" class="act-btn act-btn-primary" data-focus-wp="${escapeHtml(wp.id)}">Map</button>
                  ${
                    wp.address
                      ? `<button type="button" class="act-btn" data-copy-address="${escapeHtml(wp.address)}">Copy</button>`
                      : ""
                  }
                  <button type="button" class="act-btn${hasMemory ? " has-mem" : ""}" data-toggle-mem="${escapeHtml(wp.id)}">★ Memory</button>
                  <a class="act-btn" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
                </div>
              </div>
              <div class="wp-memory-box${isMemOpen ? " open" : ""}" data-mem-box="${escapeHtml(wp.id)}">
                <div class="star-row">
                  <span class="field-label">Family Rating</span>
                  <div class="stars-group">${starsHtml}</div>
                </div>
                <input
                  class="field-input"
                  type="text"
                  placeholder="Best moment, quote, food highlight..."
                  value="${escapeHtml(memoryVal)}"
                  data-wp-id="${wp.id}"
                  data-wp-field="memory"
                />
              </div>
            </article>
          ` +
            tabCustom
              .filter((s) => s.afterWpId === wp.id)
              .map((s) => {
                renderedCustomIds.add(s.id);
                return renderCustomStopCard(s);
              })
              .join("");
        })
        .join("");

      const leftoverHtml =
        legIdx === legs.length - 1
          ? tabCustom
              .filter((s) => !renderedCustomIds.has(s.id))
              .map((s) => renderCustomStopCard(s))
              .join("")
          : "";

      return `
        <section class="section-card">
          <div class="section-header">
            <div class="section-header-top">
              <div>
                <h2 class="section-title">${escapeHtml(formatLegTitle(leg))}</h2>
                <p class="section-route">${escapeHtml(publicSafeText(leg.route))}</p>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                <button type="button" class="mini-detour-btn" data-open-detour="${escapeHtml(tabId)}">+ Detour</button>
                <span class="section-counter" data-section-ids="${ids.join(",")}">${done} / ${ids.length}</span>
              </div>
            </div>
            <p class="section-summary">${escapeHtml(publicSafeText(leg.summary))}</p>
          </div>
          <div class="card-list">${wpHtml}${leftoverHtml}</div>
        </section>
      `;
    })
    .join("");
}

function renderHotels() {
  return HOTEL_GROUPS.map((group) => {
    const cardsHtml = group.hotels
      .map((hotel) => {
        const selCls = selectedItemId === hotel.id ? " selected" : "";
        const recCls = hotel.recommended ? " recommended" : "";
        const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
          hotel.mapQuery || hotel.address || hotel.name
        )}`;
        return `
          <article class="hotel-card${recCls}${selCls}" data-card-id="${hotel.id}">
            <div class="check-body">
              <p class="check-title">${escapeHtml(hotel.name)}</p>
              <div class="wp-meta">
                <span class="pill pill-soc">${escapeHtml(hotel.rate)}</span>
                <span class="pill pill-rec">${escapeHtml(hotel.evBadge)}</span>
                ${hotel.recommended ? `<span class="pill pill-power">Top Pick</span>` : ""}
              </div>
              <p class="wp-addr">${escapeHtml(hotel.address)}</p>
              <p class="check-detail">${escapeHtml(hotel.notes)}</p>
            </div>
            <div class="hotel-actions">
              <button type="button" class="act-btn act-btn-primary" data-focus-hotel="${escapeHtml(hotel.id)}">Show on Map</button>
              <button type="button" class="act-btn" data-copy-address="${escapeHtml(hotel.address)}">Copy Addr</button>
              <a class="act-btn" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
            </div>
          </article>
        `;
      })
      .join("");

    return `
      <section class="section-card">
        <div class="section-header">
          <h2 class="section-title">${escapeHtml(formatHotelHeader(group.title))}</h2>
          <p class="section-summary">${escapeHtml(formatHotelHeader(group.subtitle))}</p>
        </div>
        <div class="card-list">${cardsHtml}</div>
      </section>
    `;
  }).join("");
}

function renderContent() {
  const container = document.getElementById("tabContent");
  if (!container) return;
  if (activeTab === "preflight") {
    container.innerHTML = renderPreflight();
  } else if (activeTab === "hotels") {
    container.innerHTML = renderHotels();
  } else {
    container.innerHTML = renderRouteTab(activeTab);
  }
}

function renderAll() {
  renderTabs();
  renderContent();
  updateProgressUI();
  renderNextStopBanner();
  updateMapState(activeTab, tripState.checks, selectedItemId, tripState.customStops);
  renderLiveCarBar();
}

// --- Feature Modal Controller ---
function openFeatureModal(title, renderFn) {
  const modal = document.getElementById("featureModal");
  const titleEl = document.getElementById("featureModalTitle");
  const bodyEl = document.getElementById("featureModalBody");
  if (!modal || !titleEl || !bodyEl) return;
  titleEl.textContent = title;
  renderFn(bodyEl);
  modal.classList.add("open");
}

function closeFeatureModal() {
  document.getElementById("featureModal")?.classList.remove("open");
}

function openLoginModal() {
  const modal = document.getElementById("loginModal");
  const errEl = document.getElementById("authErrorMsg");
  if (errEl) {
    errEl.hidden = true;
    errEl.textContent = "";
  }
  modal?.classList.add("open");
}

function closeLoginModal() {
  document.getElementById("loginModal")?.classList.remove("open");
}

// --- Event Listeners ---
function bindEvents() {
  const tabBar = document.getElementById("tabBar");
  tabBar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tab]");
    if (!btn) return;
    activeTab = btn.dataset.tab;
    selectedItemId = null;
    renderAll();
    const scroller = document.querySelector(".pane-scroll");
    if (scroller && window.innerWidth >= 960) {
      scroller.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  // Owner login / account controls (Google Single Sign-On)
  document.getElementById("ownerAuthBtn")?.addEventListener("click", () => {
    if (isOwner) {
      document.getElementById("openSettingsBtn")?.click();
    } else {
      openLoginModal();
    }
  });
  document.getElementById("closeLoginBtn")?.addEventListener("click", closeLoginModal);
  document.getElementById("loginModal")?.addEventListener("click", (e) => {
    if (e.target.id === "loginModal") closeLoginModal();
  });
  document.getElementById("googleSignInBtn")?.addEventListener("click", async () => {
    const errEl = document.getElementById("authErrorMsg");
    const btn = document.getElementById("googleSignInBtn");
    const lbl = document.getElementById("googleSignInLabel");
    if (!firebaseCtx || !firebaseCtx.auth || !firebaseCtx.GoogleAuthProvider) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = "Google Sign-In is unavailable offline. Please check your connection.";
      }
      return;
    }
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = "";
    }
    if (btn) btn.disabled = true;
    if (lbl) lbl.textContent = "Opening Google…";
    const provider = new firebaseCtx.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    try {
      const cred = await firebaseCtx.signInWithPopup(firebaseCtx.auth, provider);
      closeLoginModal();
      const digest = await sha256Hex(cred?.user?.email || "");
      if (digest === OWNER_EMAIL_SHA256) {
        showToast("Owner access unlocked — live sync active");
      } else {
        showToast("Signed in — Sample Mode active (non-owner account)");
      }
    } catch (err) {
      const code = err?.code || "";
      if (
        code === "auth/popup-blocked" ||
        code === "auth/operation-not-supported-in-this-environment"
      ) {
        try {
          if (lbl) lbl.textContent = "Redirecting to Google…";
          await firebaseCtx.signInWithRedirect(firebaseCtx.auth, provider);
          return;
        } catch (redirErr) {
          if (errEl) {
            errEl.hidden = false;
            errEl.textContent = `Google Sign-In failed (${redirErr?.code || "redirect error"}).`;
          }
        }
      } else if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        // User closed popup silently
      } else if (code === "auth/operation-not-allowed" || code === "auth/configuration-not-found") {
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = "Google Sign-In is not enabled yet in Firebase Console.";
        }
      } else {
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = `Google Sign-In failed (${code || "unknown error"}).`;
        }
      }
    } finally {
      if (btn) btn.disabled = false;
      if (lbl) lbl.textContent = "Continue with Google";
    }
  });
  document.getElementById("settingsAuthActionBtn")?.addEventListener("click", async () => {
    const settingsModal = document.getElementById("settingsModal");
    if (currentUser && firebaseCtx?.auth && firebaseCtx?.signOut) {
      try {
        await firebaseCtx.signOut(firebaseCtx.auth);
        settingsModal?.classList.remove("open");
        showToast("Signed out — Sample Mode active");
      } catch {
        showToast("Could not sign out");
      }
    } else {
      settingsModal?.classList.remove("open");
      openLoginModal();
    }
  });

  // Co-Pilot feature buttons
  document.getElementById("openCalcBtn").addEventListener("click", () => {
    openFeatureModal("Smart SoC & Live ETA", (body) =>
      renderSocEtaModal(
        body,
        tripState,
        (legId, depTime) => {
          if (!tripState.departures) tripState.departures = {};
          tripState.departures[legId] = depTime;
          commitChange();
          renderAll();
          showToast(isOwner ? "Live ETAs saved to waypoint cards" : "ETAs saved locally (Sample Mode)");
        },
        { isOwner, showDates: canShowDates(), ownerProfile, formatTripDay }
      )
    );
  });

  const openDetourPlanner = (tabHint) => {
    const defTab = ["outbound", "ski", "return"].includes(tabHint)
      ? tabHint
      : ["outbound", "ski", "return"].includes(activeTab)
      ? activeTab
      : "outbound";
    openFeatureModal("Add Detour / Saved Stop", (body) =>
      renderDetourModal(body, {
        defaultTab: defTab,
        customStops: tripState.customStops || [],
        isOwner,
        onAddStop: (stopObj) => {
          if (!Array.isArray(tripState.customStops)) tripState.customStops = [];
          tripState.customStops.push(stopObj);
          selectedItemId = stopObj.id;
          activeTab = stopObj.tabId;
          commitChange();
          renderAll();
          closeFeatureModal();
          focusCustomStop(stopObj.id);
          showToast(`Detour saved: ${stopObj.name}`);
        },
        onDeleteStop: (stopId) => {
          tripState.customStops = (tripState.customStops || []).filter((s) => s.id !== stopId);
          delete tripState.checks[stopId];
          commitChange();
          renderAll();
          showToast("Detour removed");
          openDetourPlanner(defTab);
        },
        onFocusStop: (stopId) => {
          const st = (tripState.customStops || []).find((s) => s.id === stopId);
          if (!st) return;
          selectedItemId = stopId;
          activeTab = st.tabId;
          closeFeatureModal();
          renderAll();
          focusCustomStop(stopId);
        },
      })
    );
  };
  document.getElementById("openDetourBtn")?.addEventListener("click", () => openDetourPlanner());

  const openVault = () =>
    openFeatureModal(isOwner ? "Vault & Offline SOS" : "Emergency SOS & Vault (Locked)", (body) =>
      renderVaultSosModal(
        body,
        tripState,
        (key, val) => {
          if (!isOwner) return;
          if (!tripState.vault) tripState.vault = {};
          tripState.vault[key] = val;
          commitChange();
        },
        { isOwner }
      )
    );
  document.getElementById("openVaultBtn").addEventListener("click", openVault);
  document.getElementById("sosTopBtn").addEventListener("click", openVault);

  document.getElementById("openBingoBtn").addEventListener("click", () => {
    openFeatureModal("Family Road-Trip Bingo", (body) =>
      renderBingoModal(body, tripState, (id) => {
        if (!tripState.bingo) tripState.bingo = {};
        const countLines = (obj) => {
          const g = BINGO_ITEMS.map((item) => Boolean(obj[item.id]));
          const lines = [
            [0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [12, 13, 14, 15],
            [0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15],
            [0, 5, 10, 15], [3, 6, 9, 12],
          ];
          return lines.filter((line) => line.every((idx) => g[idx])).length;
        };
        const prevLines = countLines(tripState.bingo);
        const nextVal = !tripState.bingo[id];
        tripState.bingo[id] = nextVal;
        commitChange();
        if (nextVal) {
          const newLines = countLines(tripState.bingo);
          if (newLines > prevLines) {
            launchConfetti({ intensity: "big" });
            showToast(`🎉 BINGO! (${newLines} line${newLines === 1 ? "" : "s"}!)`);
          } else {
            launchConfetti({ intensity: "normal" });
          }
        }
      })
    );
  });

  document.getElementById("openWrappedBtn").addEventListener("click", () => {
    openFeatureModal(isOwner ? "Trip Wrapped" : "Sample Trip Wrapped", (body) =>
      renderWrappedModal(body, tripState, {
        isOwner,
        showDates: canShowDates(),
        ownerProfile,
        dateRange: formatDateRange(),
      })
    );
  });

  document.getElementById("closeFeatureBtn").addEventListener("click", closeFeatureModal);
  document.getElementById("featureModal").addEventListener("click", (e) => {
    if (e.target.id === "featureModal") closeFeatureModal();
  });

  // Delegated actions across entire document
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-open-login]")) {
      closeFeatureModal();
      openLoginModal();
      return;
    }

    const detourTrigger = e.target.closest("[data-open-detour]");
    if (detourTrigger) {
      openDetourPlanner(detourTrigger.getAttribute("data-open-detour"));
      return;
    }

    const focusCustomBtn = e.target.closest("[data-focus-custom]");
    if (focusCustomBtn) {
      const stopId = focusCustomBtn.getAttribute("data-focus-custom");
      selectedItemId = stopId;
      document.querySelectorAll(".selected").forEach((el) => el.classList.remove("selected"));
      const card = document.querySelector(`[data-card-id="${stopId}"]`);
      if (card) card.classList.add("selected");
      focusCustomStop(stopId);
      if (window.innerWidth < 960 && mobileMapState === "collapsed") {
        setMobileMapState("normal");
      }
      return;
    }

    const removeCustomBtn = e.target.closest("[data-remove-custom]");
    if (removeCustomBtn) {
      const stopId = removeCustomBtn.getAttribute("data-remove-custom");
      tripState.customStops = (tripState.customStops || []).filter((s) => s.id !== stopId);
      delete tripState.checks[stopId];
      commitChange();
      renderAll();
      showToast("Detour removed");
      return;
    }

    if (e.target.closest("#wxRefreshBtn")) {
      initWeatherStrip(true);
      showToast("Refreshing live weather…");
      return;
    }

    const copyBtn = e.target.closest("[data-copy-address]");
    if (copyBtn) {
      const addr = copyBtn.getAttribute("data-copy-address");
      if (addr) copyText(addr, `Copied: ${addr}`);
      return;
    }

    const copyGrokTripBrief = () => {
      const brief = buildGrokTripBrief({ tripState, isOwner, ownerProfile });
      copyText(brief, "Copied trip & ski brief for Tesla Grok — paste in Grok app!");
    };

    if (e.target.closest("[data-copy-grok-brief]")) {
      copyGrokTripBrief();
      return;
    }

    if (e.target.closest("[data-open-ski-guide]")) {
      openFeatureModal("Ski Santa Fe · Guide, Rentals & Lessons", (body) =>
        renderSkiGuideModal(body, { isOwner, onCopyForGrok: copyGrokTripBrief })
      );
      return;
    }

    const addZoneBtn = e.target.closest("[data-add-zone-sc]");
    if (addZoneBtn) {
      const scId = addZoneBtn.getAttribute("data-add-zone-sc");
      const sc = getZoneChargerById(scId);
      if (!sc) return;
      if (!Array.isArray(tripState.customStops)) tripState.customStops = [];
      const existing = tripState.customStops.find(
        (s) => s.id === `cs-${sc.id}` || (typeof s.lat === "number" && milesBetween(s.lat, s.lng, sc.lat, sc.lng) < 0.2)
      );
      if (existing) {
        selectedItemId = existing.id;
        activeTab = existing.tabId;
        renderAll();
        focusCustomStop(existing.id);
        showToast("Supercharger already in your plan");
        return;
      }
      const ctx = getLastRangeContext();
      const ordered = buildOrderedPlanStops(tripState.customStops);
      const destEntry = ctx?.dest ? ordered.find((s) => s.id === ctx.dest.id) : null;
      const tabId =
        destEntry?.tabId ||
        (["outbound", "ski", "return"].includes(activeTab) ? activeTab : "outbound");
      const tabWaypoints = ordered.filter((s) => s.tabId === tabId && !s.isCustom);
      const originLat = ctx?.live?.lat;
      const originLng = ctx?.live?.lng;
      let afterWpId = tabWaypoints[0]?.id || "wp-depart-austin";
      if (typeof originLat === "number" && typeof originLng === "number") {
        for (const wp of tabWaypoints) {
          if (milesBetween(originLat, originLng, wp.lat, wp.lng) < sc.estDriveMi) {
            afterWpId = wp.id;
          }
        }
      }
      const stopObj = {
        id: `cs-${sc.id}`,
        name: `${sc.name} Supercharger`,
        address: sc.address,
        lat: sc.lat,
        lng: sc.lng,
        tabId,
        afterWpId,
        kind: "charger",
        notes: `${sc.kw} kW · ${sc.stalls} stalls · Added from 10–20% range finder`,
        extraMi: sc.detourMi,
        extraMin: Math.max(2, Math.round(sc.detourMi * 1.4)),
        createdAt: Date.now(),
      };
      // Insert right before the first custom stop in the same slot farther than this charger
      let insertIdx = tripState.customStops.length;
      if (typeof originLat === "number" && typeof originLng === "number") {
        for (let i = 0; i < tripState.customStops.length; i++) {
          const st = tripState.customStops[i];
          if (
            st.tabId === tabId &&
            st.afterWpId === afterWpId &&
            typeof st.lat === "number" &&
            typeof st.lng === "number" &&
            milesBetween(originLat, originLng, st.lat, st.lng) > sc.estDriveMi
          ) {
            insertIdx = i;
            break;
          }
        }
      }
      tripState.customStops.splice(insertIdx, 0, stopObj);
      selectedItemId = stopObj.id;
      activeTab = tabId;
      commitChange();
      renderAll();
      focusCustomStop(stopObj.id);
      showToast(`Added ${sc.name} Supercharger to plan`);
      return;
    }

    const focusZoneRow = e.target.closest("[data-focus-zone-sc]");
    if (focusZoneRow) {
      const scId = focusZoneRow.getAttribute("data-focus-zone-sc");
      if (scId) focusZoneCharger(scId);
      return;
    }

    const memToggle = e.target.closest("[data-toggle-mem]");
    if (memToggle) {
      const id = memToggle.getAttribute("data-toggle-mem");
      if (openMemoryIds.has(id)) openMemoryIds.delete(id);
      else openMemoryIds.add(id);
      const box = document.querySelector(`[data-mem-box="${id}"]`);
      if (box) box.classList.toggle("open", openMemoryIds.has(id));
      return;
    }

    const starBtn = e.target.closest("[data-star-wp]");
    if (starBtn) {
      const wpId = starBtn.getAttribute("data-star-wp");
      const val = Number(starBtn.getAttribute("data-star-val")) || 0;
      if (!tripState.waypoints[wpId]) tripState.waypoints[wpId] = {};
      tripState.waypoints[wpId].rating = val;
      openMemoryIds.add(wpId);
      const row = starBtn.parentElement;
      if (row) {
        row.querySelectorAll(".star-btn").forEach((b) => {
          b.classList.toggle("active", Number(b.getAttribute("data-star-val")) <= val);
        });
      }
      commitChange();
      showToast(`Rated ${val} ★`);
      return;
    }

    const wpFocusBtn = e.target.closest("[data-focus-wp]");
    if (wpFocusBtn) {
      const wpId = wpFocusBtn.getAttribute("data-focus-wp");
      const targetTab = wpFocusBtn.getAttribute("data-focus-tab");
      selectedItemId = wpId;
      if (targetTab && targetTab !== activeTab) {
        activeTab = targetTab;
        renderAll();
      } else {
        document.querySelectorAll(".selected").forEach((el) => el.classList.remove("selected"));
        const card = document.querySelector(`[data-card-id="${wpId}"]`);
        if (card) card.classList.add("selected");
      }
      focusWaypoint(wpId);
      if (window.innerWidth < 960 && mobileMapState === "collapsed") {
        setMobileMapState("normal");
      }
      return;
    }

    const hotelFocusBtn = e.target.closest("[data-focus-hotel]");
    if (hotelFocusBtn) {
      const hotelId = hotelFocusBtn.getAttribute("data-focus-hotel");
      selectedItemId = hotelId;
      document.querySelectorAll(".selected").forEach((el) => el.classList.remove("selected"));
      const card = document.querySelector(`[data-card-id="${hotelId}"]`);
      if (card) card.classList.add("selected");
      focusHotel(hotelId);
      document.getElementById("hotelsLayerBtn")?.classList.add("active");
      if (window.innerWidth < 960 && mobileMapState === "collapsed") {
        setMobileMapState("normal");
      }
    }
  });

  const content = document.getElementById("tabContent");
  content.addEventListener("change", (e) => {
    const check = e.target.closest("[data-check-id]");
    if (check) {
      const id = check.dataset.checkId;
      tripState.checks[id] = check.checked;
      const card = check.closest("[data-card-id]");
      if (card) card.classList.toggle("done", check.checked);
      commitChange();

      if (check.checked) {
        const rect = check.getBoundingClientRect();
        const ox = rect.left + rect.width / 2;
        const oy = rect.top + rect.height / 2;

        if (card) {
          card.classList.remove("just-checked");
          void card.offsetWidth;
          card.classList.add("just-checked");
          setTimeout(() => card.classList.remove("just-checked"), 560);
        }

        // Detect section completion & 100% trip completion milestones
        let allTotal = 0;
        let allDone = 0;
        for (const tab of TABS) {
          if (tab.isReference) continue;
          const ids = getTabItemIds(tab.id);
          allTotal += ids.length;
          allDone += countCompleted(ids);
        }

        const section = check.closest(".section-card");
        const counterEl = section?.querySelector("[data-section-ids]");
        const secIds = counterEl
          ? counterEl.dataset.sectionIds.split(",").filter(Boolean)
          : [];
        const sectionComplete =
          secIds.length > 0 && countCompleted(secIds) === secIds.length;

        if (allTotal > 0 && allDone === allTotal) {
          launchConfetti({ intensity: "big" });
          showToast("🏆 100% Trip Complete! Amazing job!");
        } else if (sectionComplete) {
          launchConfetti({ x: ox, y: oy, intensity: "big" });
          showToast("🎉 Section complete!");
        } else {
          launchConfetti({ x: ox, y: oy, intensity: "normal" });
        }
      }
    }
  });

  content.addEventListener("input", (e) => {
    const input = e.target.closest("[data-wp-id]");
    if (!input) return;
    const wpId = input.dataset.wpId;
    const field = input.dataset.wpField;
    if (!tripState.waypoints[wpId]) {
      tripState.waypoints[wpId] = {};
    }
    if (field === "arrivalSoc" || field === "departureSoc") {
      const raw = input.value.trim();
      if (raw === "") {
        delete tripState.waypoints[wpId][field];
      } else {
        const clamped = Math.max(0, Math.min(100, Number(raw)));
        tripState.waypoints[wpId][field] = clamped;
      }
      if (field === "arrivalSoc") {
        const isLow = raw !== "" && Number(raw) < 15;
        input.classList.toggle("low-soc", isLow);
        const label = input.previousElementSibling;
        if (label) {
          const existingWarn = label.querySelector(".low-soc-warn");
          if (isLow && !existingWarn) {
            const span = document.createElement("span");
            span.className = "low-soc-warn";
            span.textContent = "<15%";
            label.appendChild(span);
          } else if (!isLow && existingWarn) {
            existingWarn.remove();
          }
        }
      }
    } else {
      tripState.waypoints[wpId][field] = input.value;
    }
    commitChange();
  });

  // Map HUD buttons
  document.getElementById("fitLegBtn").addEventListener("click", () => fitActiveRoute());
  document.getElementById("fitLoopBtn").addEventListener("click", () => fitFullLoop());

  const baseBtn = document.getElementById("baseLayerBtn");
  baseBtn.addEventListener("click", () => {
    baseLayerMode = baseLayerMode === "dark" ? "sat" : "dark";
    setBaseLayer(baseLayerMode);
    baseBtn.textContent = baseLayerMode === "sat" ? "Dark Map" : "Satellite";
    baseBtn.classList.toggle("active", baseLayerMode === "sat");
  });

  const fbBtn = document.getElementById("fallbackBtn");
  fbBtn.addEventListener("click", () => {
    const on = toggleFallback();
    fbBtn.classList.toggle("active", on);
    showToast(on ? "Showing I-10 Alt (near MX border)" : "Alt route hidden");
  });

  const hotelsBtn = document.getElementById("hotelsLayerBtn");
  hotelsBtn.addEventListener("click", () => {
    const on = toggleHotels();
    hotelsBtn.classList.toggle("active", on);
  });

  document.getElementById("locateMeBtn")?.addEventListener("click", () => {
    if (isOwner) {
      const liveNow = getLiveTelemetry();
      if (liveNow && typeof liveNow.lat === "number" && typeof liveNow.lng === "number") {
        enableAutoFollow();
        updateCarPosition(liveNow.lat, liveNow.lng, liveNow);
        showToast("Following live vehicle");
        return;
      }
    }
    locateCar((msg) => showToast(msg));
  });

  // Mobile map expand / collapse
  document.getElementById("mobileMapToggle").addEventListener("click", () => {
    if (mobileMapState === "normal") setMobileMapState("expanded");
    else if (mobileMapState === "expanded") setMobileMapState("collapsed");
    else setMobileMapState("normal");
  });

  // Fullscreen toggle
  const fsBtn = document.getElementById("fullscreenBtn");
  fsBtn.addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
      invalidateSize();
    } catch {
      showToast("Fullscreen not supported here");
    }
  });

  // Settings modal
  const modal = document.getElementById("settingsModal");
  const tripIdInput = document.getElementById("tripIdInput");
  const resetBox = document.getElementById("resetConfirmBox");
  const resetTripName = document.getElementById("resetTripName");

  function populateTmSettings() {
    const c = getTelemetryConfig();
    document.getElementById("tmModeSel").value = c.mode === "off" ? "off" : "firebase";
    document.getElementById("tmGeofence").value = c.geofenceMi ?? 2;
    document.getElementById("tmAutoCheck").checked = Boolean(c.autoCheckoff);
    document.getElementById("tmStatusLine").textContent = getTelemetryStatus();
  }

  document.getElementById("tmSaveBtn").addEventListener("click", () => {
    saveTelemetryConfig({
      mode: document.getElementById("tmModeSel").value,
      geofenceMi: document.getElementById("tmGeofence").value,
      autoCheckoff: document.getElementById("tmAutoCheck").checked,
    });
    startTeslaMate();
    document.getElementById("tmStatusLine").textContent = getTelemetryStatus();
    showToast("Telemetry settings saved");
  });

  // Side panel swipe gestures + edge grab handle (Tesla 17" / desktop >= 960px)
  const controlPane = document.querySelector(".control-pane");
  const edgeSwipe = document.getElementById("panelEdgeSwipe");
  const panelHandle = document.getElementById("sidePanelHandle");
  let handleDraggedAt = 0;

  if (controlPane) {
    let sx = 0;
    let sy = 0;
    let active = false;
    controlPane.addEventListener(
      "touchstart",
      (e) => {
        if (window.innerWidth < 960 || sidePanelHidden || e.touches.length !== 1) return;
        if (e.target.closest("input, select, textarea, .weather-strip")) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        active = true;
      },
      { passive: true }
    );
    controlPane.addEventListener(
      "touchend",
      (e) => {
        if (!active || !e.changedTouches.length) return;
        active = false;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (dx <= -56 && Math.abs(dx) > Math.abs(dy) * 1.35) {
          setSidePanelHidden(true);
        }
      },
      { passive: true }
    );
  }

  if (edgeSwipe) {
    let sx = 0;
    let sy = 0;
    let active = false;
    edgeSwipe.addEventListener(
      "touchstart",
      (e) => {
        if (window.innerWidth < 960 || !sidePanelHidden || e.touches.length !== 1) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        active = true;
      },
      { passive: true }
    );
    edgeSwipe.addEventListener(
      "touchend",
      (e) => {
        if (!active || !e.changedTouches.length) return;
        active = false;
        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        if (dx >= 36 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          setSidePanelHidden(false);
        }
      },
      { passive: true }
    );
  }

  if (panelHandle) {
    let sx = 0;
    let sy = 0;
    let active = false;
    panelHandle.addEventListener("pointerdown", (e) => {
      if (window.innerWidth < 960) return;
      sx = e.clientX;
      sy = e.clientY;
      active = true;
      if (panelHandle.setPointerCapture) {
        try {
          panelHandle.setPointerCapture(e.pointerId);
        } catch {}
      }
    });
    panelHandle.addEventListener("pointerup", (e) => {
      if (!active) return;
      active = false;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (Math.abs(dx) >= 30 && Math.abs(dx) > Math.abs(dy) * 1.1) {
        handleDraggedAt = Date.now();
        setSidePanelHidden(dx < 0);
      }
    });
    panelHandle.addEventListener("click", () => {
      if (window.innerWidth < 960) return;
      if (Date.now() - handleDraggedAt < 350) return;
      setSidePanelHidden(!sidePanelHidden);
    });
  }

  document.getElementById("openSettingsBtn").addEventListener("click", () => {
    updateBrandAndAuthUI();
    if (isOwner) {
      tripIdInput.value = tripId;
      resetBox.classList.remove("open");
      populateTmSettings();
      renderRoomQr(document.getElementById("qrRoomBox"), tripId);
    }
    modal.classList.add("open");
  });

  document.getElementById("copyJoinLinkBtn").addEventListener("click", () => {
    const joinUrl = `${window.location.origin}${window.location.pathname}?trip=${encodeURIComponent(tripId)}`;
    copyText(joinUrl, "Join link copied");
  });

  document.getElementById("closeSettingsBtn").addEventListener("click", () => {
    modal.classList.remove("open");
  });

  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.classList.remove("open");
  });

  document.getElementById("applyTripIdBtn").addEventListener("click", () => {
    const cleaned = tripIdInput.value.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!cleaned) {
      showToast("Enter a valid Trip ID (letters, numbers, -, _)");
      return;
    }
    tripId = cleaned;
    tripIdInput.value = tripId;
    safeSetStorage(TRIP_ID_KEY, tripId);
    tripState = loadLocalState(tripId);
    renderRoomQr(document.getElementById("qrRoomBox"), tripId);
    renderAll();
    if (firebaseCtx) attachTripListener();
    showToast(`Switched to trip: ${tripId}`);
  });

  document.getElementById("exportJsonBtn").addEventListener("click", () => {
    const payload = { trips: { [tripId]: tripState } };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `model-x-trip-${tripId}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Exported trip progress JSON");
  });

  document.getElementById("copyJsonBtn").addEventListener("click", () => {
    const text = JSON.stringify({ trips: { [tripId]: tripState } }, null, 2);
    copyText(text, "Copied JSON to clipboard");
  });

  const fileInput = document.getElementById("importJsonFile");
  document.getElementById("importJsonBtn").addEventListener("click", () => {
    fileInput.click();
  });

  fileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const data =
          parsed.trips && parsed.trips[tripId]
            ? parsed.trips[tripId]
            : parsed.trips
            ? Object.values(parsed.trips)[0]
            : parsed;
        if (!data || typeof data !== "object") throw new Error("Invalid format");
        tripState = normalizeState({ ...data, updatedAt: Date.now() });
        commitChange();
        renderAll();
        showToast("Imported progress JSON");
      } catch {
        showToast("Invalid JSON file");
      }
      fileInput.value = "";
    };
    reader.readAsText(file);
  });

  document.getElementById("requestResetBtn").addEventListener("click", () => {
    resetTripName.textContent = tripId;
    resetBox.classList.add("open");
  });

  document.getElementById("cancelResetBtn").addEventListener("click", () => {
    resetBox.classList.remove("open");
  });

  document.getElementById("confirmResetBtn").addEventListener("click", () => {
    tripState = createEmptyState();
    commitChange();
    renderAll();
    resetBox.classList.remove("open");
    modal.classList.remove("open");
    showToast("All trip data reset");
  });

  window.addEventListener("online", () => {
    if (firebaseCtx && isOwner) {
      pushToFirebase();
    } else {
      updateSyncPill("local", isOwner ? "Local" : "Sample");
    }
  });

  window.addEventListener("offline", () => {
    updateSyncPill("offline", firebaseCtx && isOwner ? "Queued" : "Offline");
  });

  window.addEventListener("resize", () => invalidateSize());
}

function setMobileMapState(state) {
  mobileMapState = state;
  const pane = document.getElementById("mapPane");
  const label = document.getElementById("mobileMapToggleLabel");
  if (!pane || !label) return;
  pane.classList.toggle("expanded", state === "expanded");
  pane.classList.toggle("collapsed", state === "collapsed");
  label.textContent =
    state === "normal"
      ? "Expand Map"
      : state === "expanded"
      ? "Hide Map"
      : "Show Map";
  invalidateSize();
}

// --- Boot ---
initMap("routeMap", {
  onSelect: ({ type, id, tabId }) => {
    selectedItemId = id;
    if (type === "hotel" && activeTab !== "hotels") {
      activeTab = "hotels";
    } else if (type === "waypoint" && tabId && activeTab !== tabId) {
      activeTab = tabId;
    }
    renderTabs();
    renderContent();
    updateProgressUI();
    const card = document.querySelector(`[data-card-id="${id}"]`);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  },
});
renderAll();
bindEvents();
initWeatherStrip();
initTelemetry({
  getChecks: () => tripState.checks,
  getCustomStops: () => tripState.customStops || [],
  getNextWaypoint: getNextUncheckedWaypoint,
  onRangeOverlay: (data) => updateRangeOverlay(data),
  onFitRange: (pts) => fitRangeView(pts),
  onStatus: (msg) => {
    const el = document.getElementById("tmStatusLine");
    if (el) el.textContent = msg;
  },
  onTelemetry: (sample) => {
    if (!isOwner) return;
    if (typeof sample.lat !== "number" || typeof sample.lng !== "number") {
      clearCarPosition();
    } else {
      updateCarPosition(sample.lat, sample.lng, sample);
    }
    renderNextStopBanner();
    renderLiveCarBar();
  },
  onAutoArrive: (wp, sample, distMi, reason) => {
    tripState.checks[wp.id] = true;
    const tStr = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (!wp.isCustom) {
      if (!tripState.waypoints[wp.id]) tripState.waypoints[wp.id] = {};
      const d = tripState.waypoints[wp.id];
      if ((d.arrivalSoc === undefined || d.arrivalSoc === "") && typeof sample.soc === "number") {
        d.arrivalSoc = sample.soc;
      }
      if (!d.notes) {
        const verb = reason === "departed" ? "Auto-departed" : "Auto-arrived";
        d.notes = `${verb} ${tStr} (${sample.source})`;
      }
    }
    commitChange();
    renderAll();
    launchConfetti({ intensity: "big" });
    const prefix = reason === "departed" ? "Auto-departed" : "Auto-checked";
    showToast(`${prefix}: ${wp.name}${typeof sample.soc === "number" ? ` · ${sample.soc}%` : ""}`);
  },
  onAutoDepart: (wpId, sample) => {
    if (!tripState.waypoints[wpId]) tripState.waypoints[wpId] = {};
    const d = tripState.waypoints[wpId];
    if ((d.departureSoc === undefined || d.departureSoc === "") && typeof sample.soc === "number") {
      d.departureSoc = sample.soc;
      commitChange();
      renderAll();
      showToast(`Logged Departure SoC: ${sample.soc}%`);
    }
  },
});
setupSync();
