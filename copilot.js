// Tesla Co-Pilot Modules:
// 1. Live Weather & Cloudcroft Pass Conditions (Open-Meteo, no API key)
// 2. Smart SoC / Unplug Target & Cascading CT/MT ETA Calculator
// 3. Synced Reservation Vault & Offline Dead-Zone SOS Card
// 4. Synced 4x4 Family Road-Trip Bingo
// 5. Trip Wrapped Recap + Client-Side PNG Download
// 6. QR Code Room Join for Tesla 17" screen -> Phones

import {
  ROUTE_LEGS,
  WEATHER_POINTS,
  EMERGENCY_CONTACTS,
  VAULT_FIELDS,
  BINGO_ITEMS,
} from "./trip-data.js";
import { getLiveTelemetry } from "./telemetry.js";

const WX_CACHE_KEY = "modelx_nm_weather_cache_v1";
const USABLE_KWH = 95;
const AVG_DRIVE_MPH = 66;

const LEG_LIST = [
  { id: "leg-1", tabId: "outbound", dayIdx: 0, label: "Leg 1 · Austin → Dallas (Day 1)" },
  { id: "leg-2", tabId: "outbound", dayIdx: 1, label: "Leg 2 · Dallas → Santa Fe (Day 2)" },
  { id: "leg-3b", tabId: "ski", dayIdx: 3, label: "Leg 3B · Santa Fe → White Sands → Carlsbad (Day 4)" },
  { id: "leg-4", tabId: "return", dayIdx: 4, label: "Leg 4 · Carlsbad Caverns → Austin (Day 5)" },
];
const LEG_DEFAULTS = {
  "leg-1": { defaultDep: "17:00", defaultTz: "CT" },
  "leg-2": { defaultDep: "06:00", defaultTz: "CT" },
  "leg-3b": { defaultDep: "07:30", defaultTz: "MT" },
  "leg-4": { defaultDep: "11:30", defaultTz: "MT" },
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// --- 1. Live Weather & Pass Conditions ---
function wmoMeta(code) {
  if (code === 0) return { icon: "☀️", text: "Clear", ice: false };
  if (code >= 1 && code <= 3) return { icon: "⛅", text: "Cloudy", ice: false };
  if (code === 45 || code === 48) return { icon: "🌫️", text: "Fog", ice: true };
  if (code >= 51 && code <= 57) return { icon: "🌧️", text: "Drizzle", ice: code >= 56 };
  if (code >= 61 && code <= 67) return { icon: "🌧️", text: code >= 66 ? "Freezing Rain" : "Rain", ice: code >= 66 };
  if (code >= 71 && code <= 77) return { icon: "❄️", text: "Snow", ice: true };
  if (code >= 80 && code <= 82) return { icon: "🌦️", text: "Showers", ice: false };
  if (code >= 85 && code <= 86) return { icon: "🌨️", text: "Snow Showers", ice: true };
  if (code >= 95) return { icon: "⛈️", text: "Storm", ice: true };
  return { icon: "🌡️", text: "Live", ice: false };
}

function getPassStatus(tempF, windMph, wmo) {
  const m = wmoMeta(wmo);
  if (m.ice || (tempF <= 32 && (wmo >= 51 || windMph >= 28))) {
    return { cls: "ice", label: "ICE / SNOW" };
  }
  if (tempF <= 35 || windMph >= 22) {
    return { cls: "caution", label: "CAUTION" };
  }
  return { cls: "clear", label: "CLEAR" };
}

function renderWeatherData(container, items, isCached = false) {
  if (!container || !items || !items.length) return;
  const chips = items
    .map((item) => {
      const m = wmoMeta(item.code);
      const isPass = Boolean(item.isPass);
      const badge = isPass
        ? (() => {
            const st = getPassStatus(item.tempF, item.windMph, item.code);
            return `<span class="pass-badge ${st.cls}">${st.label}</span>`;
          })()
        : "";
      return `
        <div class="wx-chip${isPass ? " is-pass" : ""}" title="${esc(item.label)}: ${esc(m.text)}, ${Math.round(item.tempF)}°F, wind ${Math.round(item.windMph)} mph">
          <div class="wx-top">
            <span class="wx-name">${esc(item.label)}</span>
            ${badge}
          </div>
          <div class="wx-val">
            <span>${m.icon} ${Math.round(item.tempF)}°F</span>
            <span class="wx-wind">💨 ${Math.round(item.windMph)}</span>
          </div>
        </div>
      `;
    })
    .join("");

  container.innerHTML = `
    <div class="wx-scroll">${chips}</div>
    <button type="button" class="wx-refresh" id="wxRefreshBtn" title="${isCached ? "Cached weather — tap to refresh" : "Live Open-Meteo — tap to refresh"}" aria-label="Refresh weather">↻</button>
  `;
}

export async function initWeatherStrip(forceRefresh = false) {
  const host = document.getElementById("weatherStrip");
  if (!host) return;

  if (!forceRefresh) {
    try {
      const raw = localStorage.getItem(WX_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && Array.isArray(cached.items) && Date.now() - cached.ts < 15 * 60 * 1000) {
          renderWeatherData(host, cached.items, true);
          return;
        }
      }
    } catch {
      // ignore cache errors
    }
  }

  host.innerHTML = `<div class="wx-loading">Loading live weather &amp; Cloudcroft pass…</div>`;
  try {
    const lats = WEATHER_POINTS.map((p) => p.lat).join(",");
    const lngs = WEATHER_POINTS.map((p) => p.lng).join(",");
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lngs}&current=temperature_2m,wind_speed_10m,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const arr = Array.isArray(data) ? data : [data];
    const items = WEATHER_POINTS.map((pt, i) => ({
      ...pt,
      tempF: arr[i]?.current?.temperature_2m ?? 0,
      windMph: arr[i]?.current?.wind_speed_10m ?? 0,
      code: arr[i]?.current?.weather_code ?? 0,
    }));
    try {
      localStorage.setItem(WX_CACHE_KEY, JSON.stringify({ ts: Date.now(), items }));
    } catch {
      // ignore
    }
    renderWeatherData(host, items, false);
  } catch {
    try {
      const cached = JSON.parse(localStorage.getItem(WX_CACHE_KEY) || "null");
      if (cached && cached.items) {
        renderWeatherData(host, cached.items, true);
        return;
      }
    } catch {
      // ignore
    }
    host.innerHTML = `<div class="wx-loading">Weather offline — check nmroads.com (511) for Cloudcroft Pass.</div>`;
  }
}

// --- 2. Smart SoC / Unplug Target & Cascading CT/MT ETA ---
function getLegById(legId) {
  for (const [tabId, legs] of Object.entries(ROUTE_LEGS)) {
    const found = legs.find((l) => l.id === legId);
    if (found) return { leg: found, tabId };
  }
  return null;
}

function getZoneForWaypoint(wp) {
  // Western TX border & NM are Mountain Time (MT); Austin/Dallas/Wichita Falls/Amarillo/Pecos/Ft Stockton are CT
  if (!wp) return "CT";
  if (wp.lng < -103.55) return "MT";
  return "CT";
}

function parseHHMM(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return 6 * 60;
  return (parseInt(m[1], 10) % 24) * 60 + (parseInt(m[2], 10) % 60);
}

function fmtClock(totalMinutes, tz) {
  const norm = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h24 = Math.floor(norm / 60);
  const mm = String(norm % 60).padStart(2, "0");
  const ampm = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${mm} ${ampm} ${tz}`;
}

function segmentEnergyKwh(distMi, elevFromFt, elevToFt, tempF, hasRack) {
  const baseWhMi = 355;
  // Cold penalty scales linearly from 0% at 55°F up to +35% at 10°F
  const coldFactor = tempF >= 55 ? 1 : 1 + Math.min(0.35, ((55 - tempF) / 45) * 0.35);
  const rackFactor = hasRack ? 1.1 : 1.0;
  const driveKwh = (distMi * baseWhMi * coldFactor * rackFactor) / 1000;
  const dElev = (elevToFt || 0) - (elevFromFt || 0);
  const elevKwh = dElev >= 0 ? (dElev / 1000) * 2.5 : (dElev / 1000) * 1.6;
  return Math.max(1, driveKwh + elevKwh);
}

function estChargeMinutes(fromSoc, toSoc, kw) {
  if (toSoc <= fromSoc) return 0;
  const deltaKwh = ((toSoc - fromSoc) / 100) * USABLE_KWH;
  // Effective average charging speed (accounts for taper above 70-80%)
  let avgKw = kw >= 250 ? 135 : 95;
  if (toSoc > 85) avgKw *= 0.72;
  else if (toSoc > 75) avgKw *= 0.85;
  return Math.max(8, Math.round((deltaKwh / avgKw) * 60));
}

export function computeLegEtas(departures = {}) {
  const map = {};
  for (const meta of LEG_LIST) {
    const depTime = departures[meta.id];
    if (!depTime) continue;
    const def = LEG_DEFAULTS[meta.id] || { defaultTz: "CT" };
    const found = getLegById(meta.id);
    if (!found) continue;
    const wps = found.leg.waypoints;
    // Track in UTC-like minutes anchored on CT (UTC-6); MT is -60 offset when displaying
    let curCtMin = parseHHMM(depTime) + (def.defaultTz === "MT" ? 60 : 0);
    for (let i = 0; i < wps.length; i++) {
      const wp = wps[i];
      if (i > 0 && typeof wp.fromMi === "number") {
        curCtMin += (wp.fromMi / AVG_DRIVE_MPH) * 60;
      }
      const tz = getZoneForWaypoint(wp);
      map[wp.id] = fmtClock(tz === "MT" ? curCtMin - 60 : curCtMin, tz);
      // Add rough dwell/charge time for intermediate stops
      if (i < wps.length - 1) {
        if (wp.id === "wp-white-sands") curCtMin += 135;
        else if (wp.id === "wp-valley-of-fires") curCtMin += 20;
        else if (wp.id === "wp-carlsbad-caverns") curCtMin += 180;
        else if (wp.kind === "supercharger") curCtMin += wp.kw >= 250 ? 22 : 30;
      }
    }
  }
  return map;
}

export function renderSocEtaModal(
  bodyEl,
  tripState,
  onSaveDeparture,
  { isOwner = false, showDates = false, ownerProfile = null, formatTripDay = null } = {}
) {
  const savedLegId = tripState._calcLegId || "leg-2";
  const legMeta = LEG_LIST.find((l) => l.id === savedLegId) || LEG_LIST[1];
  const legDef = LEG_DEFAULTS[legMeta.id] || { defaultDep: "06:00", defaultTz: "CT" };
  const currentDep = tripState.departures?.[legMeta.id] || legDef.defaultDep;
  const live = isOwner ? getLiveTelemetry() : null;
  const defSoc = live && typeof live.soc === "number" ? live.soc : 100;
  const defTemp = live && typeof live.outsideTempF === "number" ? live.outsideTempF : 30;
  const vehicleNote =
    isOwner && ownerProfile?.vehicle
      ? `${ownerProfile.vehicle} estimate`
      : 'AWD EV 20" winter estimate';

  const legLabel = (l) => {
    if (showDates && typeof formatTripDay === "function") {
      return l.label.replace(`Day ${l.dayIdx + 1}`, formatTripDay(l.dayIdx));
    }
    return l.label;
  };

  bodyEl.innerHTML = `
    ${live && typeof live.soc === "number" ? `<p class="check-detail" style="margin:0 0 8px;color:#6ee7b7;">Pre-filled from live ${esc(live.source)}: <strong>${defSoc}% SoC</strong>${typeof live.outsideTempF === "number" ? ` · <strong>${defTemp}°F</strong>` : ""}</p>` : ""}
    <div class="calc-controls">
      <div class="field-group full-span">
        <label class="field-label" for="calcLegSel">Route Leg</label>
        <select id="calcLegSel" class="field-input">
          ${LEG_LIST.map((l) => `<option value="${l.id}" ${l.id === legMeta.id ? "selected" : ""}>${esc(legLabel(l))}</option>`).join("")}
        </select>
      </div>
      <div class="field-group">
        <label class="field-label" for="calcSocInput">Start SoC %</label>
        <input id="calcSocInput" class="field-input" type="number" min="10" max="100" value="${defSoc}" />
      </div>
      <div class="field-group">
        <label class="field-label" for="calcTempInput">Outside °F</label>
        <input id="calcTempInput" class="field-input" type="number" min="-10" max="90" value="${defTemp}" />
      </div>
      <div class="field-group">
        <label class="field-label" for="calcDepInput">Depart (${legDef.defaultTz})</label>
        <input id="calcDepInput" class="field-input" type="time" value="${esc(currentDep)}" />
      </div>
      <div class="field-group calc-check-wrap">
        <label class="calc-toggle">
          <input id="calcRackChk" type="checkbox" checked />
          <span>Hitch Ski Rack (+10% drag)</span>
        </label>
      </div>
    </div>
    <div class="btn-row" style="margin-bottom:12px;">
      <button type="button" class="btn" id="calcDepartNowBtn">Set Depart = Now</button>
      <button type="button" class="btn btn-primary" id="calcSaveEtaBtn">Save ETA to Cards</button>
    </div>
    <div id="calcTableHost" class="calc-table-wrap"></div>
  `;

  function recompute() {
    const legId = bodyEl.querySelector("#calcLegSel").value;
    const meta = LEG_LIST.find((l) => l.id === legId) || LEG_LIST[1];
    const def = LEG_DEFAULTS[meta.id] || { defaultDep: "06:00", defaultTz: "CT" };
    const startSoc = Math.max(10, Math.min(100, Number(bodyEl.querySelector("#calcSocInput").value) || 100));
    const tempF = Number(bodyEl.querySelector("#calcTempInput").value);
    const hasRack = bodyEl.querySelector("#calcRackChk").checked;
    const depStr = bodyEl.querySelector("#calcDepInput").value || def.defaultDep;

    const found = getLegById(legId);
    const wps = found ? found.leg.waypoints : [];
    let curSoc = startSoc;
    let curCtMin = parseHHMM(depStr) + (def.defaultTz === "MT" ? 60 : 0);

    const rows = wps.map((wp, i) => {
      let arrSoc = curSoc;
      let segKwh = 0;
      if (i > 0 && typeof wp.fromMi === "number") {
        const prev = wps[i - 1];
        let elevFrom = prev.elevFt;
        let elevTo = wp.elevFt;
        if (wp.id === "wp-carlsbad-arrive") {
          // Account for Cloudcroft 8,676 ft summit climb & descent
          segKwh =
            segmentEnergyKwh(20, prev.elevFt, 8676, tempF, hasRack) +
            segmentEnergyKwh(126, 8676, wp.elevFt, tempF, hasRack);
        } else {
          segKwh = segmentEnergyKwh(wp.fromMi, elevFrom, elevTo, tempF, hasRack);
        }
        const pctUsed = (segKwh / USABLE_KWH) * 100;
        arrSoc = Math.max(0, Math.round(curSoc - pctUsed));
        curCtMin += (wp.fromMi / AVG_DRIVE_MPH) * 60;
      }

      const tz = getZoneForWaypoint(wp);
      const eta = fmtClock(tz === "MT" ? curCtMin - 60 : curCtMin, tz);

      // Compute recommended unplug % to reach next stop with >=22% arrival buffer
      let unplugSoc = null;
      let chargeMin = 0;
      if (i < wps.length - 1 && wp.kind === "supercharger") {
        const nxt = wps[i + 1];
        const distNext = typeof wp.toMi === "number" ? wp.toMi : 100;
        const nextKwh =
          nxt.id === "wp-carlsbad-arrive"
            ? segmentEnergyKwh(20, wp.elevFt, 8676, tempF, hasRack) +
              segmentEnergyKwh(126, 8676, nxt.elevFt, tempF, hasRack)
            : segmentEnergyKwh(distNext, wp.elevFt, nxt.elevFt, tempF, hasRack);
        const needPct = Math.ceil((nextKwh / USABLE_KWH) * 100) + 22;
        unplugSoc = Math.max(arrSoc, Math.min(98, Math.max(60, needPct)));
        chargeMin = estChargeMinutes(arrSoc, unplugSoc, wp.kw || 150);
        curSoc = unplugSoc;
        curCtMin += chargeMin;
      } else if (wp.id === "wp-white-sands") {
        curCtMin += 135;
        curSoc = arrSoc;
      } else if (wp.id === "wp-valley-of-fires") {
        curCtMin += 20;
        curSoc = arrSoc;
      } else if (wp.id === "wp-carlsbad-caverns") {
        curCtMin += 180;
        curSoc = arrSoc;
      } else {
        curSoc = arrSoc;
      }

      const socCls = arrSoc < 15 ? "soc-red" : arrSoc < 25 ? "soc-amber" : "soc-green";
      const shortName = wp.name
        .replace(" Supercharger", "")
        .replace(" National Park", "")
        .replace(" (Phillips 66)", "")
        .replace(" (QuikTrip)", "")
        .replace(" (Toot'n Totum)", "")
        .replace(" (TA Travel Center)", "")
        .replace(" (Best Western)", "")
        .replace(" (Lowe's Market)", "")
        .replace(" (Flying J)", "")
        .replace(" (Chevron)", "")
        .replace(" (The Market)", "")
        .replace(" (14th St V3)", "")
        .replace(" (Rudy's BBQ)", "");

      return `
        <tr>
          <td><strong>${esc(shortName)}</strong><br><small>${esc(eta)}</small></td>
          <td class="${socCls}"><strong>${arrSoc}%</strong></td>
          <td>${unplugSoc !== null ? `<strong>${unplugSoc}%</strong>` : "—"}</td>
          <td>${chargeMin > 0 ? `~${chargeMin}m` : "—"}</td>
        </tr>
      `;
    });

    bodyEl.querySelector("#calcTableHost").innerHTML = `
      <table class="calc-table">
        <thead>
          <tr><th>Stop / ETA</th><th>Arrive</th><th>Unplug</th><th>Charge</th></tr>
        </thead>
        <tbody>${rows.join("")}</tbody>
      </table>
      <p class="check-detail" style="margin-top:8px;">${esc(vehicleNote)} (95 kWh usable, 355 Wh/mi base, cold penalty, elevation, ≥22% arrival buffer). Always confirm with live Tesla Nav energy graph.</p>
    `;
  }

  recompute();
  bodyEl.querySelectorAll("select, input").forEach((el) => {
    el.addEventListener("change", () => {
      if (el.id === "calcLegSel") {
        tripState._calcLegId = el.value;
        const m = LEG_LIST.find((l) => l.id === el.value);
        const d = m ? LEG_DEFAULTS[m.id] : null;
        if (m && d) {
          bodyEl.querySelector("#calcDepInput").value = tripState.departures?.[m.id] || d.defaultDep;
          bodyEl.querySelector("label[for='calcDepInput']").textContent = `Depart (${d.defaultTz})`;
        }
      }
      recompute();
    });
    el.addEventListener("input", recompute);
  });

  bodyEl.querySelector("#calcDepartNowBtn").addEventListener("click", () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    bodyEl.querySelector("#calcDepInput").value = `${hh}:${mm}`;
    recompute();
  });

  bodyEl.querySelector("#calcSaveEtaBtn").addEventListener("click", () => {
    const legId = bodyEl.querySelector("#calcLegSel").value;
    const depVal = bodyEl.querySelector("#calcDepInput").value;
    onSaveDeparture(legId, depVal);
  });
}

// --- 3. Reservation Vault & Offline SOS ---
export function renderVaultSosModal(bodyEl, tripState, onVaultChange, { isOwner = false } = {}) {
  const vault = tripState.vault || {};
  const vaultSectionHtml = isOwner
    ? `
      <div class="modal-section">
        <h3 class="sub-heading">Synced Reservation Vault</h3>
        <p class="check-detail" style="margin-bottom:10px;">Stored offline on device &amp; synced live to Firebase across your Tesla and phones.</p>
        ${VAULT_FIELDS.map(
          (f) => `
            <div class="field-group" style="margin-bottom:10px;">
              <label class="field-label" for="vault-${f.key}">${esc(f.label)}</label>
              <input id="vault-${f.key}" class="field-input" type="text" placeholder="${esc(f.placeholder)}" value="${esc(vault[f.key] || "")}" data-vault-key="${f.key}" />
            </div>
          `
        ).join("")}
      </div>
    `
    : `
      <div class="modal-section">
        <div class="vault-locked-card">
          <div class="vault-lock-icon" aria-hidden="true">🔒</div>
          <h3 class="sub-heading" style="margin:0 0 6px;">Reservation Vault Locked</h3>
          <p class="check-detail" style="margin:0 0 12px;">Hotel confirmations, timed-entry ticket codes, passes, and private notes are restricted to the trip owner.</p>
          <button type="button" class="btn btn-primary" data-open-login="1">Continue with Google</button>
        </div>
      </div>
    `;

  const sosHtml = EMERGENCY_CONTACTS.map(
    (c) => `
      <div class="sos-card">
        <div class="sos-meta">
          <strong>${esc(c.name)}</strong>
          <span>${esc(c.detail)}</span>
        </div>
        <div class="sos-actions">
          <a class="mini-btn mini-btn-primary" href="tel:${esc(c.phone.replace(/[^0-9+]/g, ""))}">${esc(c.phone)}</a>
          <button type="button" class="mini-btn" data-copy-address="${esc(c.phone)}">Copy</button>
        </div>
      </div>
    `
  ).join("");

  bodyEl.innerHTML = `
    ${vaultSectionHtml}
    <div class="modal-section">
      <h3 class="sub-heading">Offline Dead-Zone Emergency Card</h3>
      <div class="sos-grid">${sosHtml}</div>
    </div>
  `;

  if (isOwner) {
    bodyEl.querySelectorAll("[data-vault-key]").forEach((inp) => {
      inp.addEventListener("input", () => {
        onVaultChange(inp.dataset.vaultKey, inp.value);
      });
    });
  }
}

// --- 4. Synced 4x4 Family Road-Trip Bingo ---
function countBingos(bingoObj) {
  const g = BINGO_ITEMS.map((item) => Boolean(bingoObj[item.id]));
  const lines = [
    [0, 1, 2, 3], [4, 5, 6, 7], [8, 9, 10, 11], [12, 13, 14, 15],
    [0, 4, 8, 12], [1, 5, 9, 13], [2, 6, 10, 14], [3, 7, 11, 15],
    [0, 5, 10, 15], [3, 6, 9, 12],
  ];
  return lines.filter((line) => line.every((idx) => g[idx])).length;
}

export function renderBingoModal(bodyEl, tripState, onToggleBingo) {
  const bingo = tripState.bingo || {};
  const count = BINGO_ITEMS.filter((i) => bingo[i.id]).length;
  const bingos = countBingos(bingo);

  bodyEl.innerHTML = `
    <div class="bingo-status">
      <span><strong>${count} / ${BINGO_ITEMS.length}</strong> spotted</span>
      <span class="pill ${bingos > 0 ? "pill-rec" : "pill-soc"}">${bingos} Bingo${bingos === 1 ? "" : "s"}!</span>
    </div>
    <div class="bingo-grid">
      ${BINGO_ITEMS.map(
        (item) => `
          <button type="button" class="bingo-tile${bingo[item.id] ? " done" : ""}" data-bingo-id="${item.id}">
            <span class="bingo-check">${bingo[item.id] ? "✓" : "○"}</span>
            <span>${esc(item.label)}</span>
          </button>
        `
      ).join("")}
    </div>
    <p class="check-detail" style="margin-top:10px;">Tap tiles as you spot them — syncs instantly across phones in the back seat and the 17" Tesla screen!</p>
  `;

  bodyEl.querySelectorAll("[data-bingo-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.bingoId;
      onToggleBingo(id);
      renderBingoModal(bodyEl, tripState, onToggleBingo);
    });
  });
}

// --- 5. Trip Wrapped Recap + PNG Download ---
function computeWrappedStats(tripState, isOwner = false) {
  let doneCount = 0;
  let totalCount = 0;
  for (const cat of Object.values(ROUTE_LEGS)) {
    for (const leg of cat) {
      for (const wp of leg.waypoints) {
        totalCount++;
        if (tripState.checks?.[wp.id]) doneCount++;
      }
    }
  }

  let lowestSoc = null;
  let lowestStop = "None logged yet";
  const memories = [];
  for (const legs of Object.values(ROUTE_LEGS)) {
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        const d = tripState.waypoints?.[wp.id];
        if (!d) continue;
        if (d.arrivalSoc !== undefined && d.arrivalSoc !== "") {
          const val = Number(d.arrivalSoc);
          if (lowestSoc === null || val < lowestSoc) {
            lowestSoc = val;
            lowestStop = wp.name.replace(" Supercharger", "");
          }
        }
        if (d.memory || d.rating) {
          memories.push({
            name: wp.name.replace(" Supercharger", ""),
            rating: Number(d.rating) || 0,
            memory: d.memory || "",
          });
        }
      }
    }
  }

  const live = isOwner ? getLiveTelemetry() : null;
  const hasLiveCar = Boolean(live && (live.odometerMi || live.soc !== null));
  const totalMiles =
    live && typeof live.actualTripMi === "number" && live.actualTripMi >= 5
      ? Math.round(live.actualTripMi)
      : 1819;
  const peakElevFt =
    live && typeof live.maxElevFt === "number" && live.maxElevFt > 10350
      ? live.maxElevFt
      : 10350;
  const livePeakElev = live && typeof live.maxElevFt === "number" ? live.maxElevFt : null;
  const peakChargeKw = live && typeof live.peakChargeKw === "number" ? live.peakChargeKw : 0;
  const realKwh = live && typeof live.totalChargedKwh === "number" ? live.totalChargedKwh : 0;
  if (live && typeof live.minSocObserved === "number" && live.minSocObserved > 0) {
    if (lowestSoc === null || live.minSocObserved < lowestSoc) {
      lowestSoc = live.minSocObserved;
      lowestStop = `${live.carName || "TeslaMate"} live min`;
    }
  }
  const estKwh = realKwh >= 5 ? Math.round(realKwh) : Math.round(totalMiles * 0.44);
  const estEvCost = Math.round(estKwh * 0.34); // Blended Supercharger + overnight hotel L2
  const estGasCost = Math.round((totalMiles / 17) * 3.85); // Comparable 3-row performance SUV (premium)
  const savings = estGasCost - estEvCost;
  const bingoCount = BINGO_ITEMS.filter((i) => tripState.bingo?.[i.id]).length;

  return {
    doneCount,
    totalCount,
    totalMiles,
    peakElevFt,
    livePeakElev,
    peakChargeKw,
    realKwh,
    hasLiveCar,
    carName: live?.carName || null,
    lowestSoc,
    lowestStop,
    estKwh,
    estEvCost,
    estGasCost,
    savings,
    bingoCount,
    memories,
  };
}

function downloadWrappedPng(stats, { isOwner = false, showDates = false, ownerProfile = null, dateRange = "" } = {}) {
  const c = document.createElement("canvas");
  c.width = 1080;
  c.height = 1350;
  const ctx = c.getContext("2d");

  // OLED Dark Gradient BG
  const grad = ctx.createLinearGradient(0, 0, 1080, 1350);
  grad.addColorStop(0, "#0a0c10");
  grad.addColorStop(0.55, "#111827");
  grad.addColorStop(1, "#09101f");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1080, 1350);

  // Subtle Tesla accent bar
  ctx.fillStyle = "#E82127";
  ctx.fillRect(80, 76, 88, 8);

  const kickerDate = showDates && dateRange ? dateRange.toUpperCase() : "5-DAY WINTER LOOP";
  const kickerVeh = isOwner && ownerProfile?.vehicle ? `${ownerProfile.vehicle.toUpperCase()} · ` : "EV ROAD TRIP · ";
  ctx.fillStyle = "#93b4ff";
  ctx.font = "700 24px Inter, sans-serif";
  ctx.fillText(`${kickerVeh}${kickerDate}${isOwner ? "" : " (SAMPLE)"}`, 80, 132);

  ctx.fillStyle = "#f4f6fa";
  ctx.font = "700 50px Inter, sans-serif";
  const mainTitle = isOwner && ownerProfile?.title ? ownerProfile.title : "New Mexico Winter EV";
  ctx.fillText(mainTitle.slice(0, 28), 80, 205);
  ctx.fillText(isOwner && ownerProfile?.title ? "Trip Recap" : "Road Trip Sample", 80, 268);

  ctx.fillStyle = "#98a2b3";
  ctx.font = "500 24px Inter, sans-serif";
  ctx.fillText("Austin → Dallas → Santa Fe → White Sands → Carlsbad → Austin", 80, 318);

  const tiles = [
    ["TOTAL MILES", `${stats.totalMiles.toLocaleString()} mi`, "#3E6AE1"],
    ["PEAK ELEVATION", `${stats.peakElevFt.toLocaleString()} ft`, "#22D3EE"],
    ["WAYPOINTS", `${stats.doneCount} / ${stats.totalCount}`, "#10B981"],
    [
      stats.peakChargeKw > 0 ? "PEAK CHARGE kW" : "EST. ENERGY",
      stats.peakChargeKw > 0 ? `${Math.round(stats.peakChargeKw)} kW` : `~${stats.estKwh} kWh`,
      "#f59e0b",
    ],
    [
      stats.savings > 0 ? "EST. GAS SAVINGS" : "EST. EV COST",
      stats.savings > 0 ? `~$${stats.savings}` : `~$${stats.estEvCost}`,
      "#10B981",
    ],
    ["LOWEST ARR. SoC", stats.lowestSoc !== null ? `${stats.lowestSoc}%` : "—", "#E82127"],
  ];

  tiles.forEach(([k, v, col], idx) => {
    const row = Math.floor(idx / 2);
    const colIdx = idx % 2;
    const x = 80 + colIdx * 476;
    const y = 390 + row * 190;
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, 444, 158, 22);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = col;
    ctx.fillRect(x, y + 24, 6, 110);

    ctx.fillStyle = "#98a2b3";
    ctx.font = "700 20px Inter, sans-serif";
    ctx.fillText(k, x + 32, y + 58);

    ctx.fillStyle = "#ffffff";
    ctx.font = "700 50px Inter, sans-serif";
    ctx.fillText(v, x + 32, y + 122);
  });

  // Memories section
  ctx.fillStyle = "#f4f6fa";
  ctx.font = "700 28px Inter, sans-serif";
  ctx.fillText("Trip Highlights & Memories", 80, 1020);

  if (stats.memories.length) {
    stats.memories.slice(0, 4).forEach((m, i) => {
      const stars = "★".repeat(m.rating) + "☆".repeat(Math.max(0, 5 - m.rating));
      ctx.fillStyle = "#fcd34d";
      ctx.font = "600 22px Inter, sans-serif";
      ctx.fillText(`${m.name}  ${m.rating ? stars : ""}`, 80, 1068 + i * 56);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "400 21px Inter, sans-serif";
      ctx.fillText(m.memory.slice(0, 62), 80, 1094 + i * 56);
    });
  } else {
    ctx.fillStyle = "#98a2b3";
    ctx.font = "400 24px Inter, sans-serif";
    ctx.fillText("Log memories & star ratings on stops to fill your keepsake card!", 80, 1072);
  }

  ctx.fillStyle = "#6b7280";
  ctx.font = "500 20px Inter, sans-serif";
  ctx.fillText("Generated by new-mexico-tour-2026.web.app", 80, 1290);

  const link = document.createElement("a");
  link.download = isOwner
    ? "private-trip-wrapped.png"
    : "nm-winter-ev-sample-wrapped.png";
  link.href = c.toDataURL("image/png");
  link.click();
}

export function renderWrappedModal(
  bodyEl,
  tripState,
  { isOwner = false, showDates = false, ownerProfile = null, dateRange = "" } = {}
) {
  const s = computeWrappedStats(tripState, isOwner);
  const memHtml = s.memories.length
    ? s.memories
        .map(
          (m) => `
            <div class="wrapped-mem">
              <div class="wrapped-mem-top">
                <strong>${esc(m.name)}</strong>
                <span class="wrapped-stars">${"★".repeat(m.rating)}${"☆".repeat(Math.max(0, 5 - m.rating))}</span>
              </div>
              ${m.memory ? `<p>${esc(m.memory)}</p>` : ""}
            </div>
          `
        )
        .join("")
    : `<p class="check-detail">No stop memories logged yet — tap <strong>★ Memory</strong> on any stop card to build your keepsake!</p>`;

  const wrappedTitle =
    isOwner && ownerProfile?.title
      ? `${ownerProfile.title} — Wrapped`
      : "New Mexico Winter EV Trip Wrapped";

  bodyEl.innerHTML = `
    <div class="wrapped-hero">
      <div class="wrapped-kicker">${
        isOwner
          ? s.hasLiveCar
            ? `LIVE TESLAMATE · ${esc(s.carName || "OWNER VEHICLE")}`
            : "OWNER TRIP RECAP"
          : showDates && dateRange
          ? `${esc(dateRange.toUpperCase())} · PUBLIC RECAP`
          : "SAMPLE TRIP RECAP"
      }</div>
      <h3>${esc(wrappedTitle)}</h3>
      <p>Austin → Dallas → Santa Fe → White Sands → Carlsbad → Austin</p>
    </div>
    <div class="wrapped-grid">
      <div class="wrapped-stat"><span>TOTAL MILES</span><strong>${s.totalMiles.toLocaleString()} mi</strong>${s.hasLiveCar ? `<small>${s.totalMiles === 1819 ? "Planned loop (auto-updates live)" : "Live odometer"}</small>` : ""}</div>
      <div class="wrapped-stat"><span>PEAK ELEVATION</span><strong>${s.peakElevFt.toLocaleString()} ft</strong>${s.livePeakElev ? `<small>Live recorded max: ${s.livePeakElev.toLocaleString()} ft</small>` : ""}</div>
      <div class="wrapped-stat"><span>${s.peakChargeKw > 0 ? "PEAK CHARGE" : "WAYPOINTS DONE"}</span><strong>${s.peakChargeKw > 0 ? `${Math.round(s.peakChargeKw)} kW` : `${s.doneCount} / ${s.totalCount}`}</strong>${s.realKwh > 0 ? `<small>${s.realKwh.toFixed(1)} kWh added live</small>` : ""}</div>
      <div class="wrapped-stat"><span>BINGO SPOTTED</span><strong>${s.bingoCount} / 16</strong></div>
      <div class="wrapped-stat"><span>LOWEST SoC</span><strong>${s.lowestSoc !== null ? `${s.lowestSoc}%` : "—"}</strong><small>${esc(s.lowestStop)}</small></div>
      <div class="wrapped-stat"><span>${s.savings > 0 ? "EST. GAS SAVINGS" : "EST. EV COST"}</span><strong>${s.savings > 0 ? `~$${s.savings}` : `~$${s.estEvCost}`}</strong><small>~$${s.estEvCost} EV vs ~$${s.estGasCost} premium SUV</small></div>
    </div>
    <div class="modal-section" style="margin-top:12px;">
      <h3 class="sub-heading">${isOwner ? "Private Trip Memories" : "Trip Memories (Local Sample)"}</h3>
      ${memHtml}
    </div>
    <div class="btn-row">
      <button type="button" class="btn btn-primary" id="downloadWrappedBtn">Download Recap PNG</button>
    </div>
  `;

  bodyEl.querySelector("#downloadWrappedBtn").addEventListener("click", () => {
    downloadWrappedPng(s, { isOwner, showDates, ownerProfile, dateRange });
  });
}

// --- 6. QR Code Room Join ---
export function renderRoomQr(containerEl, tripId) {
  if (!containerEl) return;
  const joinUrl = `${window.location.origin}${window.location.pathname}?trip=${encodeURIComponent(tripId)}`;
  if (typeof window.qrcode === "function") {
    try {
      const qr = window.qrcode(0, "M");
      qr.addData(joinUrl);
      qr.make();
      containerEl.innerHTML = `
        <div class="qr-svg-wrap">${qr.createSvgTag(4, 2)}</div>
        <div class="qr-meta">
          <strong>Scan from phone to join</strong>
          <small>${esc(joinUrl)}</small>
        </div>
      `;
      return;
    } catch {
      // fallback below
    }
  }
  containerEl.innerHTML = `
    <div class="qr-meta">
      <strong>Share Room Link</strong>
      <small>${esc(joinUrl)}</small>
    </div>
  `;
}

// --- 7. Add Detour / Saved Custom Stop with US Address Search (Nominatim + OSRM) ---
export const DETOUR_KIND_META = {
  overnight: { icon: "🏠", label: "Overnight / Friend's House", short: "Overnight" },
  food: { icon: "🍴", label: "Food / Coffee", short: "Food" },
  scenic: { icon: "🧭", label: "Sightseeing / Scenic", short: "Scenic" },
  charger: { icon: "⚡", label: "Extra Charger", short: "Charger" },
  detour: { icon: "📍", label: "Custom Detour", short: "Detour" },
};

function haversineMi(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function perpDistSq(p, a, b) {
  let x = a[0];
  let y = a[1];
  let dx = b[0] - x;
  let dy = b[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = Math.max(0, Math.min(1, ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy)));
    x += dx * t;
    y += dy * t;
  }
  dx = p[0] - x;
  dy = p[1] - y;
  return dx * dx + dy * dy;
}

function simplifyDP(pts, eps = 0.0005) {
  if (pts.length <= 2) return pts;
  const sqEps = eps * eps;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let maxDist = 0;
    let idx = -1;
    for (let i = first + 1; i < last; i++) {
      const d = perpDistSq(pts[i], pts[first], pts[last]);
      if (d > maxDist) {
        maxDist = d;
        idx = i;
      }
    }
    if (maxDist > sqEps && idx !== -1) {
      keep[idx] = 1;
      stack.push([first, idx], [idx, last]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

function collectAnchorWaypoints() {
  const groups = [
    { tabId: "outbound", label: "Outbound (Austin → Dallas → Santa Fe)" },
    { tabId: "ski", label: "Ski & Dunes (Santa Fe → White Sands → Carlsbad)" },
    { tabId: "return", label: "Return (Carlsbad → Austin)" },
  ];
  const all = [];
  for (const g of groups) {
    const legs = ROUTE_LEGS[g.tabId] || [];
    const tabWps = [];
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        if (typeof wp.lat !== "number" || typeof wp.lng !== "number") continue;
        if (wp.id === "wp-rio-grande-gorge" || wp.id === "wp-canyon-road") continue;
        tabWps.push({
          id: wp.id,
          name: wp.name,
          lat: wp.lat,
          lng: wp.lng,
          tabId: g.tabId,
          groupLabel: g.label,
        });
      }
    }
    for (let i = 0; i < tabWps.length; i++) {
      all.push({ ...tabWps[i], nextWp: i + 1 < tabWps.length ? tabWps[i + 1] : null });
    }
  }
  return { groups, anchors: all };
}

async function computeDetourOsrm(anchorWp, stopLat, stopLng) {
  const roundPts = (pts) =>
    simplifyDP(pts, 0.0005).map(([lat, lng]) => [
      Math.round(lat * 1e5) / 1e5,
      Math.round(lng * 1e5) / 1e5,
    ]);

  try {
    const wps = anchorWp.nextWp
      ? [
          [anchorWp.lat, anchorWp.lng],
          [stopLat, stopLng],
          [anchorWp.nextWp.lat, anchorWp.nextWp.lng],
        ]
      : [
          [anchorWp.lat, anchorWp.lng],
          [stopLat, stopLng],
        ];
    const detourStr = wps.map(([lat, lng]) => `${lng.toFixed(5)},${lat.toFixed(5)}`).join(";");
    const detourResp = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${detourStr}?overview=full&geometries=geojson`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!detourResp.ok) throw new Error(`OSRM ${detourResp.status}`);
    const detourJson = await detourResp.json();
    const dRoute = detourJson?.routes?.[0];
    if (!dRoute?.geometry?.coordinates?.length) throw new Error("Empty detour");
    const routeCoords = roundPts(dRoute.geometry.coordinates.map(([lng, lat]) => [lat, lng]));

    let baseDist = 0;
    let baseDur = 0;
    if (anchorWp.nextWp) {
      const directStr = `${anchorWp.lng.toFixed(5)},${anchorWp.lat.toFixed(5)};${anchorWp.nextWp.lng.toFixed(5)},${anchorWp.nextWp.lat.toFixed(5)}`;
      const baseResp = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${directStr}?overview=false`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (baseResp.ok) {
        const baseJson = await baseResp.json();
        const bRoute = baseJson?.routes?.[0];
        if (bRoute) {
          baseDist = bRoute.distance || 0;
          baseDur = bRoute.duration || 0;
        }
      }
    }

    const extraMi = Math.max(0, (dRoute.distance - baseDist) / 1609.344);
    const extraMin = Math.max(0, Math.round((dRoute.duration - baseDur) / 60));
    return {
      routeCoords,
      extraMi: Math.round(extraMi * 10) / 10,
      extraMin,
    };
  } catch {
    const leg1 = haversineMi(anchorWp.lat, anchorWp.lng, stopLat, stopLng);
    const leg2 = anchorWp.nextWp
      ? haversineMi(stopLat, stopLng, anchorWp.nextWp.lat, anchorWp.nextWp.lng)
      : 0;
    const direct = anchorWp.nextWp
      ? haversineMi(anchorWp.lat, anchorWp.lng, anchorWp.nextWp.lat, anchorWp.nextWp.lng)
      : 0;
    const extraMi = Math.max(0, (leg1 + leg2 - direct) * 1.15);
    const coords = [
      [Math.round(anchorWp.lat * 1e5) / 1e5, Math.round(anchorWp.lng * 1e5) / 1e5],
      [Math.round(stopLat * 1e5) / 1e5, Math.round(stopLng * 1e5) / 1e5],
    ];
    if (anchorWp.nextWp) {
      coords.push([
        Math.round(anchorWp.nextWp.lat * 1e5) / 1e5,
        Math.round(anchorWp.nextWp.lng * 1e5) / 1e5,
      ]);
    }
    return {
      routeCoords: coords,
      extraMi: Math.round(extraMi * 10) / 10,
      extraMin: Math.max(1, Math.round((extraMi / 45) * 60)),
    };
  }
}

export function renderDetourModal(
  bodyEl,
  { defaultTab = "outbound", customStops = [], onAddStop, onDeleteStop, onFocusStop, isOwner = false } = {}
) {
  const { groups, anchors } = collectAnchorWaypoints();
  let selectedPlace = null;

  const anchorOptionsHtml = groups
    .map((g) => {
      const opts = anchors
        .filter((a) => a.tabId === g.tabId)
        .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`)
        .join("");
      return `<optgroup label="${esc(g.label)}">${opts}</optgroup>`;
    })
    .join("");

  const kindOptionsHtml = Object.entries(DETOUR_KIND_META)
    .map(([k, v]) => `<option value="${k}">${v.icon} ${esc(v.label)}</option>`)
    .join("");

  const savedHtml = customStops.length
    ? customStops
        .map((s) => {
          const km = DETOUR_KIND_META[s.kind] || DETOUR_KIND_META.detour;
          const extraTxt =
            typeof s.extraMi === "number" && s.extraMi > 0
              ? ` · +${s.extraMi} mi${s.extraMin ? ` (+${s.extraMin}m)` : ""}`
              : "";
          return `
            <div class="detour-saved-item">
              <div class="detour-saved-meta">
                <strong>${km.icon} ${esc(s.name)}</strong>
                <span>${esc(s.address || "")}</span>
                <small>${esc(s.tabId.toUpperCase())}${extraTxt}</small>
              </div>
              <div class="sos-actions">
                <button type="button" class="mini-btn mini-btn-primary" data-modal-focus="${esc(s.id)}">Map</button>
                <button type="button" class="mini-btn" data-modal-del="${esc(s.id)}">Remove</button>
              </div>
            </div>
          `;
        })
        .join("")
    : `<p class="check-detail" style="margin:0;">No saved detours yet. Search a street address above to add a friend's house, food stop, or custom detour.</p>`;

  bodyEl.innerHTML = `
    <div class="modal-section" style="padding-top:0;">
      <p class="check-detail" style="margin:0 0 12px;">
        ${
          isOwner
            ? "Owner Mode: saved privately to your Firebase trip (invisible when logged out)."
            : "Sample Mode: saved locally in this browser only. Sign in as Owner to sync private addresses to your cloud trip."
        }
      </p>
      <form id="detourSearchForm" class="detour-search-row">
        <input id="detourSearchInput" class="field-input" type="search" placeholder="Search US address (e.g. 1600 Elm St Dallas TX)" autocomplete="off" />
        <button id="detourSearchBtn" class="btn btn-primary" type="submit" style="flex:0 0 auto;">Search</button>
      </form>
      <div id="detourSearchMsg" class="check-detail" style="margin-top:8px;"></div>
      <div id="detourResults" class="detour-results"></div>
    </div>

    <form id="detourSaveForm" class="modal-section">
      <div id="detourSelectedBox" class="detour-selected-box" hidden></div>
      <div class="field-group" style="margin-bottom:10px;">
        <label class="field-label" for="detourNameInput">Stop Label</label>
        <input id="detourNameInput" class="field-input" type="text" placeholder="e.g. Friend's House — Dallas Overnight" disabled />
      </div>
      <div class="calc-grid" style="margin-bottom:10px;">
        <div class="field-group">
          <label class="field-label" for="detourKindSel">Stop Type</label>
          <select id="detourKindSel" class="field-input" disabled>${kindOptionsHtml}</select>
        </div>
        <div class="field-group">
          <label class="field-label" for="detourAnchorSel">Insert After</label>
          <select id="detourAnchorSel" class="field-input" disabled>${anchorOptionsHtml}</select>
        </div>
      </div>
      <div class="field-group" style="margin-bottom:12px;">
        <label class="field-label" for="detourNotesInput">Notes (optional)</label>
        <input id="detourNotesInput" class="field-input" type="text" placeholder="Gate code, arrival time, L1/L2 outlet..." disabled />
      </div>
      <button id="detourSaveBtn" class="btn btn-primary" type="submit" style="width:100%;" disabled>Save Detour to Plan</button>
    </form>

    <div class="modal-section">
      <h3 class="sub-heading">Saved Detours (${customStops.length})</h3>
      <div class="detour-saved-list">${savedHtml}</div>
    </div>
  `;

  const searchForm = bodyEl.querySelector("#detourSearchForm");
  const searchInput = bodyEl.querySelector("#detourSearchInput");
  const searchBtn = bodyEl.querySelector("#detourSearchBtn");
  const searchMsg = bodyEl.querySelector("#detourSearchMsg");
  const resultsEl = bodyEl.querySelector("#detourResults");
  const selectedBox = bodyEl.querySelector("#detourSelectedBox");
  const nameInput = bodyEl.querySelector("#detourNameInput");
  const kindSel = bodyEl.querySelector("#detourKindSel");
  const anchorSel = bodyEl.querySelector("#detourAnchorSel");
  const notesInput = bodyEl.querySelector("#detourNotesInput");
  const saveBtn = bodyEl.querySelector("#detourSaveBtn");
  const saveForm = bodyEl.querySelector("#detourSaveForm");

  const defaultAnchor = anchors.find((a) => a.tabId === defaultTab);
  if (defaultAnchor) anchorSel.value = defaultAnchor.id;

  function enableDetails(place) {
    selectedPlace = place;
    selectedBox.hidden = false;
    selectedBox.innerHTML = `<strong>Selected:</strong> ${esc(place.address)} <small>(${place.lat.toFixed(4)}, ${place.lng.toFixed(4)})</small>`;
    nameInput.disabled = false;
    kindSel.disabled = false;
    anchorSel.disabled = false;
    notesInput.disabled = false;
    saveBtn.disabled = false;

    if (!nameInput.value.trim()) {
      nameInput.value = place.shortTitle || "";
    }

    // Auto-select nearest route waypoint (e.g., Dallas address -> Dallas stop)
    let best = null;
    let bestDist = Infinity;
    for (const a of anchors) {
      const d = haversineMi(place.lat, place.lng, a.lat, a.lng);
      if (d < bestDist) {
        bestDist = d;
        best = a;
      }
    }
    if (best) anchorSel.value = best.id;
  }

  searchForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = searchInput.value.trim();
    if (!q) return;
    searchBtn.disabled = true;
    searchBtn.textContent = "…";
    searchMsg.textContent = "Searching US addresses…";
    resultsEl.innerHTML = "";
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&countrycodes=us&limit=5&q=${encodeURIComponent(q)}`;
      const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const list = await resp.json();
      if (!Array.isArray(list) || !list.length) {
        searchMsg.textContent = "No US addresses found — try including city & state.";
        return;
      }
      searchMsg.textContent = `Tap an address below (${list.length} match${list.length === 1 ? "" : "es"}):`;
      resultsEl.innerHTML = list
        .map((item, idx) => {
          const disp = item.display_name || "";
          const parts = disp.split(",").map((p) => p.trim());
          const shortTitle = parts.slice(0, 2).join(", ");
          return `
            <button type="button" class="detour-result-item" data-res-idx="${idx}">
              <strong>${esc(shortTitle)}</strong>
              <span>${esc(disp)}</span>
            </button>
          `;
        })
        .join("");
      resultsEl.querySelectorAll("[data-res-idx]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-res-idx"));
          const chosen = list[idx];
          if (!chosen) return;
          const disp = chosen.display_name || "";
          const parts = disp.split(",").map((p) => p.trim());
          enableDetails({
            lat: Number(chosen.lat),
            lng: Number(chosen.lon),
            address: disp,
            shortTitle: parts.slice(0, 2).join(", "),
          });
          resultsEl.querySelectorAll(".detour-result-item").forEach((b) => b.classList.remove("selected"));
          btn.classList.add("selected");
        });
      });
    } catch {
      searchMsg.textContent = "Address search failed — check internet connection and try again.";
    } finally {
      searchBtn.disabled = false;
      searchBtn.textContent = "Search";
    }
  });

  saveForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!selectedPlace) return;
    const anchorWp = anchors.find((a) => a.id === anchorSel.value);
    if (!anchorWp) return;

    saveBtn.disabled = true;
    saveBtn.textContent = "Calculating road route…";
    const { routeCoords, extraMi, extraMin } = await computeDetourOsrm(
      anchorWp,
      selectedPlace.lat,
      selectedPlace.lng
    );

    const stopObj = {
      id: `custom-${Date.now()}`,
      name: nameInput.value.trim() || selectedPlace.shortTitle || "Saved Detour",
      address: selectedPlace.address,
      lat: Math.round(selectedPlace.lat * 1e5) / 1e5,
      lng: Math.round(selectedPlace.lng * 1e5) / 1e5,
      kind: kindSel.value || "detour",
      tabId: anchorWp.tabId,
      afterWpId: anchorWp.id,
      notes: notesInput.value.trim(),
      extraMi,
      extraMin,
      routeCoords,
      createdAt: Date.now(),
    };
    if (typeof onAddStop === "function") onAddStop(stopObj);
  });

  bodyEl.querySelectorAll("[data-modal-focus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof onFocusStop === "function") onFocusStop(btn.getAttribute("data-modal-focus"));
    });
  });
  bodyEl.querySelectorAll("[data-modal-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof onDeleteStop === "function") onDeleteStop(btn.getAttribute("data-modal-del"));
    });
  });
}

// --- 7. Ski Santa Fe Day Guide & 1-Tap Copy for Tesla Grok ---
export function buildGrokTripBrief({ tripState, isOwner = false, ownerProfile = null } = {}) {
  const title = isOwner && ownerProfile?.title ? ownerProfile.title : "New Mexico Winter EV Road Trip";
  const lines = [
    `=== ${title} — Context for Tesla Grok ===`,
    `Vehicle: Model X / Long-Range AWD EV (95 kWh usable, 20" wheels). Hold 68–70 mph in winter/headwinds.`,
    `Battery-Protection Charging Rules:`,
    `• 95–100% ONLY (depart immediately / Scheduled Departure): Austin start, Dallas/Bedford Thu 6:00 AM, and Alamogordo Pre-Cloudcroft Pass (146 mi over 8,676 ft).`,
    `• 85–90%: Childress (V2 unpaired stall), Santa Rosa (+2,600 ft climb), Santa Fe Thu arrival (warm), Santa Fe Fri evening (warm, Sentry OFF), Socorro (133 mi desert), Carlsbad Sun AM.`,
    `• Cap at 80%: Waco, Decatur (skip if >50%), Wichita Falls, Amarillo, Tucumcari (65–80% splash), Alamogordo Pre-Dunes, Pecos, Fort Stockton, Ozona, Junction (optional), Fredericksburg (65–80% home).`,
    ``,
    `=== Ski Santa Fe Day Plan (Friday, Dec 25 — Christmas Day) ===`,
    `• OPEN Christmas Day: Chairlifts 9:00 AM–4:00 PM (offices 8:00 AM–4:30 PM).`,
    `• CRITICAL — NO LOCAL CLOTHING RENTALS: Neither Ski Santa Fe nor Santa Fe ski shops (Bluebird, Alpine Sports) rent jackets, snow pants, bibs, jumpsuits, gloves, or goggles. Retail stores close Dec 25 — buy outerwear beforehand.`,
    `• Timing: 21 mi (~40 min, +3,350 ft climb up NM-475). Leave by 7:15–7:30 AM if renting or taking lessons (arrive 1.5–2 hr before lesson start). Turn Sentry OFF in ski lot; expect limited cold-soaked regen descending.`,
    `• Holiday Lift Tickets (Dec 23–31): Adult $132 Full / $99 Half (AM 9:00–12:30, PM 12:30–4:00) · Child (6–12) ~$76 · Ages 0–5 ~$22 · Beginner-Only $52 · +$5 one-time RFID fee.`,
    `• Slopeside Rentals (excl. tax): Standard Skis or Snowboard + Boots $41 (Youth <=12 ~$41) · High-Performance $75 · Helmet $21 (incl. w/ First-Timer packages & kids <12 subj. to avail.). Ages <=17 need parent/guardian waiver.`,
    `• Off-Mountain Shops (call for Dec 24/25 hours):`,
    `  - Bluebird Mountain Sports (ex-Ski Tech): 905 S. Saint Francis Dr, Santa Fe · (505) 983-5512 · 10% online discount, kids ~$26.10, juniors ~$30.60, helmets separate, regular 7:30 AM–6:00 PM.`,
    `  - Alpine Sports: 541 W Cordova Rd, Santa Fe (rentals + winter outerwear retail).`,
    `• First-Timer Lesson Packages: Adult (12+) ~$305–$317+ · Chipmunk Corner All-Day (5–11, 9:30–3:30 w/ supervised lunch) ~$307 w/ rentals ($297 w/o) · Little Chips AM Half-Day (Age 4, 9:30–12:30) $242 w/ rentals ($232 w/o).`,
    `• Booking URLs: https://www.skisantafe.com | https://skisantafe.axess.shop/`,
    `• Santa Fe Warm Charging: Rudy's BBQ 325 kW (6581 Cerrillos Rd) — charge 85–90% Thu arrival & 90% Fri evening right after skiing while warm (Sentry OFF overnight → depart Sat ~85% downhill to Socorro).`,
  ];

  if (isOwner && tripState && typeof tripState === "object") {
    const customs = Array.isArray(tripState.customStops) ? tripState.customStops : [];
    const sfVault = tripState.vault?.santaFeHotel ? String(tripState.vault.santaFeHotel).trim() : "";
    if (customs.length || sfVault) {
      lines.push(``, `=== My Saved Private Stops & Lodging (Owner Only) ===`);
      if (sfVault) lines.push(`• Santa Fe Hotel: ${sfVault}`);
      for (const s of customs) {
        const parts = [s.name];
        if (s.address) parts.push(s.address);
        if (s.chargeFlag) parts.push(`[${s.chargeFlag}]`);
        if (s.notes) parts.push(`— ${s.notes}`);
        lines.push(`• ${parts.join(" · ")}`);
      }
    }
  }

  lines.push(
    ``,
    `=== Quick Voice Commands for Tesla Grok (Assistant Mode) ===`,
    `• "Navigate to Ski Santa Fe, then add Rudy's BBQ Supercharger on Cerrillos Road."`,
    `• "Read skisantafe.com snow report aloud."`,
    `• "Remind me what percent to charge at the next Supercharger from my trip plan above."`
  );
  return lines.join("\n");
}

export function renderSkiGuideModal(bodyEl, { onCopyForGrok, isOwner = false } = {}) {
  if (!bodyEl) return;
  bodyEl.innerHTML = `
    <div class="ski-guide-wrap">
      <div class="ski-alert-box">
        <strong>⚠️ Christmas Day (Dec 25) &amp; Clothing Warning</strong>
        <p><strong>Ski Santa Fe IS OPEN Dec 25</strong> (lifts <strong>9:00 AM–4:00 PM</strong>, offices 8:00 AM–4:30 PM). However, <strong>NO local shop in Santa Fe rents ski jackets, snow pants, bibs, jumpsuits, gloves, or goggles</strong> — and retail stores close on Dec 25. Buy outerwear &amp; base layers before arriving. Leave lodging by <strong>7:15–7:30 AM</strong> (21 mi / ~40 min up NM-475; arrive 1.5–2 hr before lessons).</p>
      </div>

      <div class="ski-sec">
        <h4>Lift Tickets · Holiday Rates (Dec 23–31)</h4>
        <div class="ski-grid">
          <div class="ski-tile"><span>ADULT (24–61)</span><strong>$132</strong><small>$99 Half Day (9:00–12:30 / 12:30–4:00)</small></div>
          <div class="ski-tile"><span>CHILD (6–12)</span><strong>~$76</strong><small>Holiday full day</small></div>
          <div class="ski-tile"><span>AGES 0–5</span><strong>~$22</strong><small>Everyday ticket</small></div>
          <div class="ski-tile"><span>BEGINNER ONLY</span><strong>$52</strong><small>Pine Flats &amp; Easy Street · +$5 RFID</small></div>
        </div>
      </div>

      <div class="ski-sec">
        <h4>Ski &amp; Snowboard Kit Rentals</h4>
        <div class="ski-grid ski-grid-2">
          <div class="ski-tile">
            <span>SLOPESIDE · SKI SANTA FE (EXCL. TAX)</span>
            <strong>$41 Standard · $75 High-Perf</strong>
            <small>Skis or Snowboard + Boots (Youth &le;12 ~$41) · Helmet <strong>$21</strong> (incl. w/ First-Timer packages &amp; kids &lt;12 subj. to avail.). Waiver requires parent/guardian for ages &le;17.</small>
          </div>
          <div class="ski-tile">
            <span>OFF-MOUNTAIN · SANTA FE SHOPS</span>
            <strong>Bluebird &amp; Alpine Sports</strong>
            <small><strong>Bluebird Mountain Sports</strong> (ex-Ski Tech): 905 S. Saint Francis Dr · (505) 983-5512 · 10% off online, kids ~$26.10, juniors ~$30.60, helmets separate (call for Dec 24/25 hours).<br/><strong>Alpine Sports:</strong> 541 W Cordova Rd (rentals + outerwear retail).</small>
          </div>
        </div>
      </div>

      <div class="ski-sec">
        <h4>First-Timer Lesson Packages (Book ASAP)</h4>
        <div class="ski-grid ski-grid-3">
          <div class="ski-tile"><span>ADULT (12+)</span><strong>~$305–$317+</strong><small>Lesson + lift + gear + helmet</small></div>
          <div class="ski-tile"><span>CHIPMUNK (5–11)</span><strong>~$307</strong><small>All-day 9:30–3:30 w/ lunch ($297 w/o rentals)</small></div>
          <div class="ski-tile"><span>LITTLE CHIPS (AGE 4)</span><strong>$242</strong><small>AM half-day 9:30–12:30 ($232 w/o rentals)</small></div>
        </div>
      </div>

      <div class="ski-grok-box">
        <strong>🤖 Share With Tesla In-Drive Grok</strong>
        <p>Tesla Grok cannot read behind your private login. Tap <strong>Copy for Grok</strong>, paste it into the <strong>Grok phone app</strong> signed into the same xAI account as your car${isOwner ? " (includes your saved stops & hotel)" : ""}, and ask Grok hands-free while driving! In <strong>Assistant</strong> mode you can also say: <em>&ldquo;Navigate to Ski Santa Fe, then add Rudy&rsquo;s BBQ Supercharger.&rdquo;</em></p>
      </div>

      <div class="ski-actions">
        <button type="button" class="act-btn ski-grok-btn" id="modalCopyGrokBtn">🤖 Copy for Grok</button>
        <a class="act-btn act-btn-primary ski-book-link" href="https://skisantafe.axess.shop/" target="_blank" rel="noopener noreferrer">Book Tickets &amp; Rentals ↗</a>
        <a class="act-btn" href="https://www.skisantafe.com" target="_blank" rel="noopener noreferrer">SkiSantaFe.com ↗</a>
      </div>
    </div>
  `;

  bodyEl.querySelector("#modalCopyGrokBtn")?.addEventListener("click", () => {
    if (typeof onCopyForGrok === "function") onCopyForGrok();
  });
}
