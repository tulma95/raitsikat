// Stop layer + on-click departures popup.
//
// /stops is fetched once at startup. Each stop becomes a small circle marker
// in `stopsPane`. The layer is attached only at zoom >= 14 so the dots don't
// clutter the city-wide view. Clicking a stop opens a popup that fetches
// /departures?id=<id> on open and refreshes while open. Stop interactions are independent of
// the chip filter / line-isolation state.

import L from "leaflet";
import { map, stopsLayer } from "./map.ts";
import { formatDeparture, visibleDepartures } from "./pure.ts";
import { activeMode } from "./mode.ts";
import { t } from "./i18n.ts";
import type { Mode } from "../../server/types.ts";
import type { TramStop, Departure } from "./types.ts";
import { isTramStop, isDeparture } from "./types.ts";
import { startDepartureRefresh } from "./departure-refresh.ts";

// Hide departures further than this in the future, except the first
// MIN_DEPARTURES. The row count is bounded server-side (numberOfDepartures: 6
// in digitransit-client.ts).
const DEPARTURE_HORIZON_MS = 15 * 60_000;
const MIN_DEPARTURES = 3;

// Canvas hit-testing pads each dot by `tolerance` px, so the 8px stop dots get
// a finger-sized (~40px) tap target without growing visually.
const stopRenderer = L.canvas({ pane: "stopsPane", tolerance: 15 });

// Keep auto-panned popups clear of the fixed top bar and the bottom chip tray.
function popupPadding(): { tl: L.PointTuple; br: L.PointTuple } {
  const mapRect = map.getContainer().getBoundingClientRect();
  const top = document.getElementById("topbar")?.getBoundingClientRect();
  const sheet = document.getElementById("sheet")?.getBoundingClientRect();
  const overlapsMap = (r: DOMRect) => r.left < mapRect.right && r.right > mapRect.left;
  const padTop = top && overlapsMap(top) ? top.bottom - mapRect.top : 0;
  const padBottom = sheet && overlapsMap(sheet) ? mapRect.bottom - sheet.top : 0;
  return { tl: [10, Math.max(0, padTop) + 10], br: [10, Math.max(0, padBottom) + 10] };
}

function buildStopPopupRoot(stop: TramStop): HTMLElement {
  const root = document.createElement("div");
  root.className = "tram-stop-popup";

  const name = document.createElement("div");
  name.className = "tram-stop-popup__name";
  name.textContent = stop.name || t("unknownStop");
  root.appendChild(name);

  if (stop.code) {
    const code = document.createElement("div");
    code.className = "tram-stop-popup__code";
    code.textContent = stop.code;
    root.appendChild(code);
  }

  const list = document.createElement("div");
  list.className = "tram-stop-popup__list";
  root.appendChild(list);

  return root;
}

function renderPlaceholder(list: HTMLElement, text: string): void {
  list.replaceChildren();
  const placeholder = document.createElement("div");
  placeholder.className = "tram-stop-popup__placeholder";
  placeholder.textContent = text;
  list.appendChild(placeholder);
}

function renderDepartures(list: HTMLElement, departures: Departure[]): void {
  list.replaceChildren();
  const now = Date.now();
  const visible = visibleDepartures(departures ?? [], now, DEPARTURE_HORIZON_MS, MIN_DEPARTURES);
  if (visible.length === 0) {
    renderPlaceholder(list, t("noDepartures"));
    return;
  }
  for (const d of visible) {
    const row = document.createElement("div");
    row.className = "tram-stop-popup__row";

    const line = document.createElement("span");
    line.className = "tram-stop-popup__line";
    line.textContent = d.line ?? "";
    row.appendChild(line);

    const time = document.createElement("span");
    time.className = "tram-stop-popup__time";
    time.textContent = formatDeparture(Number(d.departureAt), now, {
      now: t("departureNow"),
      inMin: t("departureInMin"),
    });
    row.appendChild(time);

    list.appendChild(row);
  }
}

// circleMarker uses a fixed pixel radius, so without this the dots would
// shrink relative to the map as the user zooms in. Step up the radius (and
// the ring weight proportionally) so a stop looks like the same physical
// thing on the ground at every zoom level we show it at.
function radiusForZoom(zoom: number): number {
  return 4 + Math.max(0, zoom - 14) * 1.5;
}
function weightForZoom(zoom: number): number {
  return 1.5 + Math.max(0, zoom - 14) * 0.25;
}

function buildStopMarker(stop: TramStop, mode: Mode): L.CircleMarker {
  // Cream fill + dark ring reads as "transit stop" against both the dark
  // toned tiles and any lighter regions (parks, water labels). Small enough
  // to stay visual furniture; the ring keeps it legible at any zoom.
  const zoom = map.getZoom();
  const marker = L.circleMarker([stop.lat, stop.lon], {
    pane: "stopsPane",
    renderer: stopRenderer,
    radius: radiusForZoom(zoom),
    weight: weightForZoom(zoom),
    color: "#0d0f12",
    fillColor: "#ecece6",
    fillOpacity: 1,
  });

  let stopRefresh: (() => void) | null = null;
  const disposeRefresh = () => {
    stopRefresh?.();
    stopRefresh = null;
  };
  marker.on("popupclose remove", disposeRefresh);

  // Registered before bindPopup so it runs before the popup opens and pans.
  marker.on("click", () => {
    const popup = marker.getPopup();
    if (!popup) return;
    const { tl, br } = popupPadding();
    popup.options.autoPanPaddingTopLeft = tl;
    popup.options.autoPanPaddingBottomRight = br;
  });

  marker.bindPopup(
    () => buildStopPopupRoot(stop),
    {
      className: "tram-stop-popup-wrap",
      autoPan: true,
      closeButton: true,
      maxWidth: 260,
      minWidth: 0,
      // Tip anchors to the marker. Leaflet's default [0, 7] leaves a visible
      // gap between the arrow and the small circleMarker; zero it out.
      offset: [0, 0],
    },
  );

  marker.on("popupopen", (ev) => {
    disposeRefresh();
    if (!("popup" in ev) || !(ev.popup instanceof L.Popup)) return;
    const popupEl = ev.popup.getElement();
    if (!popupEl) return;
    const list = popupEl.querySelector<HTMLElement>(".tram-stop-popup__list");
    if (!list) return;

    renderPlaceholder(list, t("loading"));
    stopRefresh = startDepartureRefresh({
      load: async (signal) => {
        const res = await fetch(`/${mode}/departures?id=${encodeURIComponent(stop.id)}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`departures fetch failed: ${res.status}`);
        const departures: unknown = await res.json();
        if (!Array.isArray(departures)) throw new Error("Invalid departures response");
        return departures.filter(isDeparture);
      },
      render: (departures) => renderDepartures(list, departures),
      error: () => renderPlaceholder(list, t("departuresError")),
    });
  });

  return marker;
}

function syncStopLayer(): void {
  const zoom = map.getZoom();
  const shouldShow = zoom >= 14;
  if (shouldShow && !map.hasLayer(stopsLayer)) stopsLayer.addTo(map);
  if (!shouldShow && map.hasLayer(stopsLayer)) map.removeLayer(stopsLayer);
  if (!shouldShow) return;
  const radius = radiusForZoom(zoom);
  const weight = weightForZoom(zoom);
  stopsLayer.eachLayer((m) => {
    if (!(m instanceof L.CircleMarker)) return;
    m.setRadius(radius);
    m.setStyle({ weight });
  });
}

// If /stops responds before the server-side warmup has populated the cache,
// the response is an empty array (or the fetch fails outright). Retry once
// after a short delay so a user who lands during the cold-boot window
// doesn't have to refresh.
const STOPS_RETRY_DELAY_MS = 30_000;

// Generation counter, bumped by clearStops (mode switch). `mode !==
// activeMode` alone isn't enough: tram → bus → tram while a fetch or the
// retry timer is in flight would pass that check and add the same stop set
// twice. Mirrors the per-request invalidation in route-overlay.ts.
let stopsGeneration = 0;
let stopsRetryTimer: ReturnType<typeof setTimeout> | null = null;

function loadStops(mode: Mode, retried: boolean): void {
  const myGeneration = stopsGeneration;
  const scheduleRetry = () => {
    if (retried || stopsRetryTimer !== null) return;
    stopsRetryTimer = setTimeout(() => {
      stopsRetryTimer = null;
      if (myGeneration !== stopsGeneration) return;
      loadStops(mode, true);
    }, STOPS_RETRY_DELAY_MS);
  };
  fetch(`/${mode}/stops`)
    .then((res) => (res.ok ? res.json() : []))
    .then((stops: unknown) => {
      // A mode switch happened during the in-flight fetch — drop these
      // stops, they belong to a stale generation.
      if (myGeneration !== stopsGeneration) return;
      if (!Array.isArray(stops) || stops.length === 0) {
        scheduleRetry();
        return;
      }
      for (const stop of stops) {
        if (!isTramStop(stop)) continue;
        buildStopMarker(stop, mode).addTo(stopsLayer);
      }
      syncStopLayer();
    })
    .catch(() => {
      // /stops is best-effort — no error UI, but give it the same single
      // retry as the cold-boot empty response.
      if (myGeneration !== stopsGeneration) return;
      scheduleRetry();
    });
}

// Drop every stop marker. Used on mode switch — the next initStops() pulls
// the new mode's stop set.
export function clearStops(): void {
  stopsGeneration++;
  if (stopsRetryTimer !== null) {
    clearTimeout(stopsRetryTimer);
    stopsRetryTimer = null;
  }
  stopsLayer.clearLayers();
}

let zoomHandlerInstalled = false;

export function initStops(): void {
  if (!zoomHandlerInstalled) {
    map.on("zoomend", syncStopLayer);
    zoomHandlerInstalled = true;
  }
  loadStops(activeMode, false);
}
