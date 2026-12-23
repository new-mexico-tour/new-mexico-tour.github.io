// Interactive Leaflet map + Tesla-style SVG elevation HUD
// Designed for 17" Tesla in-car browser & mobile viewports

import {
  ROUTE_LEGS,
  CLOUDCROFT_PASS,
  BORDER_AVOID_ZONES,
  FALLBACK_ROUTE,
  HOTEL_GROUPS,
} from "./trip-data.js";
import { ROAD_ROUTES } from "./route-geometry.js";

const LEG_COLORS = {
  outbound: "#3E6AE1", // Tesla Nav Blue
  ski: "#22D3EE", // Ice Cyan
  return: "#10B981", // Emerald
};

let map = null;
let darkLayer = null;
let satLayer = null;
let satLabelsLayer = null;
let activeBase = "dark";
let showFallback = false;
let showHotels = false;

let routeGroup = null;
let markerGroup = null;
let avoidGroup = null;
let fallbackGroup = null;
let hotelGroup = null;
let customStopGroup = null;
let detourGroup = null;
let rangeGroup = null;
let zoneChargerGroup = null;
let zoneChargerMarkers = new Map();
let lastZoneChargersKey = "";
let gpsMarker = null;
let autoFollow = true;
let hasCenteredOnCar = false;
let rangeOverlayActive = false;
let lastDetourFetchAt = 0;
let lastDetourPos = null;
let detourAbort = null;

let waypointMarkers = new Map();
let hotelMarkers = new Map();
let customStopMarkers = new Map();
let currentTab = "preflight";
let currentChecks = {};
let currentCustomStops = [];
let selectedId = null;
let onSelectCallback = null;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAllWaypoints() {
  const list = [];
  for (const [tabId, legs] of Object.entries(ROUTE_LEGS)) {
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        if (typeof wp.lat === "number" && typeof wp.lng === "number") {
          list.push({ ...wp, tabId, legId: leg.id });
        }
      }
    }
  }
  return list;
}

function getTabRouteCoords(tabId) {
  if (Array.isArray(ROAD_ROUTES?.[tabId]) && ROAD_ROUTES[tabId].length >= 2) {
    return ROAD_ROUTES[tabId];
  }
  const legs = ROUTE_LEGS[tabId] || [];
  const coords = [];
  // Connect Sunday's green return line directly from Carlsbad hotel to Carlsbad Caverns
  if (tabId === "return") {
    coords.push([32.3905, -104.2292]);
  }
  for (const leg of legs) {
    for (const wp of leg.waypoints) {
      if (typeof wp.lat !== "number" || typeof wp.lng !== "number") continue;
      // Keep Rio Grande Gorge Bridge on its own dashed optional north detour spur
      if (wp.id === "wp-rio-grande-gorge" || wp.id === "wp-canyon-road") continue;
      // Insert Cloudcroft Summit between Alamogordo pre-Cloudcroft and Carlsbad
      if (wp.id === "wp-carlsbad-arrive") {
        coords.push([CLOUDCROFT_PASS.lat, CLOUDCROFT_PASS.lng]);
      }
      coords.push([wp.lat, wp.lng]);
    }
  }
  return coords;
}

function getElevationSeries(tabId) {
  const points = [];
  const tabIds =
    tabId === "preflight" || tabId === "hotels"
      ? ["outbound", "ski", "return"]
      : [tabId];

  // Include Carlsbad overnight origin on Return tab elevation chart
  if (tabId === "return") {
    points.push({
      id: "wp-carlsbad-arrive",
      name: "Carlsbad",
      elevFt: 3110,
      kind: "overnight",
      tabId: "return",
    });
  }

  for (const tId of tabIds) {
    const legs = ROUTE_LEGS[tId] || [];
    for (const leg of legs) {
      for (const wp of leg.waypoints) {
        if (typeof wp.elevFt !== "number") continue;
        // Skip optional side-detour waypoints from the main elevation profile
        if (wp.id === "wp-rio-grande-gorge" || wp.id === "wp-canyon-road") continue;
        // Skip duplicate stacked point on Alamogordo out unless keeping clean spacing
        if (wp.id === "wp-carlsbad-arrive") {
          points.push({
            id: CLOUDCROFT_PASS.id,
            name: "Cloudcroft",
            elevFt: CLOUDCROFT_PASS.elevFt,
            isPass: true,
            tabId: tId,
          });
        }
        if (wp.id === "wp-depart-dallas" && tabIds.length > 1) continue;
        if (wp.id === "wp-sat-depart" && tabIds.length > 1) continue;
        if (wp.id === "wp-fri-evening" && tabIds.length > 1) continue;
        points.push({
          id: wp.id,
          name: wp.name
            .replace(" Supercharger", "")
            .replace(" (Best Western)", "")
            .replace(" (Lowe's Market)", "")
            .replace(" (Phillips 66)", "")
            .replace(" (QuikTrip)", "")
            .replace(" (Toot'n Totum)", "")
            .replace(" (TA Travel Center)", "")
            .replace(" (Flying J)", "")
            .replace(" (Chevron)", "")
            .replace(" (The Market)", "")
            .replace(" (14th St V3)", "")
            .replace(" (Rudy's BBQ)", "")
            .replace(" National Park", "")
            .replace(" (NM-475 Climb)", "")
            .replace(" (US-380)", "")
            .replace(" (Fairfield Inn 325 kW)", "")
            .replace(" (Home)", ""),
          elevFt: wp.elevFt,
          kind: wp.kind,
          tabId: tId,
        });
      }
    }
  }
  return points;
}

function createWaypointIcon(wp, isDone, isSelected) {
  const L = window.L;
  let cls = "tpin";
  let html = "";

  if (isSelected) cls += " is-selected";
  if (isDone) cls += " is-done";

  if (wp.kind === "supercharger") {
    cls += " tpin-sc";
    if (wp.badgeType === "mandatory" && !isDone) cls += " is-mandatory";
    const label = isDone ? "✓" : wp.kw ? `${wp.kw}` : "SC";
    html = `<span class="tpin-bolt">${isDone ? "" : "⚡"}</span><span class="tpin-lbl">${esc(label)}</span>`;
  } else if (wp.kind === "park") {
    cls += " tpin-park";
    const icon = wp.id.includes("ski") ? "⛷" : wp.id.includes("caverns") ? "🕳" : "▲";
    html = `<span class="tpin-lbl">${icon}</span>`;
  } else if (wp.kind === "scenic") {
    cls += " tpin-scenic";
    html = `<span class="tpin-lbl">◆</span>`;
  } else if (wp.kind === "overnight") {
    cls += " tpin-overnight";
    html = `<span class="tpin-lbl">${isDone ? "✓" : "☾"}</span>`;
  } else {
    cls += " tpin-endpoint";
    html = `<span class="tpin-lbl">${wp.kind === "finish" ? "⚑" : "●"}</span>`;
  }

  return L.divIcon({
    className: "tesla-div-icon",
    html: `<div class="${cls}">${html}</div>`,
    iconSize: wp.kind === "supercharger" ? [56, 26] : [30, 30],
    iconAnchor: wp.kind === "supercharger" ? [28, 13] : [15, 15],
    popupAnchor: [0, -14],
  });
}

function createHotelIcon(hotel, isSelected) {
  const L = window.L;
  const cls = `tpin tpin-hotel${hotel.recommended ? " is-rec" : ""}${isSelected ? " is-selected" : ""}`;
  return L.divIcon({
    className: "tesla-div-icon",
    html: `<div class="${cls}"><span class="tpin-lbl">H⚡</span></div>`,
    iconSize: [38, 26],
    iconAnchor: [19, 13],
    popupAnchor: [0, -14],
  });
}

function buildDistStrip(item) {
  const fromTxt =
    typeof item.fromMi === "number"
      ? `<div class="tpop-dist-cell"><span class="tpop-dist-k">FROM</span><strong>← ${item.fromMi} mi</strong>${item.fromLabel ? `<small>${esc(item.fromLabel)}</small>` : ""}</div>`
      : `<div class="tpop-dist-cell"><span class="tpop-dist-k">START</span><strong>0 mi</strong></div>`;
  const toTxt =
    typeof item.toMi === "number"
      ? `<div class="tpop-dist-cell tpop-dist-r"><span class="tpop-dist-k">TO NEXT</span><strong>${item.toMi} mi →</strong>${item.toLabel ? `<small>${esc(item.toLabel)}</small>` : ""}</div>`
      : `<div class="tpop-dist-cell tpop-dist-r"><span class="tpop-dist-k">END</span><strong>${typeof item.cumMi === "number" ? `${item.cumMi} mi` : "Finish"}</strong></div>`;
  const showSkip =
    typeof item.fromMi === "number" &&
    typeof item.toMi === "number" &&
    (item.kind === "supercharger" || item.kind === "scenic");
  const skipMi = showSkip
    ? typeof item.skipMi === "number"
      ? item.skipMi
      : item.fromMi + item.toMi
    : null;
  const skipCls =
    skipMi === null
      ? ""
      : skipMi <= 135
      ? "skip-ok"
      : skipMi <= 155
      ? "skip-tight"
      : "skip-no";
  const midTxt =
    skipMi !== null
      ? `<div class="tpop-dist-cell tpop-dist-mid ${skipCls}"><span class="tpop-dist-k">IF SKIP</span><strong>${skipMi} mi</strong></div>`
      : "";
  return `<div class="tpop-dist">${fromTxt}${midTxt}${toTxt}</div>`;
}

function buildWaypointPopup(wp) {
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    wp.mapQuery || wp.address || wp.name
  )}`;
  const targetBadge = wp.targetSoc
    ? `<span class="tpop-pill tpop-soc">Target ${esc(wp.targetSoc)}</span>`
    : "";
  const chargeCls = wp.chargeTier === "full" ? "100" : wp.chargeTier === "climb90" ? "90" : "80";
  const chargeBadge = wp.chargeFlag
    ? `<span class="tpop-pill tpop-charge-${chargeCls}">${esc(wp.chargeFlag)}</span>`
    : "";
  const elevBadge =
    typeof wp.elevFt === "number"
      ? `<span class="tpop-pill">${wp.elevFt.toLocaleString()} ft</span>`
      : "";
  return `
    <div class="tpop">
      <div class="tpop-title">${esc(wp.name)}</div>
      <div class="tpop-pills">
        <span class="tpop-pill tpop-power">${esc(wp.power)}</span>
        ${targetBadge}
        ${chargeBadge}
        ${elevBadge}
      </div>
      ${buildDistStrip(wp)}
      ${wp.address ? `<div class="tpop-addr">${esc(wp.address)}</div>` : ""}
      <div class="tpop-notes">${esc(wp.notes)}</div>
      <div class="tpop-actions">
        ${
          wp.address
            ? `<button type="button" class="tpop-btn" data-copy-address="${esc(wp.address)}">Copy Addr</button>`
            : ""
        }
        <a class="tpop-btn tpop-btn-primary" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
      </div>
    </div>
  `;
}

function buildHotelPopup(hotel) {
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
    hotel.mapQuery || hotel.address || hotel.name
  )}`;
  return `
    <div class="tpop">
      <div class="tpop-title">${esc(hotel.name)}</div>
      <div class="tpop-pills">
        <span class="tpop-pill tpop-soc">${esc(hotel.rate)}</span>
        ${hotel.recommended ? `<span class="tpop-pill tpop-rec">Top Pick</span>` : ""}
      </div>
      <div class="tpop-ev">${esc(hotel.evBadge)}</div>
      <div class="tpop-addr">${esc(hotel.address)}</div>
      <div class="tpop-notes">${esc(hotel.notes)}</div>
      <div class="tpop-actions">
        <button type="button" class="tpop-btn" data-copy-address="${esc(hotel.address)}">Copy Addr</button>
        <a class="tpop-btn tpop-btn-primary" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
      </div>
    </div>
  `;
}

function renderRoutesAndMarkers() {
  if (!map || !window.L) return;
  const L = window.L;
  routeGroup.clearLayers();
  markerGroup.clearLayers();
  avoidGroup.clearLayers();
  fallbackGroup.clearLayers();
  hotelGroup.clearLayers();
  if (customStopGroup) customStopGroup.clearLayers();
  waypointMarkers.clear();
  hotelMarkers.clear();
  customStopMarkers.clear();

  const isLoopView = currentTab === "preflight" || currentTab === "hotels";

  // Draw route polylines
  for (const tabId of ["outbound", "ski", "return"]) {
    const coords = getTabRouteCoords(tabId);
    if (coords.length < 2) continue;
    const isActive = isLoopView || currentTab === tabId;
    const color = LEG_COLORS[tabId];

    // Subtle outer glow for active leg
    if (isActive) {
      L.polyline(coords, {
        color,
        weight: 10,
        opacity: 0.18,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(routeGroup);
    }

    L.polyline(coords, {
      color,
      weight: isActive ? 4 : 2.5,
      opacity: isActive ? 0.96 : 0.3,
      dashArray: isActive ? null : "6 8",
      lineCap: "round",
      lineJoin: "round",
    }).addTo(routeGroup);
  }

  // Optional Rio Grande Gorge Bridge north detour spur (Santa Fe -> Taos SC -> Bridge)
  if (isLoopView || currentTab === "ski") {
    const spurCoords =
      Array.isArray(ROAD_ROUTES?.rioGrandeSpur) && ROAD_ROUTES.rioGrandeSpur.length >= 2
        ? ROAD_ROUTES.rioGrandeSpur
        : [
            [35.6226, -106.0345], // Santa Fe
            [36.4072, -105.5731], // Taos Supercharger area
            [36.4761, -105.7327], // Rio Grande Gorge Bridge
          ];
    L.polyline(spurCoords, {
      color: "#a855f7",
      weight: 3,
      opacity: 0.85,
      dashArray: "6 8",
      lineCap: "round",
      interactive: false,
    }).addTo(routeGroup);
  }

  // Cloudcroft Summit marker (always subtle on Ski/Dunes or loop)
  if (isLoopView || currentTab === "ski") {
    L.marker([CLOUDCROFT_PASS.lat, CLOUDCROFT_PASS.lng], {
      icon: L.divIcon({
        className: "tesla-div-icon",
        html: `<div class="tpin tpin-pass">▲ 8,676 ft</div>`,
        iconSize: [74, 22],
        iconAnchor: [-6, 11],
      }),
    })
      .bindPopup(
        `<div class="tpop">
          <div class="tpop-title">Cloudcroft Summit (US-82 E)</div>
          <div class="tpop-pills"><span class="tpop-pill tpop-soc">8,676 ft Pass</span></div>
          <div class="tpop-notes">Steep +4,665 ft climb in 18 mi east of Alamogordo, then −5,500 ft descent toward Carlsbad. Leave Alamogordo at 95–100% SoC, or toggle I-10 Fallback if icy.</div>
        </div>`
      )
      .addTo(markerGroup);
  }

  // Waypoint markers (deduplicate overlapping Alamogordo/Santa Fe/Austin coords slightly for display priority)
  const seenCoords = new Set();
  const wps = getAllWaypoints();
  // Prioritize active tab waypoints first so they sit on top
  wps.sort((a, b) => {
    const aActive = a.tabId === currentTab ? 0 : 1;
    const bActive = b.tabId === currentTab ? 0 : 1;
    return aActive - bActive;
  });

  for (const wp of wps) {
    // On inactive tabs, skip exact duplicates
    const coordKey = `${wp.lat.toFixed(3)},${wp.lng.toFixed(3)}`;
    if (seenCoords.has(coordKey) && wp.id !== selectedId) {
      // Still allow marker map lookup to point to the rendered marker
      const existing = [...waypointMarkers.values()].find((m) => m._wpCoordKey === coordKey);
      if (existing) waypointMarkers.set(wp.id, existing);
      continue;
    }
    seenCoords.add(coordKey);

    const isDone = Boolean(currentChecks[wp.id]);
    const isSel = wp.id === selectedId;
    const isActiveTab = isLoopView || wp.tabId === currentTab;

    const marker = L.marker([wp.lat, wp.lng], {
      icon: createWaypointIcon(wp, isDone, isSel),
      opacity: isActiveTab || isSel ? 1 : 0.45,
      zIndexOffset: isSel ? 900 : wp.tabId === currentTab ? 300 : 0,
    });
    marker._wpCoordKey = coordKey;
    marker.bindPopup(buildWaypointPopup(wp), { maxWidth: 290, className: "tesla-popup" });
    marker.on("click", () => {
      selectedId = wp.id;
      if (onSelectCallback) onSelectCallback({ type: "waypoint", id: wp.id, tabId: wp.tabId });
    });
    marker.addTo(markerGroup);
    waypointMarkers.set(wp.id, marker);
  }

  // Always-visible Mexico border / US-54 S avoid warning overlay (southern NM / full loop)
  if (isLoopView || currentTab === "ski" || currentTab === "return") {
    const avoidCoords =
      Array.isArray(ROAD_ROUTES?.borderAvoid) && ROAD_ROUTES.borderAvoid.length >= 2
        ? ROAD_ROUTES.borderAvoid
        : BORDER_AVOID_ZONES.polyline;
    L.polyline(avoidCoords, {
      color: "#ef4444",
      weight: 3,
      opacity: 0.72,
      dashArray: "6 8",
      lineCap: "round",
      interactive: false,
    }).addTo(avoidGroup);

    for (const m of BORDER_AVOID_ZONES.markers) {
      L.marker([m.lat, m.lng], {
        icon: L.divIcon({
          className: "tesla-div-icon",
          html: `<div class="tpin tpin-avoid">${esc(m.shortLabel)}</div>`,
          iconSize: [130, 24],
          iconAnchor: [65, 12],
        }),
        zIndexOffset: 650,
      })
        .bindPopup(
          `<div class="tpop">
            <div class="tpop-title">${esc(m.name)}</div>
            <div class="tpop-pills">
              <span class="tpop-pill tpop-power">Avoid Road</span>
              <span class="tpop-pill">Border Proximity</span>
            </div>
            <div class="tpop-notes">${esc(m.notes)}</div>
          </div>`,
          { maxWidth: 280, className: "tesla-popup" }
        )
        .addTo(avoidGroup);
    }
  }

  // Optional I-10 Weather Fallback route
  if (showFallback) {
    const fbCoords =
      Array.isArray(ROAD_ROUTES?.fallbackI10) && ROAD_ROUTES.fallbackI10.length >= 2
        ? ROAD_ROUTES.fallbackI10
        : FALLBACK_ROUTE.stops.map((s) => [s.lat, s.lng]);
    L.polyline(fbCoords, {
      color: "#F59E0B",
      weight: 4,
      opacity: 0.9,
      dashArray: "8 8",
      lineCap: "round",
    }).addTo(fallbackGroup);

    for (const stop of FALLBACK_ROUTE.stops) {
      if (stop.id === "fb-alamogordo" || stop.id === "fb-fort-stockton") continue;
      L.marker([stop.lat, stop.lng], {
        icon: L.divIcon({
          className: "tesla-div-icon",
          html: `<div class="tpin tpin-fallback">⚡ ${esc(stop.power.split(" ")[0])}</div>`,
          iconSize: [56, 24],
          iconAnchor: [28, 12],
        }),
      })
        .bindPopup(
          `<div class="tpop">
            <div class="tpop-title">${esc(stop.name)}</div>
            <div class="tpop-pills">
              <span class="tpop-pill tpop-power">${esc(stop.power)}</span>
              <span class="tpop-pill">I-10 Fallback</span>
            </div>
            ${buildDistStrip({ ...stop, kind: "supercharger" })}
            <div class="tpop-addr">${esc(stop.address)}</div>
            <div class="tpop-notes">Flat winter bypass avoiding Cloudcroft Pass (US-82).</div>
            <div class="tpop-actions">
              <button type="button" class="tpop-btn" data-copy-address="${esc(stop.address)}">Copy Addr</button>
              <a class="tpop-btn tpop-btn-primary" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(stop.address)}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
            </div>
          </div>`,
          { maxWidth: 290, className: "tesla-popup" }
        )
        .addTo(fallbackGroup);
    }
  }

  // Hotels layer (auto-visible on Hotels tab or when toggled on)
  if (showHotels || currentTab === "hotels") {
    for (const group of HOTEL_GROUPS) {
      for (const hotel of group.hotels) {
        const isSel = hotel.id === selectedId;
        const m = L.marker([hotel.lat, hotel.lng], {
          icon: createHotelIcon(hotel, isSel),
          zIndexOffset: isSel ? 950 : hotel.recommended ? 450 : 200,
        });
        m.bindPopup(buildHotelPopup(hotel), { maxWidth: 295, className: "tesla-popup" });
        m.on("click", () => {
          selectedId = hotel.id;
          if (onSelectCallback) onSelectCallback({ type: "hotel", id: hotel.id });
        });
        m.addTo(hotelGroup);
        hotelMarkers.set(hotel.id, m);
      }
    }
  }

  // Saved custom detours (friend's house, overnight, food, etc.)
  const detourMeta = {
    overnight: { icon: "🏠", label: "Overnight" },
    food: { icon: "🍴", label: "Food" },
    scenic: { icon: "🧭", label: "Scenic" },
    charger: { icon: "⚡", label: "Charger" },
    detour: { icon: "★", label: "Detour" },
  };
  if (customStopGroup && currentCustomStops.length) {
    for (const stop of currentCustomStops) {
      if (!isLoopView && stop.tabId !== currentTab) continue;
      if (Array.isArray(stop.routeCoords) && stop.routeCoords.length >= 2) {
        L.polyline(stop.routeCoords, {
          color: "#0a0c10",
          weight: 7,
          opacity: 0.68,
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(customStopGroup);
        L.polyline(stop.routeCoords, {
          color: "#F59E0B",
          weight: 4,
          opacity: 0.95,
          dashArray: "8 7",
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(customStopGroup);
      }
      const isDone = Boolean(currentChecks[stop.id]);
      const meta = detourMeta[stop.kind] || detourMeta.detour;
      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(stop.address || stop.name)}`;
      const extraPill =
        typeof stop.extraMi === "number" && stop.extraMi > 0
          ? `<span class="tpop-pill">+${stop.extraMi} mi${stop.extraMin ? ` (+${stop.extraMin}m)` : ""}</span>`
          : "";
      const marker = L.marker([stop.lat, stop.lng], {
        icon: L.divIcon({
          className: "tesla-div-icon",
          html: `<div class="tpin tpin-custom-detour${isDone ? " is-done" : ""}${selectedId === stop.id ? " is-selected" : ""}"><span class="tpin-lbl">${isDone ? "✓" : meta.icon}</span></div>`,
          iconSize: [32, 32],
          iconAnchor: [16, 16],
          popupAnchor: [0, -14],
        }),
        zIndexOffset: selectedId === stop.id ? 960 : 520,
      }).bindPopup(
        `<div class="tpop">
          <div class="tpop-title">${esc(stop.name)}</div>
          <div class="tpop-pills">
            <span class="tpop-pill tpop-detour">${esc(meta.label)}</span>
            ${stop.chargeFlag ? `<span class="tpop-pill tpop-charge-${stop.chargeTier === "full" ? "100" : stop.chargeTier === "climb90" ? "90" : "80"}">${esc(stop.chargeFlag)}</span>` : ""}
            ${extraPill}
          </div>
          ${stop.address ? `<div class="tpop-addr">${esc(stop.address)}</div>` : ""}
          ${stop.notes ? `<div class="tpop-notes">${esc(stop.notes)}</div>` : ""}
          <div class="tpop-actions">
            ${stop.address ? `<button type="button" class="tpop-btn" data-copy-address="${esc(stop.address)}">Copy Addr</button>` : ""}
            <a class="tpop-btn tpop-btn-primary" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
          </div>
        </div>`,
        { maxWidth: 295, className: "tesla-popup" }
      );
      marker.on("click", () => {
        selectedId = stop.id;
        if (onSelectCallback) onSelectCallback({ type: "custom", id: stop.id, tabId: stop.tabId });
      });
      marker.addTo(customStopGroup);
      customStopMarkers.set(stop.id, marker);
    }
  }

  renderElevationProfile();
}

function renderElevationProfile() {
  const host = document.getElementById("elevationHud");
  if (!host) return;
  const pts = getElevationSeries(currentTab);
  if (pts.length < 2) {
    host.innerHTML = "";
    return;
  }

  const maxElev = Math.max(...pts.map((p) => p.elevFt), 10500);
  const minElev = 0;
  const peakPt = pts.reduce((a, b) => (b.elevFt > a.elevFt ? b : a), pts[0]);
  const w = 520;
  const h = 68;
  const padX = 14;
  const padY = 12;
  const chartW = w - padX * 2;
  const chartH = h - padY * 2;

  const xy = pts.map((p, i) => {
    const x = padX + (i / (pts.length - 1)) * chartW;
    const y = padY + chartH - ((p.elevFt - minElev) / (maxElev - minElev)) * chartH;
    return { x, y, ...p };
  });

  const linePath = xy
    .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${xy[xy.length - 1].x.toFixed(1)},${(h - 4).toFixed(1)} L${xy[0].x.toFixed(1)},${(h - 4).toFixed(1)} Z`;

  const accent =
    currentTab === "outbound"
      ? "#3E6AE1"
      : currentTab === "ski"
      ? "#22D3EE"
      : currentTab === "return"
      ? "#10B981"
      : "#3E6AE1";

  const dots = xy
    .map((p) => {
      const isPeak = p.elevFt === peakPt.elevFt;
      const r = isPeak ? 4.5 : p.id === selectedId ? 4.5 : 2.6;
      const fill = isPeak ? "#E82127" : p.isPass ? "#F59E0B" : "#f8fafc";
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" fill="${fill}" stroke="#0a0c10" stroke-width="1.2" data-elev-id="${esc(p.id)}" style="cursor:pointer;"><title>${esc(p.name)} · ${p.elevFt.toLocaleString()} ft</title></circle>`;
    })
    .join("");

  const label =
    currentTab === "preflight" || currentTab === "hotels"
      ? "Full Loop Elevation"
      : currentTab === "outbound"
      ? "Outbound Elevation"
      : currentTab === "ski"
      ? "Ski & Dunes Elevation"
      : "Return Elevation";

  host.innerHTML = `
    <div class="elev-header">
      <span class="elev-title">${esc(label)}</span>
      <span class="elev-peak">Peak: <strong>${esc(peakPt.name)}</strong> · ${peakPt.elevFt.toLocaleString()} ft</span>
    </div>
    <svg class="elev-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Route elevation profile">
      <defs>
        <linearGradient id="elevFillGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${accent}" stop-opacity="0.45" />
          <stop offset="100%" stop-color="${accent}" stop-opacity="0.03" />
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#elevFillGrad)" />
      <path d="${linePath}" fill="none" stroke="${accent}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      ${dots}
    </svg>
  `;

  host.querySelectorAll("[data-elev-id]").forEach((dot) => {
    dot.addEventListener("click", () => {
      const id = dot.getAttribute("data-elev-id");
      if (id === CLOUDCROFT_PASS.id && map) {
        map.setView([CLOUDCROFT_PASS.lat, CLOUDCROFT_PASS.lng], 10, { animate: true });
      } else {
        focusWaypoint(id);
      }
    });
  });
}

export function initMap(containerId, { onSelect } = {}) {
  const el = document.getElementById(containerId);
  if (!el) return false;
  if (!window.L) {
    el.innerHTML = `<div class="map-offline-msg">Map unavailable offline — waypoint addresses and Google Maps links still work.</div>`;
    // Saved custom detours (friend's house, overnight, food, etc.)
  const detourMeta = {
    overnight: { icon: "🏠", label: "Overnight" },
    food: { icon: "🍴", label: "Food" },
    scenic: { icon: "🧭", label: "Scenic" },
    charger: { icon: "⚡", label: "Charger" },
    detour: { icon: "★", label: "Detour" },
  };
  if (customStopGroup && currentCustomStops.length) {
    for (const stop of currentCustomStops) {
      if (!isLoopView && stop.tabId !== currentTab) continue;
      if (Array.isArray(stop.routeCoords) && stop.routeCoords.length >= 2) {
        L.polyline(stop.routeCoords, {
          color: "#0a0c10",
          weight: 7,
          opacity: 0.68,
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(customStopGroup);
        L.polyline(stop.routeCoords, {
          color: "#F59E0B",
          weight: 4,
          opacity: 0.95,
          dashArray: "8 7",
          lineCap: "round",
          lineJoin: "round",
          interactive: false,
        }).addTo(customStopGroup);
      }
      const isDone = Boolean(currentChecks[stop.id]);
      const meta = detourMeta[stop.kind] || detourMeta.detour;
      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(stop.address || stop.name)}`;
      const extraPill =
        typeof stop.extraMi === "number" && stop.extraMi > 0
          ? `<span class="tpop-pill">+${stop.extraMi} mi${stop.extraMin ? ` (+${stop.extraMin}m)` : ""}</span>`
          : "";
      const marker = L.marker([stop.lat, stop.lng], {
        icon: L.divIcon({
          className: "tesla-div-icon",
          html: `<div class="tpin tpin-custom-detour${isDone ? " is-done" : ""}${selectedId === stop.id ? " is-selected" : ""}"><span class="tpin-lbl">${isDone ? "✓" : meta.icon}</span></div>`,
          iconSize: [32, 32],
          iconAnchor: [16, 16],
          popupAnchor: [0, -14],
        }),
        zIndexOffset: selectedId === stop.id ? 960 : 520,
      }).bindPopup(
        `<div class="tpop">
          <div class="tpop-title">${esc(stop.name)}</div>
          <div class="tpop-pills">
            <span class="tpop-pill tpop-detour">${esc(meta.label)}</span>
            ${stop.chargeFlag ? `<span class="tpop-pill tpop-charge-${stop.chargeTier === "full" ? "100" : stop.chargeTier === "climb90" ? "90" : "80"}">${esc(stop.chargeFlag)}</span>` : ""}
            ${extraPill}
          </div>
          ${stop.address ? `<div class="tpop-addr">${esc(stop.address)}</div>` : ""}
          ${stop.notes ? `<div class="tpop-notes">${esc(stop.notes)}</div>` : ""}
          <div class="tpop-actions">
            ${stop.address ? `<button type="button" class="tpop-btn" data-copy-address="${esc(stop.address)}">Copy Addr</button>` : ""}
            <a class="tpop-btn tpop-btn-primary" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
          </div>
        </div>`,
        { maxWidth: 295, className: "tesla-popup" }
      );
      marker.on("click", () => {
        selectedId = stop.id;
        if (onSelectCallback) onSelectCallback({ type: "custom", id: stop.id, tabId: stop.tabId });
      });
      marker.addTo(customStopGroup);
      customStopMarkers.set(stop.id, marker);
    }
  }

  renderElevationProfile();
    return false;
  }

  onSelectCallback = onSelect || null;
  const L = window.L;

  map = L.map(containerId, {
    center: [32.95, -102.2],
    zoom: 6,
    zoomControl: true,
    attributionControl: true,
  });

  map.zoomControl.setPosition("topright");

  darkLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
    className: "tesla-dark-tiles",
  });

  satLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri",
      maxZoom: 19,
    }
  );

  satLabelsLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 19,
      opacity: 0.9,
    }
  );

  darkLayer.addTo(map);
  rangeGroup = L.layerGroup().addTo(map);
  zoneChargerGroup = L.layerGroup().addTo(map);
  routeGroup = L.layerGroup().addTo(map);
  avoidGroup = L.layerGroup().addTo(map);
  fallbackGroup = L.layerGroup().addTo(map);
  customStopGroup = L.layerGroup().addTo(map);
  detourGroup = L.layerGroup().addTo(map);
  markerGroup = L.layerGroup().addTo(map);
  hotelGroup = L.layerGroup().addTo(map);

  map.on("dragstart", () => {
    autoFollow = false;
  });

  renderRoutesAndMarkers();
  fitFullLoop();
  return true;
}

export function updateMapState(activeTab, checks, nextSelectedId = null, customStops = null) {
  const tabChanged = activeTab !== currentTab;
  currentTab = activeTab;
  currentChecks = checks || {};
  if (nextSelectedId !== null) selectedId = nextSelectedId;
  if (Array.isArray(customStops)) currentCustomStops = customStops;
  renderRoutesAndMarkers();
  if (tabChanged) {
    fitActiveRoute();
  }
}

export function focusCustomStop(stopId) {
  if (!map) return;
  const stop = currentCustomStops.find((s) => s.id === stopId);
  if (!stop) return;
  selectedId = stopId;
  renderRoutesAndMarkers();
  map.setView([stop.lat, stop.lng], 12, { animate: true });
  const marker = customStopMarkers.get(stopId);
  if (marker) {
    setTimeout(() => marker.openPopup(), 220);
  }
}

export function fitFullLoop() {
  if (!map || !window.L) return;
  const pts = getAllWaypoints().map((w) => [w.lat, w.lng]);
  if (showFallback) {
    FALLBACK_ROUTE.stops.forEach((s) => pts.push([s.lat, s.lng]));
  }
  if (pts.length) {
    map.fitBounds(window.L.latLngBounds(pts), { padding: [36, 36], maxZoom: 10 });
  }
}

export function fitActiveRoute() {
  if (!map || !window.L) return;
  if (currentTab === "preflight") {
    fitFullLoop();
    return;
  }
  if (currentTab === "hotels") {
    const pts = HOTEL_GROUPS.flatMap((g) => g.hotels.map((h) => [h.lat, h.lng]));
    if (pts.length) {
      map.fitBounds(window.L.latLngBounds(pts), { padding: [48, 48], maxZoom: 9 });
    }
    return;
  }
  const pts = getTabRouteCoords(currentTab);
  if (pts.length) {
    map.fitBounds(window.L.latLngBounds(pts), { padding: [44, 44], maxZoom: 11 });
  }
}

export function focusWaypoint(wpId) {
  if (!map) return;
  selectedId = wpId;
  const wp = getAllWaypoints().find((w) => w.id === wpId);
  if (!wp) return;
  renderRoutesAndMarkers();
  map.setView([wp.lat, wp.lng], Math.max(map.getZoom(), 9), { animate: true });
  const marker = waypointMarkers.get(wpId);
  if (marker) {
    setTimeout(() => marker.openPopup(), 220);
  }
}

export function focusHotel(hotelId) {
  if (!map) return;
  selectedId = hotelId;
  showHotels = true;
  let found = null;
  for (const g of HOTEL_GROUPS) {
    const h = g.hotels.find((x) => x.id === hotelId);
    if (h) found = h;
  }
  if (!found) return;
  renderRoutesAndMarkers();
  map.setView([found.lat, found.lng], 12, { animate: true });
  const marker = hotelMarkers.get(hotelId);
  if (marker) {
    setTimeout(() => marker.openPopup(), 220);
  }
}

export function setBaseLayer(mode) {
  if (!map) return activeBase;
  activeBase = mode === "sat" ? "sat" : "dark";
  if (activeBase === "sat") {
    if (map.hasLayer(darkLayer)) map.removeLayer(darkLayer);
    if (!map.hasLayer(satLayer)) satLayer.addTo(map);
    if (!map.hasLayer(satLabelsLayer)) satLabelsLayer.addTo(map);
  } else {
    if (map.hasLayer(satLayer)) map.removeLayer(satLayer);
    if (map.hasLayer(satLabelsLayer)) map.removeLayer(satLabelsLayer);
    if (!map.hasLayer(darkLayer)) darkLayer.addTo(map);
  }
  return activeBase;
}

export function toggleFallback() {
  showFallback = !showFallback;
  renderRoutesAndMarkers();
  if (showFallback && map && window.L) {
    const pts = FALLBACK_ROUTE.stops.map((s) => [s.lat, s.lng]);
    map.fitBounds(window.L.latLngBounds(pts), { padding: [50, 50], maxZoom: 9 });
  }
  return showFallback;
}

export function toggleHotels() {
  showHotels = !showHotels;
  renderRoutesAndMarkers();
  return showHotels;
}

function haversineMi(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function findNearestRoutePoint(lat, lng) {
  const keys = ["outbound", "ski", "return", "rioGrandeSpur"];
  let bestDist = Infinity;
  let bestPt = null;
  for (const key of keys) {
    const pts = ROAD_ROUTES?.[key];
    if (!Array.isArray(pts)) continue;
    for (let i = 0; i < pts.length; i++) {
      const [pLat, pLng] = pts[i];
      const d = haversineMi(lat, lng, pLat, pLng);
      if (d < bestDist) {
        bestDist = d;
        bestPt = [pLat, pLng];
      }
    }
  }
  for (const stop of currentCustomStops) {
    if (Array.isArray(stop.routeCoords)) {
      for (let i = 0; i < stop.routeCoords.length; i++) {
        const [pLat, pLng] = stop.routeCoords[i];
        const d = haversineMi(lat, lng, pLat, pLng);
        if (d < bestDist) {
          bestDist = d;
          bestPt = [pLat, pLng];
        }
      }
    }
    if (typeof stop.lat === "number" && typeof stop.lng === "number") {
      const d = haversineMi(lat, lng, stop.lat, stop.lng);
      if (d < bestDist) {
        bestDist = d;
        bestPt = [stop.lat, stop.lng];
      }
    }
  }
  return bestPt ? { distMi: bestDist, lat: bestPt[0], lng: bestPt[1] } : null;
}

function setDetourHud(text) {
  const el = document.getElementById("detourHud");
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

function clearDetourRoute() {
  if (detourAbort) {
    detourAbort.abort();
    detourAbort = null;
  }
  if (detourGroup) detourGroup.clearLayers();
  lastDetourFetchAt = 0;
  lastDetourPos = null;
  setDetourHud("");
}

function drawDetourPolyline(coords) {
  if (!detourGroup || !window.L || coords.length < 2) return;
  detourGroup.clearLayers();
  window.L.polyline(coords, {
    color: "#0a0c10",
    weight: 8,
    opacity: 0.75,
    lineCap: "round",
    lineJoin: "round",
    interactive: false,
  }).addTo(detourGroup);
  window.L.polyline(coords, {
    color: "#F59E0B",
    weight: 4.5,
    opacity: 0.96,
    dashArray: "10 8",
    lineCap: "round",
    lineJoin: "round",
    interactive: false,
  }).addTo(detourGroup);
}

async function updateDetourGuidance(lat, lng) {
  if (rangeOverlayActive) return;
  const startWp = ROUTE_LEGS.outbound?.[0]?.waypoints?.[0];
  const atStart = Boolean(
    startWp &&
      typeof startWp.lat === "number" &&
      typeof startWp.lng === "number" &&
      haversineMi(lat, lng, startWp.lat, startWp.lng) <= 0.5
  );
  const nearest = findNearestRoutePoint(lat, lng);
  if (!nearest) return;
  if (nearest.distMi <= 0.15) {
    clearDetourRoute();
    return;
  }
  if (nearest.distMi <= 0.25) return;

  const now = Date.now();
  const movedMi = lastDetourPos
    ? haversineMi(lastDetourPos.lat, lastDetourPos.lng, lat, lng)
    : Infinity;
  if (now - lastDetourFetchAt < 20000 && movedMi < 0.15) return;

  lastDetourFetchAt = now;
  lastDetourPos = { lat, lng };
  if (detourAbort) detourAbort.abort();
  const ctrl = new AbortController();
  detourAbort = ctrl;

  const url = `https://router.project-osrm.org/route/v1/driving/${lng.toFixed(5)},${lat.toFixed(5)};${nearest.lng.toFixed(5)},${nearest.lat.toFixed(5)}?overview=full&geometries=geojson`;
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`OSRM ${resp.status}`);
    const data = await resp.json();
    const route = data?.routes?.[0];
    if (!route?.geometry?.coordinates?.length) throw new Error("Empty route");
    const coords = route.geometry.coordinates.map(([pLng, pLat]) => [pLat, pLng]);
    if (detourAbort !== ctrl) return;
    drawDetourPolyline(coords);
    const distMi = route.distance / 1609.344;
    const minEta = Math.max(1, Math.round(route.duration / 60));
    setDetourHud(
      atStart
        ? `↪ To route · ${distMi.toFixed(1)} mi (${minEta} min)`
        : `↪ Detour · ${distMi.toFixed(1)} mi (${minEta} min) back to route`
    );
  } catch (err) {
    if (err?.name === "AbortError" || detourAbort !== ctrl) return;
    // Offline fallback: draw direct dashed amber guide back to nearest route point
    drawDetourPolyline([
      [lat, lng],
      [nearest.lat, nearest.lng],
    ]);
    setDetourHud(
      atStart
        ? `↪ To route · ${nearest.distMi.toFixed(1)} mi`
        : `↪ Detour · ${nearest.distMi.toFixed(1)} mi back to route`
    );
  }
}

function buildTeslaArrowHtml(heading) {
  const deg = Number.isFinite(heading) ? heading : 0;
  return `<div class="tpin-tesla-arrow" style="transform: rotate(${deg}deg);" aria-label="Live vehicle position">
    <svg width="36" height="36" viewBox="0 0 36 36" fill="none">
      <path d="M18 3 L31 30 L18 24.5 L5 30 Z" fill="#E82127" stroke="#FFFFFF" stroke-width="2.8" stroke-linejoin="round"/>
    </svg>
  </div>`;
}

export function enableAutoFollow() {
  autoFollow = true;
}

export function updateCarPosition(lat, lng, info = {}) {
  if (!map || !window.L || typeof lat !== "number" || typeof lng !== "number") return;
  const heading = typeof info.heading === "number" && Number.isFinite(info.heading) ? info.heading : 0;
  const popupHtml = `
    <div class="tpop">
      <div class="tpop-title">${esc(info.carName || info.source || "Live Vehicle")}</div>
      <div class="tpop-pills">
        ${typeof info.soc === "number" ? `<span class="tpop-pill tpop-soc">${info.soc}% SoC</span>` : ""}
        ${typeof info.speedMph === "number" ? `<span class="tpop-pill">${info.speedMph} mph</span>` : ""}
        ${info.chargerPower > 0 ? `<span class="tpop-pill tpop-power">⚡ ${info.chargerPower} kW</span>` : ""}
        ${info.state ? `<span class="tpop-pill">${esc(info.state)}</span>` : ""}
      </div>
      <div class="tpop-notes">${lat.toFixed(4)}, ${lng.toFixed(4)}${typeof info.outsideTempF === "number" ? ` · ${info.outsideTempF}°F` : ""}</div>
    </div>
  `;
  if (!gpsMarker || !gpsMarker._isTeslaArrow) {
    if (gpsMarker) map.removeLayer(gpsMarker);
    gpsMarker = window.L.marker([lat, lng], {
      icon: window.L.divIcon({
        className: "tesla-div-icon",
        html: buildTeslaArrowHtml(heading),
        iconSize: [36, 36],
        iconAnchor: [18, 18],
      }),
      zIndexOffset: 1000,
    })
      .bindPopup(popupHtml, { className: "tesla-popup" })
      .addTo(map);
    gpsMarker._isTeslaArrow = true;
  } else {
    gpsMarker.setLatLng([lat, lng]);
    gpsMarker.setPopupContent(popupHtml);
    const arrowEl = gpsMarker.getElement()?.querySelector(".tpin-tesla-arrow");
    if (arrowEl) {
      arrowEl.style.transform = `rotate(${heading}deg)`;
    }
  }

  if (autoFollow) {
    if (!hasCenteredOnCar) {
      hasCenteredOnCar = true;
      map.setView([lat, lng], Math.max(map.getZoom(), 11), { animate: true });
    } else {
      map.panTo([lat, lng], { animate: true, duration: 0.6 });
    }
  }

  updateDetourGuidance(lat, lng);
}

function splitRouteByDistance(coords, safeMi, maxMi) {
  const greenCoords = [];
  const amberCoords = [];
  const redCoords = [];
  let safePoint = null;
  let maxPoint = null;
  if (!Array.isArray(coords) || coords.length < 2) {
    return { greenCoords, amberCoords, redCoords, safePoint, maxPoint };
  }

  let cum = 0;
  const lerpPt = (a, b, frac) => [
    a[0] + (b[0] - a[0]) * frac,
    a[1] + (b[1] - a[1]) * frac,
  ];
  const pushUnique = (arr, pt) => {
    const prev = arr[arr.length - 1];
    if (!prev || prev[0] !== pt[0] || prev[1] !== pt[1]) arr.push(pt);
  };

  if (safeMi > 0) pushUnique(greenCoords, coords[0]);
  else if (maxMi > 0) pushUnique(amberCoords, coords[0]);
  else pushUnique(redCoords, coords[0]);

  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const seg = haversineMi(a[0], a[1], b[0], b[1]);
    const nextCum = cum + seg;

    if (seg > 0 && !safePoint && cum < safeMi && nextCum >= safeMi) {
      safePoint = lerpPt(a, b, (safeMi - cum) / seg);
      pushUnique(greenCoords, safePoint);
      pushUnique(amberCoords, safePoint);
    }
    if (seg > 0 && !maxPoint && cum < maxMi && nextCum >= maxMi) {
      maxPoint = lerpPt(a, b, (maxMi - cum) / seg);
      if (safeMi >= maxMi) pushUnique(greenCoords, maxPoint);
      else pushUnique(amberCoords, maxPoint);
      pushUnique(redCoords, maxPoint);
    }

    if (nextCum <= safeMi) pushUnique(greenCoords, b);
    else if (nextCum <= maxMi) pushUnique(amberCoords, b);
    else pushUnique(redCoords, b);

    cum = nextCum;
  }

  return { greenCoords, amberCoords, redCoords, safePoint, maxPoint };
}

function pointAtRouteDistance(coords, targetMi) {
  if (!Array.isArray(coords) || coords.length < 2 || !(targetMi > 0)) return null;
  let cum = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const seg = haversineMi(a[0], a[1], b[0], b[1]);
    if (seg > 0 && cum + seg >= targetMi) {
      const f = (targetMi - cum) / seg;
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    }
    cum += seg;
  }
  return null;
}

export function clearRangeOverlay() {
  rangeOverlayActive = false;
  if (rangeGroup) rangeGroup.clearLayers();
  if (zoneChargerGroup) zoneChargerGroup.clearLayers();
  zoneChargerMarkers.clear();
  lastZoneChargersKey = "";
}

export function focusZoneCharger(scId) {
  if (!map || !scId) return;
  const m = zoneChargerMarkers.get(scId);
  if (!m) return;
  autoFollow = false;
  map.setView(m.getLatLng(), Math.max(map.getZoom(), 11), { animate: true });
  m.openPopup();
}

export function updateRangeOverlay(data) {
  if (!map || !window.L || !rangeGroup) return;
  rangeGroup.clearLayers();
  rangeOverlayActive = Boolean(data && data.enabled && typeof data.lat === "number" && typeof data.lng === "number");
  if (!rangeOverlayActive) {
    if (zoneChargerGroup) zoneChargerGroup.clearLayers();
    zoneChargerMarkers.clear();
    lastZoneChargersKey = "";
    return;
  }
  clearDetourRoute();

  const L = window.L;
  const MI_TO_M = 1609.344;
  const ROAD_TO_AIR = 0.86;

  // Translucent green range bubbles (outer 0% max, inner 10% safe reserve)
  if (typeof data.maxReachMi === "number" && data.maxReachMi > 0) {
    L.circle([data.lat, data.lng], {
      radius: data.maxReachMi * ROAD_TO_AIR * MI_TO_M,
      color: "#10B981",
      weight: 1.5,
      opacity: 0.7,
      dashArray: "6 6",
      fillColor: "#10B981",
      fillOpacity: 0.08,
      interactive: false,
    }).addTo(rangeGroup);
  }
  if (typeof data.safeReachMi === "number" && data.safeReachMi > 0) {
    L.circle([data.lat, data.lng], {
      radius: data.safeReachMi * ROAD_TO_AIR * MI_TO_M,
      color: "#22C55E",
      weight: 2,
      opacity: 0.85,
      fillColor: "#22C55E",
      fillOpacity: 0.13,
      interactive: false,
    }).addTo(rangeGroup);
  }
  // Subtle 20% ring when destination cannot be reached comfortably
  if (data.arrivalSoc < 20 && typeof data.reach20Mi === "number" && data.reach20Mi > 0) {
    L.circle([data.lat, data.lng], {
      radius: data.reach20Mi * ROAD_TO_AIR * MI_TO_M,
      color: "#38BDF8",
      weight: 1.5,
      opacity: 0.55,
      dashArray: "4 6",
      fillColor: "#38BDF8",
      fillOpacity: 0.03,
      interactive: false,
    }).addTo(rangeGroup);
  }

  // Color-coded route reach to the selected destination
  if (Array.isArray(data.routeCoords) && data.routeCoords.length >= 2) {
    const { greenCoords, amberCoords, redCoords, safePoint } = splitRouteByDistance(
      data.routeCoords,
      data.safeReachMi || 0,
      data.maxReachMi || 0
    );
    if (greenCoords.length >= 2) {
      L.polyline(greenCoords, {
        color: "#22C55E",
        weight: 5,
        opacity: 0.94,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(rangeGroup);
    }
    if (amberCoords.length >= 2) {
      L.polyline(amberCoords, {
        color: "#F59E0B",
        weight: 5,
        opacity: 0.94,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(rangeGroup);
    }
    if (redCoords.length >= 2) {
      L.polyline(redCoords, {
        color: "#EF4444",
        weight: 5,
        opacity: 0.94,
        dashArray: "8 8",
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(rangeGroup);
    }
    if (data.arrivalSoc < 20 && typeof data.reach20Mi === "number" && data.reach20Mi > 15 && data.distMi > data.reach20Mi) {
      const pt20 = pointAtRouteDistance(data.routeCoords, data.reach20Mi);
      if (pt20) {
        L.marker(pt20, {
          icon: L.divIcon({
            className: "tesla-div-icon",
            html: `<div class="tpin tpin-range-limit tpin-range-20">⚡ 20% left · ${Math.round(data.reach20Mi)} mi</div>`,
            iconSize: [122, 24],
            iconAnchor: [61, 12],
          }),
          interactive: false,
          zIndexOffset: 790,
        }).addTo(rangeGroup);
      }
    }
    if (safePoint && data.distMi > (data.safeReachMi || 0)) {
      L.marker(safePoint, {
        icon: L.divIcon({
          className: "tesla-div-icon",
          html: `<div class="tpin tpin-range-limit">⚡ 10% left · ${Math.round(data.safeReachMi)} mi</div>`,
          iconSize: [122, 24],
          iconAnchor: [61, 12],
        }),
        interactive: false,
        zIndexOffset: 800,
      }).addTo(rangeGroup);
    }
  }

  // Interactive 10%–20% zone Supercharger pins (rebuilt only when list/SoC changes so open popups stay open)
  if (zoneChargerGroup) {
    const chargers = Array.isArray(data.zoneChargers) ? data.zoneChargers : [];
    const nextKey = chargers.map((c) => `${c.id}:${c.arrivalSoc}`).join("|");
    if (nextKey !== lastZoneChargersKey) {
      lastZoneChargersKey = nextKey;
      zoneChargerGroup.clearLayers();
      zoneChargerMarkers.clear();
      for (const sc of chargers) {
        const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(sc.address || sc.name)}`;
        const detourNote = sc.detourMi <= 1.5 ? "Right on route" : `~${sc.detourMi} mi off route`;
        const marker = L.marker([sc.lat, sc.lng], {
          icon: L.divIcon({
            className: "tesla-div-icon",
            html: `<div class="tpin tpin-sc-zone${sc.inCoreBand ? " is-core" : ""}"><span class="tpin-sc-bolt">⚡</span><span>${sc.kw}</span><span class="tpin-sc-soc">${sc.arrivalSoc}%</span></div>`,
            iconSize: [74, 24],
            iconAnchor: [37, 12],
            popupAnchor: [0, -12],
          }),
          zIndexOffset: sc.inCoreBand ? 860 : 820,
        }).bindPopup(
          `<div class="tpop">
            <div class="tpop-title">${esc(sc.name)}</div>
            <div class="tpop-pills">
              <span class="tpop-pill tpop-power">⚡ ${sc.kw} kW</span>
              <span class="tpop-pill">${sc.stalls} stalls</span>
              <span class="tpop-pill tpop-soc">Arrive ~${sc.arrivalSoc}%</span>
              <span class="tpop-pill">~${sc.estDriveMi} mi</span>
            </div>
            <div class="tpop-notes">10–20% battery zone · ${esc(detourNote)}</div>
            ${sc.address ? `<div class="tpop-addr">${esc(sc.address)}</div>` : ""}
            <div class="tpop-actions">
              <button type="button" class="tpop-btn tpop-btn-add" data-add-zone-sc="${esc(sc.id)}">+ Add Detour</button>
              ${sc.address ? `<button type="button" class="tpop-btn" data-copy-address="${esc(sc.address)}">Copy Addr</button>` : ""}
              <a class="tpop-btn tpop-btn-primary" href="${mapsUrl}" target="_blank" rel="noopener noreferrer">Maps ↗</a>
            </div>
          </div>`,
          { maxWidth: 295, className: "tesla-popup" }
        );
        marker.addTo(zoneChargerGroup);
        zoneChargerMarkers.set(sc.id, marker);
      }
    }
  }
}

export function fitRangeView(pointsOrLat, lng, destLat, destLng) {
  if (!map || !window.L) return;
  autoFollow = false;
  let pts;
  if (Array.isArray(pointsOrLat)) {
    pts = pointsOrLat.filter(
      (p) => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number"
    );
  } else {
    pts = [
      [pointsOrLat, lng],
      [destLat, destLng],
    ];
  }
  if (pts.length < 2) return;
  const bounds = window.L.latLngBounds(pts);
  map.fitBounds(bounds, { padding: [54, 54], maxZoom: 11 });
}

export function clearCarPosition() {
  if (gpsMarker && map) {
    map.removeLayer(gpsMarker);
  }
  gpsMarker = null;
  hasCenteredOnCar = false;
  clearDetourRoute();
  clearRangeOverlay();
}

export function locateCar(onStatus) {
  if (!navigator.geolocation) {
    if (onStatus) onStatus("GPS not supported in this browser");
    return;
  }
  if (onStatus) onStatus("Locating vehicle…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      if (map && window.L) {
        if (gpsMarker) map.removeLayer(gpsMarker);
        gpsMarker = window.L.marker([latitude, longitude], {
          icon: window.L.divIcon({
            className: "tesla-div-icon",
            html: `<div class="tpin-gps"><span class="tpin-gps-pulse"></span><span class="tpin-gps-dot"></span></div>`,
            iconSize: [24, 24],
            iconAnchor: [12, 12],
          }),
          zIndexOffset: 1000,
        })
          .bindPopup(`<div class="tpop"><div class="tpop-title">Current Position</div><div class="tpop-notes">${latitude.toFixed(4)}, ${longitude.toFixed(4)}</div></div>`, { className: "tesla-popup" })
          .addTo(map);
        map.setView([latitude, longitude], 10, { animate: true });
      }
      if (onStatus) onStatus("Centered on GPS position");
    },
    () => {
      if (onStatus) onStatus("Location permission denied or unavailable");
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
}

export function invalidateSize() {
  if (map) {
    setTimeout(() => map.invalidateSize(), 120);
  }
}
