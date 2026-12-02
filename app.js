'use strict';

// ==========================================
// 0. SMALL HELPERS
// ==========================================
const $ = (id) => document.getElementById(id);

function debounce(fn, ms) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// Safe JSON read from localStorage
function readJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; }
    catch (e) { return fallback; }
}

// Haversine distance in km
function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371, rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ==========================================
// 1. SETTINGS + FARE ENGINE (one source of truth)
// ==========================================
// <pure>
const DEFAULTS = { name: 'Ko Ye Taxi', phone: '09426493419', base: 1500, km: 1400, minFare: 2000, nExtra: 1000, nStart: 20, nEnd: 6, wait: 0 };
// Same localStorage keys as before, so saved settings carry over.
const KEYS = { name: 'taxi_name', phone: 'taxi_phone', base: 'taxi_base', km: 'taxi_km', minFare: 'taxi_min_fare', nExtra: 'taxi_n_extra', nStart: 'taxi_n_start', nEnd: 'taxi_n_end', wait: 'taxi_wait' };

function loadSettings() {
    const s = {};
    for (const k in DEFAULTS) {
        const raw = localStorage.getItem(KEYS[k]);
        if (k === 'phone' || k === 'name') { s[k] = raw || DEFAULTS[k]; continue; }
        const n = parseInt(raw, 10);
        s[k] = Number.isFinite(n) ? n : DEFAULTS[k];
    }
    return s;
}
let settings = loadSettings();

// Fare rules are unchanged: <=12 km has no base fare, >12 km adds it.
function computeFare(dist, date = new Date(), waitMin = 0) {
    const s = settings;
    const base = dist <= 0.5 ? 0 : s.base;
    const distCharge = dist * s.km;
    const hr = date.getHours();
    const night = s.nStart > s.nEnd ? (hr >= s.nStart || hr < s.nEnd) : (hr >= s.nStart && hr < s.nEnd);
    const nightFee = night ? s.nExtra : 0;
    const waitCharge = Math.round(waitMin * s.wait);
    let raw = base + distCharge + nightFee + waitCharge;
    const minApplied = raw < s.minFare;
    if (minApplied) raw = s.minFare;
    // round UP to nearest 100 (epsilon stops float noise turning 4500.0000001 into 4600)
    const total = Math.ceil((raw - 1e-6) / 100) * 100;
    return { total, base, distCharge, nightFee, waitCharge, night, minApplied };
}

// ==========================================
// 2. LOCAL PLACE SEARCH (locations.js)
// ==========================================
const MM_DIGITS = '၀၁၂၃၄၅၆၇၈၉';
// Lower-case, drop zero-width chars, turn Myanmar digits into 0-9 (so "840" finds "၈၄၀"),
// and treat the letter ဝ sitting next to digits as a zero (some entries are typed that way).
function norm(str) {
    let s = String(str).toLowerCase().replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[၀-၉]/g, (d) => MM_DIGITS.indexOf(d));
    let prev;
    do {
        prev = s;
        s = s.replace(/([0-9])ဝ|ဝ([0-9])/g, (m, a, b) => (a ? a + '0' : '0' + b));
    } while (s !== prev);
    return s.replace(/\s+/g, ' ').trim();
}

// Built once, on first use (locations.js is loaded with `defer`)
let placeIndex = null;
function getIndex() {
    if (placeIndex) return placeIndex;
    const src = (typeof myPlaces !== 'undefined') ? myPlaces : [];
    const seen = new Set();
    placeIndex = [];
    for (const p of src) {
        const name = p.name.trim().replace(/\s+/g, ' ');
        const n = norm(name);
        if (!n || seen.has(n)) continue; // နာမည်ထပ်နေလျှင် ကျော်သွားမည်
        seen.add(n);
        placeIndex.push({
            name,
            lat: p.lat,
            lon: p.lon,
            township: p.township || 'Naypyitaw',
            n
        });
    }
    return placeIndex;
}

// Names that START with the query rank first, then names that merely contain it.
function searchLocal(q, limit = 8) {
    const nq = norm(q);
    if (!nq) return [];
    const starts = [], has = [];
    for (const p of getIndex()) {
        const i = p.n.indexOf(nq);
        if (i === 0) starts.push(p);
        else if (i > 0 && has.length < limit) has.push(p);
        if (starts.length >= limit) break;
    }
    return starts.concat(has).slice(0, limit);
}

// Closest saved place within maxM metres (used to name pins without internet)
function nearestLocal(ll, maxM = 150) {
    let best = null, bd = maxM / 1000;
    for (const p of getIndex()) {
        if (Math.abs(p.lat - ll.lat) > 0.002 || Math.abs(p.lon - ll.lng) > 0.002) continue; // cheap pre-filter
        const d = haversine(ll.lat, ll.lng, p.lat, p.lon);
        if (d < bd) { bd = d; best = p; }
    }
    return best;
}
// </pure>

// ==========================================
// 3. MAP, MARKERS, ROUTING
// ==========================================
const defaultLat = 19.7633, defaultLng = 96.0785; // Naypyidaw
let map, tileLayer, startMarker, endMarker, routingControl, liveMarker = null, livePath = null;

const createIcon = (letter, cls) => L.divIcon({
    html: `<div class="pin ${cls}"><span>${letter}</span></div>`,
    iconSize: [34, 34], iconAnchor: [17, 41], className: ''
});
let meIcon = null;   // created in initMap(): Leaflet is not loaded yet when this script first runs

let currentRouteData = null;
let routeState = 'loading';      // loading | ready | failed
let pendingEstimate = false;
let routeTimer = null;

function initMap() {
    meIcon = L.divIcon({ html: '<div class="me-dot"></div>', iconSize: [20, 20], iconAnchor: [10, 10], className: '' });
    map = L.map('map', { zoomControl: false }).setView([defaultLat, defaultLng], 13);

    tileLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap', maxZoom: 18, maxNativeZoom: 18
    }).addTo(map);
    applyConnectivity();
    window.addEventListener('online', applyConnectivity);
    window.addEventListener('offline', applyConnectivity);

    startMarker = L.marker([defaultLat, defaultLng], { icon: createIcon('A', 'pin-a'), draggable: true }).addTo(map);
    endMarker = L.marker([defaultLat + 0.02, defaultLng + 0.02], { icon: createIcon('B', 'pin-b'), draggable: true }).addTo(map);

    routingControl = L.Routing.control({
        waypoints: [startMarker.getLatLng(), endMarker.getLatLng()],
        routeWhileDragging: false,
        fitSelectedRoutes: false,   // we control the view ourselves
        addWaypoints: false,
        show: false,
        timeout: 15000,
        createMarker: () => null,
        lineOptions: { styles: [{ color: '#14161B', opacity: 0.9, weight: 9 }, { color: '#FFC20E', opacity: 1, weight: 5 }], addWaypoints: false }
    }).addTo(map);

    routingControl.on('routesfound', (e) => {
        currentRouteData = e.routes[0];
        routeState = 'ready';
        updatePreview();
        if (pendingEstimate) { pendingEstimate = false; calculateFare(); }
    });
    routingControl.on('routingerror', () => {
        currentRouteData = null;
        routeState = 'failed';
        updatePreview();
        if (pendingEstimate) { pendingEstimate = false; calculateFare(); }
    });

    map.on('dragstart', () => { if (live) { follow = false; $('recenterBtn').hidden = false; } });

    startMarker.on('dragend', (e) => { touched.start = true; scheduleRoute(); triggerReverseGeocode(e.target.getLatLng(), 'startInput'); });
    endMarker.on('dragend', (e) => { touched.end = true; updateClear(); scheduleRoute(); triggerReverseGeocode(e.target.getLatLng(), 'endInput'); });
}

// When offline, stretch the highest cached zoom (14) instead of showing grey tiles.
function applyConnectivity() {
    const wasNative = tileLayer.options.maxNativeZoom;
    tileLayer.options.maxNativeZoom = navigator.onLine ? 18 : 14;
    if (wasNative !== tileLayer.options.maxNativeZoom) tileLayer.redraw();
}

// Debounced + marks the old route stale immediately (no more estimating on an outdated route)
function scheduleRoute() {
    currentRouteData = null;
    routeState = 'loading';
    updatePreview();
    clearTimeout(routeTimer);
    routeTimer = setTimeout(() => {
        routingControl.setWaypoints([startMarker.getLatLng(), endMarker.getLatLng()]);
    }, 300);
}

function fitBothPins() {
    const pad = $('controlsCard').offsetHeight + 20;
    map.fitBounds(L.latLngBounds(startMarker.getLatLng(), endMarker.getLatLng()), {
        paddingTopLeft: [40, 80], paddingBottomRight: [40, pad], maxZoom: 16
    });
}

// ==========================================
// 3b. NEW UX HELPERS: swap, clear, recents, haptics
// ==========================================
const touched = { start: false, end: false };   // has the user actually chosen each point?
const RECENT_KEY = 'taxi_recent';

function buzz(pattern = 15) { try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {} }

function updateClear() { $('endClear').hidden = !$('endInput').value; }

function clearEnd() {
    $('endInput').value = '';
    $('endSuggestions').classList.remove('active');
    touched.end = false;
    updateClear(); renderRecents(); updatePreview();
    $('endInput').focus();
}

function swapPlaces() {
    const a = startMarker.getLatLng(), b = endMarker.getLatLng();
    startMarker.setLatLng(b); endMarker.setLatLng(a);
    const s = $('startInput'), e = $('endInput');
    [s.value, e.value] = [e.value, s.value];
    [touched.start, touched.end] = [touched.end, touched.start];
    buzz(10);
    updateClear(); renderRecents();
    scheduleRoute();
    if (s.value && e.value) fitBothPins();
}

function saveRecent(it) {
    const list = readJSON(RECENT_KEY, []).filter((r) => r.name !== it.name);
    list.unshift({ name: it.name, lat: parseFloat(it.lat), lon: parseFloat(it.lon) });
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 6))); } catch (e) {}
    renderRecents();
}

// One-tap chips for places you went to before (only shown while the destination is empty)
function renderRecents() {
    const row = $('recentChips');
    const list = readJSON(RECENT_KEY, []);
    row.textContent = '';
    if (!list.length || $('endInput').value) { row.hidden = true; return; }
    for (const r of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        const i = document.createElement('i'); i.className = 'fas fa-clock-rotate-left';
        b.append(i, r.name);
        b.addEventListener('click', () => pickPlace('end', { name: r.name, lat: r.lat, lon: r.lon }));
        row.appendChild(b);
    }
    row.hidden = false;
}

// ==========================================
// 4. SEARCH UI + GEOCODING
// ==========================================
const searchSeq = { start: 0, end: 0 };
const searchCtl = {};
const apiCache = new Map();
const VIEWBOX = '95.8,20.0,96.5,19.2';

function infoRow(iconCls, text) {
    const d = document.createElement('div');
    d.className = 'suggestion-item info';
    const i = document.createElement('i'); i.className = 'fas ' + iconCls;
    const s = document.createElement('span'); s.textContent = text;
    d.append(i, s);
    return d;
}

function makeItem(it, type) {
    const d = document.createElement('div');
    d.className = 'suggestion-item';
    d.setAttribute('role', 'option');
    const i = document.createElement('i'); i.className = 'fas ' + it.icon; i.style.color = it.color;
    const wrap = document.createElement('div');
    const t = document.createElement('div'); t.className = 's-title'; t.textContent = it.name;   // textContent: no HTML injection
    const s = document.createElement('div'); s.className = 's-sub'; s.textContent = it.sub;
    wrap.append(t, s);
    d.append(i, wrap);
    d.addEventListener('click', () => pickPlace(type, it));
    return d;
}

function renderSuggestions(type, local, api, loading) {
    const box = $(type + 'Suggestions');
    box.textContent = '';
    const seen = new Set(local.map((p) => p.name));
    const items = local.map((p) => ({ icon: 'fa-star', color: 'var(--cab)', name: p.name, sub: p.township || 'Custom', lat: p.lat, lon: p.lon }));
    for (const r of api) {
        const name = (r.display_name || '').split(',')[0];
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const a = r.address || {};
        items.push({ icon: 'fa-map-pin', color: 'var(--sub)', name, sub: a.township || a.city || a.suburb || '', lat: r.lat, lon: r.lon });
    }
    items.forEach((it) => box.appendChild(makeItem(it, type)));
    if (loading) box.appendChild(infoRow('fa-spinner fa-spin', 'Searching…'));
    else if (!items.length) box.appendChild(infoRow('fa-info-circle', navigator.onLine ? 'No results found' : 'Offline – saved places only'));
    box.classList.add('active');
}

function pickPlace(type, it) {
    const ll = L.latLng(parseFloat(it.lat), parseFloat(it.lon));
    $(type + 'Input').value = it.name;
    $(type + 'Suggestions').classList.remove('active');
    (type === 'start' ? startMarker : endMarker).setLatLng(ll);
    touched[type] = true;
    if (type === 'end') saveRecent(it);
    updateClear();
    buzz(10);
    if ($('startInput').value && $('endInput').value) fitBothPins(); else map.setView(ll, 15);
    scheduleRoute();
}

// Local results show instantly on every keystroke; Nominatim is debounced and cancellable.
function onSearchInput(type) {
    const q = $(type + 'Input').value;
    if (type === 'end') { updateClear(); renderRecents(); }
    const seq = ++searchSeq[type];
    if (searchCtl[type]) searchCtl[type].abort();
    if (!norm(q)) { $(type + 'Suggestions').classList.remove('active'); return; }

    const wantApi = navigator.onLine && norm(q).length >= 3;
    renderSuggestions(type, searchLocal(q), [], wantApi);
    if (wantApi) apiDebounced[type](q, seq);
}

async function apiSearch(type, q, seq) {
    if (seq !== searchSeq[type]) return;
    const key = norm(q);
    let results = apiCache.get(key);
    if (!results) {
        const ctl = new AbortController();
        searchCtl[type] = ctl;
        try {
            const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&countrycodes=mm&viewbox=${VIEWBOX}&bounded=1&limit=5&addressdetails=1`;
            const res = await fetch(url, { signal: ctl.signal });
            results = res.ok ? await res.json() : [];
            apiCache.set(key, results);
        } catch (e) {
            if (e.name === 'AbortError') return;
            results = [];
        }
    }
    if (seq !== searchSeq[type]) return;   // user kept typing - drop stale answer
    renderSuggestions(type, searchLocal(q), results, false);
}
const apiDebounced = {
    start: debounce((q, s) => apiSearch('start', q, s), 450),
    end: debounce((q, s) => apiSearch('end', q, s), 450)
};

// Name a dragged pin: saved places first (instant, offline), Nominatim second.
const reverseSeq = { startInput: 0, endInput: 0 };
function triggerReverseGeocode(ll, elementId) {
    const input = $(elementId);
    const seq = ++reverseSeq[elementId];
    const near = nearestLocal(ll);
    if (near) { input.value = near.name; return; }

    const fallback = `${ll.lat.toFixed(4)}, ${ll.lng.toFixed(4)}`;
    if (!navigator.onLine) { input.value = fallback; return; }
    input.value = 'Locating...';
    setTimeout(async () => {
        if (seq !== reverseSeq[elementId]) return;   // pin was moved again meanwhile
        try {
            const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${ll.lat}&lon=${ll.lng}&zoom=18&addressdetails=1`);
            if (!res.ok) throw new Error('bad response');
            const data = await res.json();
            if (seq !== reverseSeq[elementId]) return;
            input.value = data.display_name ? data.display_name.split(',')[0] : fallback;
        } catch (e) {
            if (seq === reverseSeq[elementId]) input.value = fallback;
        }
    }, 500);
}

// ==========================================
// 5. ONE-TIME GPS & GOOGLE MAPS
// ==========================================
function getOneTimeGPS() {
    const btn = $('inlineGpsBtn');
    if (!navigator.geolocation) return showAlert('GPS not supported on this device.');
    const reset = () => { btn.innerHTML = '<i class="fas fa-crosshairs"></i>'; btn.classList.remove('gps-loading'); };

    btn.innerHTML = '<i class="fas fa-spinner"></i>';
    btn.classList.add('gps-loading');

    navigator.geolocation.getCurrentPosition(
        (pos) => {
            const ll = L.latLng(pos.coords.latitude, pos.coords.longitude);
            startMarker.setLatLng(ll);
            touched.start = true;
            const near = nearestLocal(ll, 60);
            $('startInput').value = near ? near.name : 'Current Location';
            if ($('endInput').value) fitBothPins(); else map.setView(ll, 16);
            scheduleRoute();
            reset();
            showAlert('Location found.');
        },
        () => { showAlert('GPS error. Please check device settings.'); reset(); },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 10000 }
    );
}

function openGoogleMaps() {
    const s = startMarker.getLatLng(), e = endMarker.getLatLng();
    window.open(`https://www.google.com/maps/dir/?api=1&origin=${s.lat},${s.lng}&destination=${e.lat},${e.lng}&travelmode=driving`, '_blank');
}

// ==========================================
// 6. LIVE METER
// ==========================================
const LIVE_KEY = 'taxi_live_trip';
const COMPACT_KEY = 'taxi_live_compact';
const MAX_ACCURACY_M = 30;     // ignore fixes worse than this
const MAX_SPEED_KMH = 150;     // ignore impossible jumps
let live = null;               // see startLiveMeter() for the fields
let watchId = null, liveTimer = null, wakeLock = null;
let follow = true;             // map follows the car until the driver pans away
let lastFareShown = null;

function fmtTime(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Trip time without the paused stretches (wall clock, so throttled/background pages stay correct)
function activeMs() {
    if (!live) return 0;
    const now = Date.now();
    return now - live.startTs - live.pausedMs - (live.paused ? now - live.pauseStart : 0);
}

function saveLive() {
    if (!live || live.demo) return;
    try {
        localStorage.setItem(LIVE_KEY, JSON.stringify({
            startTs: live.startTs, dist: live.dist, path: live.path, waitMs: live.waitMs,
            pausedMs: live.pausedMs, paused: live.paused, pauseStart: live.pauseStart
        }));
    } catch (e) {}
}

async function acquireWake() {
    try {
        if ('wakeLock' in navigator && !wakeLock) {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => { wakeLock = null; });
        }
    } catch (e) { /* not critical */ }
}
function releaseWake() { if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; } }

document.addEventListener('visibilitychange', () => {
    if (!live) return;
    if (document.visibilityState === 'visible') { acquireWake(); renderLiveTime(); } else saveLive();
});
window.addEventListener('pagehide', saveLive);

// ----- GPS status: signal bars + message (+ Retry when something is wrong) -----
function setGpsStatus(text, cls, bars = 0) {
    const el = $('gpsStatus');
    el.textContent = text;
    el.className = 'gps-status ' + (cls || '');
    const sig = $('gpsSig');
    sig.className = 'sig ' + (cls || '');
    sig.querySelectorAll('i').forEach((b, i) => b.classList.toggle('on', i < bars));
    $('gpsRetry').hidden = cls !== 'bad';
    if (cls !== 'bad') $('gpsHint').hidden = true;
}
function showGpsHint(t) { const h = $('gpsHint'); h.textContent = t; h.hidden = false; }

function startWatch() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = navigator.geolocation.watchPosition(onLiveGps, onLiveGpsError,
        { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
}
function retryGps() { setGpsStatus('Acquiring GPS…', '', 0); startWatch(); }
function onLiveGpsError(err) {
    if (err.code === 1) {
        setGpsStatus('Location access is off', 'bad', 0);
        showGpsHint('Allow location for this app in your browser or phone settings, then tap Retry. The timer keeps running meanwhile.');
    } else if (err.code === 2) {
        setGpsStatus('GPS signal lost', 'bad', 0);
        showGpsHint('Move to open sky. The meter resumes counting when the signal returns.');
    } else {
        setGpsStatus('Searching for GPS…', 'weak', 0);
    }
}

// ----- Rendering -----
function renderLive() {
    if (!live) return;
    const f = computeFare(live.dist, new Date(), live.waitMs / 60000);
    const fare = f.total.toLocaleString() + ' Ks';
    $('lFare').textContent = fare;
    $('cFare').textContent = fare;
    if (lastFareShown !== null && lastFareShown !== f.total) {
        const el = $('lFare'); el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
    }
    lastFareShown = f.total;

    const d = live.dist.toFixed(2) + ' km';
    $('lDist').textContent = d; $('cDist').textContent = d;
    $('lSpeed').textContent = Math.round(live.speed) + ' km/h';

    // What is currently inside the fare
    const tags = [];
    if (f.night) tags.push('Night rate +' + settings.nExtra.toLocaleString());
    if (f.minApplied) tags.push('Minimum fare');
    if (f.base) tags.push('Base fare added');
    if (live.waitMs >= 10000) tags.push('Waiting ' + fmtTime(Math.floor(live.waitMs / 1000)) + (settings.wait > 0 ? ' +' + f.waitCharge.toLocaleString() : ''));
    const sig = tags.join('|');
    if (sig !== live.chipSig) {
        live.chipSig = sig;
        const box = $('lChips'); box.textContent = '';
        tags.forEach((t) => { const c = document.createElement('span'); c.className = 'lp-chip'; c.textContent = t; box.appendChild(c); });
    }

    // Straight-line distance to the destination pin, if one was chosen
    if (touched.end && live.pos) {
        const e = endMarker.getLatLng();
        $('lDestKm').textContent = '≈ ' + haversine(live.pos.lat, live.pos.lng, e.lat, e.lng).toFixed(1) + ' km';
        $('lDest').hidden = false;
    } else $('lDest').hidden = true;
}

function renderLiveTime() {
    if (!live) return;
    const ms = activeMs();
    const t = fmtTime(Math.floor(ms / 1000));
    $('lTime').textContent = t; $('cTime').textContent = t;
    const hours = ms / 3600000;
    $('lAvg').textContent = (hours > 0.002 && live.dist > 0.02) ? Math.round(live.dist / hours) + ' km/h' : '–';
}

// ----- GPS handling -----
function onLiveGps(pos) {
    if (!live) return;
    const { latitude: lat, longitude: lng, accuracy, speed } = pos.coords;
    const ts = pos.timestamp || Date.now();

    if (accuracy > MAX_ACCURACY_M) { setGpsStatus(`Weak GPS (±${Math.round(accuracy)} m). Waiting for signal`, 'weak', 1); return; }
    setGpsStatus(`GPS ±${Math.round(accuracy)} m`, 'good', accuracy <= 10 ? 4 : accuracy <= 20 ? 3 : 2);

    live.pos = { lat, lng };
    live.posTs = Date.now();
    if (!liveMarker) liveMarker = L.marker([lat, lng], { icon: meIcon, interactive: false }).addTo(map);
    liveMarker.setLatLng([lat, lng]);

    if (live.paused) { live.speed = 0; renderLive(); return; }   // paused: show position, count nothing

    if (!live.last) {                       // first good fix (or first after pause/resume): anchor only
        const firstFix = live.path.length === 0;
        live.last = { lat, lng, ts };
        live.path.push([+lat.toFixed(5), +lng.toFixed(5)]);
        livePath.addLatLng([lat, lng]);
        if (follow) map.setView([lat, lng], firstFix ? Math.max(map.getZoom(), 16) : map.getZoom());
        renderLive();
        return;
    }

    const d = haversine(live.last.lat, live.last.lng, lat, lng);
    const dt = (ts - live.last.ts) / 1000;

    // Standing still / GPS jitter. `last` is NOT moved, so slow creeping still accumulates.
    const still = speed != null && speed < 0.5;
    if (still || d < Math.max(0.005, accuracy * 0.0005)) {
        if (still) { live.speed = 0; renderLive(); }
        return;
    }

    // Impossible jump: ignore it, but after 5 in a row re-anchor (without adding distance)
    if (dt > 0 && (d / dt) * 3600 > MAX_SPEED_KMH) {
        if (++live.rejects >= 5) { live.last = { lat, lng, ts }; live.rejects = 0; }
        return;
    }
    live.rejects = 0;

    live.speed = (speed != null && isFinite(speed)) ? speed * 3.6 : (dt > 0 ? (d / dt) * 3600 : live.speed);
    live.lastMoveTs = Date.now();
    live.dist += d;
    live.last = { lat, lng, ts };
    live.path.push([+lat.toFixed(5), +lng.toFixed(5)]);
    livePath.addLatLng([lat, lng]);
    if (follow) map.panTo([lat, lng]);

    if (Math.floor(live.dist) > live.kmMark) { live.kmMark = Math.floor(live.dist); buzz([30, 60, 30]); }   // buzz every full km
    renderLive();
    renderLiveTime();
}

// ----- Controls -----
function setPausedUI() {
    const p = !!(live && live.paused);
    $('livePanel').classList.toggle('paused', p);
    $('lBadgeText').textContent = p ? 'Paused' : (live && live.demo ? 'Demo · simulated GPS' : 'Meter running');
    $('btnPause').innerHTML = p ? '<i class="fas fa-play"></i> Resume' : '<i class="fas fa-pause"></i> Pause';
    $('btnPauseC').innerHTML = p ? '<i class="fas fa-play"></i>' : '<i class="fas fa-pause"></i>';
}

function togglePause() {
    if (!live) return;
    const now = Date.now();
    if (live.paused) { live.pausedMs += now - live.pauseStart; live.paused = false; }
    else { live.paused = true; live.pauseStart = now; live.speed = 0; }
    live.last = null;          // re-anchor on the next fix so nothing is counted across the pause
    buzz(15);
    setPausedUI(); renderLive(); renderLiveTime(); saveLive();
    showAlert(live.paused ? 'Meter paused. Distance is not counted.' : 'Meter resumed.');
}

function applyCompactPref() {
    const c = localStorage.getItem(COMPACT_KEY) === '1';
    $('livePanel').classList.toggle('compact', c);
    $('lChev').className = 'fas ' + (c ? 'fa-chevron-down' : 'fa-chevron-up');
}
function toggleLiveCompact() {
    localStorage.setItem(COMPACT_KEY, $('livePanel').classList.contains('compact') ? '0' : '1');
    applyCompactPref();
}

function recenter() {
    follow = true;
    $('recenterBtn').hidden = true;
    if (live && live.pos) map.setView([live.pos.lat, live.pos.lng], Math.max(map.getZoom(), 16));
}

function startLiveMeter(resume) {
    if (live) return;
    const isDemo = !!(resume && resume.demo);       // simulated driving, no GPS needed
    const saved = isDemo ? null : resume;
    if (!isDemo && !navigator.geolocation) return showAlert('Live meter needs GPS, which this device does not support.');

    const now = Date.now();
    live = saved
        ? { startTs: saved.startTs, dist: saved.dist || 0, path: saved.path || [], pausedMs: saved.pausedMs || 0, paused: !!saved.paused, pauseStart: saved.pauseStart || now, waitMs: saved.waitMs || 0 }
        : { startTs: now, dist: 0, path: [], pausedMs: 0, paused: false, pauseStart: 0, waitMs: 0 };
    Object.assign(live, { last: null, rejects: 0, speed: 0, pos: null, posTs: 0, lastMoveTs: now, lastTick: now, demo: isDemo, kmMark: Math.floor(live.dist), chipSig: '\u0000' });
    lastFareShown = null;
    follow = true;
    $('recenterBtn').hidden = true;

    $('lSince').textContent = 'Since ' + new Date(live.startTs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    applyCompactPref();
    setPausedUI();
    setGpsStatus('Acquiring GPS…', '', 0);
    renderLive();
    renderLiveTime();

    document.body.classList.add('live-mode');
    $('livePanel').classList.add('active');

    if (livePath) map.removeLayer(livePath);
    livePath = L.polyline(live.path, { color: '#FFC20E', weight: 6, opacity: 1, lineCap: 'round', className: 'live-path' }).addTo(map);
    if (live.path.length) { const p = live.path[live.path.length - 1]; map.setView([p[0], p[1]], Math.max(map.getZoom(), 16)); }

    let ticks = 0;
    liveTimer = setInterval(() => {
        const t = Date.now();
        const dtk = Math.min(t - live.lastTick, 3000);
        live.lastTick = t;
        // Waiting = GPS is alive but the taxi has not moved for 5 s (traffic lights, loading, queues)
        if (!live.paused && t - live.posTs < 10000 && t - live.lastMoveTs > 5000) live.waitMs += dtk;
        if (live.speed && t - live.lastMoveTs > 4000) live.speed = 0;   // no movement lately
        renderLiveTime();
        renderLive();
        if (++ticks % 5 === 0) saveLive();
    }, 1000);

    if (isDemo) startDemo(); else startWatch();
    buzz(30);
    acquireWake();     // keep the screen on while metering
    saveLive();
}

// Simulated driving for testing: follows the planned route if there is one, else heads east.
// Drives 30 s, stands still 8 s (like a traffic light), repeats, so waiting time can be tried too.
let demoTimer = null;
function startDemo() {
    let pts = (currentRouteData && currentRouteData.coordinates && currentRouteData.coordinates.length > 1)
        ? currentRouteData.coordinates.map((c) => ({ lat: c.lat, lng: c.lng }))
        : null;
    if (!pts) { const c = map.getCenter(); pts = [{ lat: c.lat, lng: c.lng }, { lat: c.lat, lng: c.lng + 0.2 }]; }
    const seg = []; let total = 0;
    for (let i = 0; i < pts.length - 1; i++) { const d = haversine(pts[i].lat, pts[i].lng, pts[i + 1].lat, pts[i + 1].lng); seg.push(d); total += d; }
    const at = (km) => {
        let k = Math.min(km, total);
        for (let i = 0; i < seg.length; i++) {
            if (k <= seg[i] || i === seg.length - 1) {
                const t = seg[i] ? Math.min(k / seg[i], 1) : 0;
                return { lat: pts[i].lat + (pts[i + 1].lat - pts[i].lat) * t, lng: pts[i].lng + (pts[i + 1].lng - pts[i].lng) * t };
            }
            k -= seg[i];
        }
    };
    let km = 0, t = 0;
    const step = () => {
        if (!live) return;
        t++;
        const stopped = (t % 38) >= 30;
        const kmh = stopped ? 0 : 32 + 8 * Math.sin(t / 5);
        km = Math.min(total, km + kmh / 3600);
        const p = at(km);
        onLiveGps({ coords: { latitude: p.lat, longitude: p.lng, accuracy: 8, speed: kmh / 3.6 }, timestamp: Date.now() });
        setGpsStatus('Simulated GPS', 'good', 4);
    };
    step();
    demoTimer = setInterval(step, 1000);
}

function endLive() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    clearInterval(liveTimer); clearInterval(demoTimer);
    watchId = liveTimer = demoTimer = null;
    releaseWake();
    localStorage.removeItem(LIVE_KEY);
    if (liveMarker) { map.removeLayer(liveMarker); liveMarker = null; }
    document.body.classList.remove('live-mode');
    $('livePanel').classList.remove('active', 'paused');
    $('recenterBtn').hidden = true;
    follow = true;
    live = null;
}

// Step 1: show a summary sheet (protects against an accidental tap)
function stopLiveMeter() {
    if (!live) return;
    $('sFare').textContent = computeFare(live.dist, new Date(), live.waitMs / 60000).total.toLocaleString() + ' Ks';
    $('sDist').textContent = live.dist.toFixed(2) + ' km';
    $('sTime').textContent = fmtTime(Math.floor(activeMs() / 1000));
    $('stopModal').classList.add('active');
}

// Hold the button ~1 s to end the trip (an accidental tap can't end it)
function setupHoldToStop() {
    const b = $('holdEnd');
    let timer = null;
    b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        b.classList.add('holding');
        buzz(10);
        timer = setTimeout(() => { timer = null; b.classList.remove('holding'); confirmStop(); }, 1100);
    });
    const release = () => {
        if (!timer) return;
        clearTimeout(timer); timer = null;
        b.classList.remove('holding');
        showAlert('Keep holding to end the trip');
    };
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, release));
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); confirmStop(); } });   // keyboard: single press
    b.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Step 2: really end it and open the receipt
function confirmStop() {
    closeModal('stopModal');
    if (!live) return;
    const trip = live;
    const minutes = Math.round(activeMs() / 60000);
    buzz([20, 40, 20]);
    endLive();

    const first = trip.path[0], last = trip.path[trip.path.length - 1];
    const a = first && nearestLocal({ lat: first[0], lng: first[1] });
    const b = last && nearestLocal({ lat: last[0], lng: last[1] });
    generateReceipt({
        dist: trip.dist,
        time: minutes,
        isLive: true,
        demo: trip.demo,
        waitMin: trip.waitMs / 60000,
        from: a ? a.name : 'Live Starting Point',
        to: b ? b.name : 'Current Drop-off Location'
    });
}

// If the app was closed/killed mid-trip, offer to carry on
function maybeResumeLive() {
    const t = readJSON(LIVE_KEY, null);
    if (!t) return;
    if (!t.startTs || Date.now() - t.startTs > 6 * 3600 * 1000) { localStorage.removeItem(LIVE_KEY); return; }
    if (confirm(`Unfinished live trip found (${(t.dist || 0).toFixed(2)} km). Resume the meter?`)) startLiveMeter(t);
    else localStorage.removeItem(LIVE_KEY);
}

// ==========================================
// 7. ESTIMATE + RECEIPT
// ==========================================
function calculateFare() {
    if (routeState === 'loading') {
        // Route still loading: wait for it (max 12 s), then estimate automatically
        if (!pendingEstimate) {
            pendingEstimate = true;
            showAlert('Calculating route…');
            setTimeout(() => { if (pendingEstimate) { pendingEstimate = false; routeState = 'failed'; calculateFare(); } }, 12000);
        }
        return;
    }
    const from = $('startInput').value || 'Map Pin';
    const to = $('endInput').value || 'Map Pin';
    const est = tripEstimate();
    if (est.approx) showAlert('Route unavailable. Using approximate distance.');
    buzz(10);
    generateReceipt({ dist: est.dist, time: est.time, isLive: false, approx: est.approx, from, to });
}

// Distance + time for the current pins: real route if we have one, else straight line x 1.3
function tripEstimate() {
    if (currentRouteData) {
        return {
            dist: currentRouteData.summary.totalDistance / 1000,
            time: Math.round((currentRouteData.summary.totalTime * 1.5) / 60),
            approx: false
        };
    }
    const a = startMarker.getLatLng(), b = endMarker.getLatLng();
    const dist = haversine(a.lat, a.lng, b.lat, b.lng) * 1.3;
    return { dist, time: Math.round(dist / 25 * 60), approx: true };
}

// Small pills explaining what is in the fare (used by the preview and the live meter)
function renderTags(el, f, approx) {
    el.textContent = '';
    const add = (t) => { const sp = document.createElement('span'); sp.className = 'tag'; sp.textContent = t; el.appendChild(sp); };
    if (f.base) add('Base fare added');
    if (f.night) add('Night rate');
    if (f.waitCharge) add('Waiting charge');
    if (f.minApplied) add('Minimum fare');
    if (approx) add('Approx. distance');
}

// The fare card updates by itself whenever the route changes (no need to tap Estimate)
function updatePreview() {
    const box = $('farePreview');
    if (!(touched.start && touched.end)) { box.className = 'preview empty'; return; }
    if (routeState === 'loading') { box.className = 'preview loading'; return; }
    const est = tripEstimate();
    const f = computeFare(est.dist);
    $('pvFare').textContent = (est.approx ? '≈ ' : '') + f.total.toLocaleString() + ' Ks';
    $('pvDist').textContent = est.dist.toFixed(1) + ' km';
    $('pvTime').textContent = '~' + est.time + ' min';
    renderTags($('pvTags'), f, est.approx);
    box.className = 'preview ready';
}

let lastReceipt = null;
function generateReceipt({ dist, time, isLive, demo = false, waitMin = 0, approx = false, from, to }) {
    const now = new Date();
    const f = computeFare(dist, now, waitMin);
    const s = settings;
    const title = demo ? 'စမ်းသပ်ဘောင်ချာ' : isLive ? 'မီတာခရီးစဉ်ဘောင်ချာ' : (approx ? 'ခန့်မှန်းကားခ (ခန့်မှန်း)' : 'ခန့်မှန်းကားခ');
    const dateStr = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ' · ' + now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    $('receiptTitle').textContent = title;
    $('rDate').textContent = dateStr;
    $('rTotal').textContent = f.total.toLocaleString() + ' Ks';
    $('rDist').textContent = dist.toFixed(2) + ' km';
    $('rTime').textContent = time + ' min';
    $('rStart').textContent = from;
    $('rEnd').textContent = to;
    $('rFootTel').textContent = s.phone;

    $('rBase').textContent = f.base ? f.base.toLocaleString() + ' Ks' : '0 (မပါ)';
    $('rBase').style.color = f.base ? '' : '#9CA3AF';
    $('rKmPrice').textContent = Math.round(f.distCharge).toLocaleString() + ' Ks';
    $('rNightFee').textContent = f.night ? s.nExtra.toLocaleString() + ' Ks' : '0 Ks';
    $('rWaitRow').hidden = !f.waitCharge;
    $('rWaitLabel').textContent = 'စောင့်ဆိုင်းခ (' + Math.round(waitMin) + ' min)';
    $('rWaitFee').textContent = f.waitCharge.toLocaleString() + ' Ks';
    $('rMinRow').hidden = !f.minApplied;
    $('rMinFare').textContent = s.minFare.toLocaleString() + ' Ks';

    $('extraInput').value = '';
    $('rExtraRow').hidden = true;
    $('rExtraFee').textContent = '0 Ks';

    lastReceipt = {
        title, dateStr, time,
        base: f.base,
        distCharge: Math.round(f.distCharge),
        nightFee: f.night ? s.nExtra : 0,
        waitMin: Math.round(waitMin),
        waitCharge: f.waitCharge,
        minApplied: f.minApplied,
        minFare: s.minFare,
        baseTotal: f.total,
        extra: 0,
        total: f.total,
        dist, isLive, demo, from, to
    };
    $('receiptModal').classList.add('active');
}

function updateExtra() {
    if (!lastReceipt) return;
    const n = Math.max(0, parseInt($('extraInput').value, 10) || 0);
    lastReceipt.extra = n;
    lastReceipt.total = lastReceipt.baseTotal + n;
    $('rTotal').textContent = lastReceipt.total.toLocaleString() + ' Ks';
    $('rExtraRow').hidden = !n;
    $('rExtraFee').textContent = n.toLocaleString() + ' Ks';
}

function addExtra(amt) {
    const cur = Math.max(0, parseInt($('extraInput').value, 10) || 0);
    $('extraInput').value = amt === 0 ? '' : (cur + amt);
    updateExtra();
}

// ==========================================
// 8. SETTINGS, IMAGE EXPORT, HISTORY
// ==========================================
function applySettingsToUI() {
    const s = settings;
    $('brandName').textContent = s.name;
    $('brandTel').textContent = s.phone;
    $('rBrandName').textContent = s.name;
    if ($('rFootTel')) $('rFootTel').textContent = s.phone;
    $('floatingCallBtn').href = `tel:${s.phone}`;
    $('receiptCallBtn').href = `tel:${s.phone}`;
    $('driverName').value = s.name;
    $('driverPhone').value = s.phone;
    $('baseFare').value = s.base;
    $('kmRate').value = s.km;
    $('minFare').value = s.minFare;
    $('nightStart').value = s.nStart;
    $('nightEnd').value = s.nEnd;
    $('nightExtra').value = s.nExtra;
    $('waitRate').value = s.wait;
}

function saveSettings() {
    // Invalid / empty fields fall back to the previous value instead of saving NaN
    const num = (id, cur, min, max) => {
        const n = parseInt($(id).value, 10);
        return (Number.isFinite(n) && n >= min && n <= max) ? n : cur;
    };
    const s = settings;
    const next = {
        name: $('driverName').value.trim() || s.name,
        phone: $('driverPhone').value.replace(/[^\d+]/g, '') || s.phone,
        base: num('baseFare', s.base, 0, 1e7),
        km: num('kmRate', s.km, 0, 1e7),
        minFare: num('minFare', s.minFare, 0, 1e7),
        nExtra: num('nightExtra', s.nExtra, 0, 1e7),
        nStart: num('nightStart', s.nStart, 0, 23),
        nEnd: num('nightEnd', s.nEnd, 0, 23),
        wait: num('waitRate', s.wait, 0, 1e7)
    };
    for (const k in next) localStorage.setItem(KEYS[k], next[k]);
    settings = next;
    applySettingsToUI();
    updatePreview();
    closeModal('settingsModal');
    showAlert('Settings saved.');
}

// ==========================================
// Pure HTML5 Canvas Receipt Renderer (Offline-ready, Crisp 3x PNG)
// ==========================================
function roundRectPath(ctx, x, y, w, h, r) {
    const rad = typeof r === 'number' ? { tl: r, tr: r, br: r, bl: r } : r;
    ctx.beginPath();
    ctx.moveTo(x + rad.tl, y);
    ctx.lineTo(x + w - rad.tr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad.tr);
    ctx.lineTo(x + w, y + h - rad.br);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad.br, y + h);
    ctx.lineTo(x + rad.bl, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad.bl);
    ctx.lineTo(x, y + rad.tl);
    ctx.quadraticCurveTo(x, y, x + rad.tl, y);
    ctx.closePath();
}

function splitGraphemes(str) {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        return Array.from(new Intl.Segmenter('my', { granularity: 'grapheme' }).segment(str), (s) => s.segment);
    }
    return Array.from(str);
}

function wrapCanvasText(ctx, text, maxWidth) {
    const str = String(text || '-').trim();
    if (!str) return ['-'];
    if (ctx.measureText(str).width <= maxWidth) return [str];

    const words = str.split(/\s+/);
    const lines = [];
    let line = '';

    const pushLongToken = (tok) => {
        const chars = splitGraphemes(tok);
        let chunk = '';
        for (const ch of chars) {
            if (ctx.measureText(chunk + ch).width > maxWidth && chunk) {
                lines.push(chunk);
                chunk = ch;
            } else {
                chunk += ch;
            }
        }
        return chunk;
    };

    for (const w of words) {
        const test = line ? line + ' ' + w : w;
        if (ctx.measureText(test).width <= maxWidth) {
            line = test;
        } else {
            if (line) lines.push(line);
            line = ctx.measureText(w).width > maxWidth ? pushLongToken(w) : w;
        }
    }
    if (line) lines.push(line);
    return lines.length ? lines : ['-'];
}

async function renderReceiptCanvas(r) {
    if (document.fonts && document.fonts.ready) {
        try { await document.fonts.ready; } catch (e) {}
    }
    const FONT = "'Plus Jakarta Sans', 'Padauk', 'Noto Sans Myanmar', 'Myanmar Text', sans-serif";
    const W = 420;
    const OUTER = 20;
    const CARD_X = OUTER;
    const CARD_W = W - OUTER * 2;
    const PAD = 24;
    const INNER_W = CARD_W - PAD * 2;
    const ROUTE_TEXT_W = INNER_W - 28;

    // Pre-measure wrapped route lines & breakdown rows to calculate exact card height
    const mCanvas = document.createElement('canvas');
    const mCtx = mCanvas.getContext('2d');
    mCtx.font = `700 15px ${FONT}`;
    const fromLines = wrapCanvasText(mCtx, r.from, ROUTE_TEXT_W);
    const toLines = wrapCanvasText(mCtx, r.to, ROUTE_TEXT_W);

    const rows = [
        { label: 'အခြေခံကားခ', val: r.base ? r.base.toLocaleString() + ' Ks' : '0 (မပါ)', muted: !r.base },
        { label: 'ကီလိုမီတာခ', val: Math.round(r.distCharge).toLocaleString() + ' Ks' },
        { label: 'ညကြေး', val: r.nightFee ? r.nightFee.toLocaleString() + ' Ks' : '0 Ks', muted: !r.nightFee }
    ];
    if (r.waitCharge) rows.push({ label: `စောင့်ဆိုင်းခ (${r.waitMin} min)`, val: r.waitCharge.toLocaleString() + ' Ks' });
    if (r.minApplied) rows.push({ label: 'အနည်းဆုံးကားခ', val: r.minFare.toLocaleString() + ' Ks' });
    if (r.extra) rows.push({ label: 'အပိုကြေး / ဂိတ်ကြေး', val: r.extra.toLocaleString() + ' Ks' });

    const LINE_H = 22;
    const routeH = 18 + fromLines.length * LINE_H + 14 + 18 + toLines.length * LINE_H;
    const breakdownH = rows.length * 30;
    const CARD_H = 12 + 64 + 106 + 82 + 28 + routeH + 28 + breakdownH + 22 + 76;
    const H = CARD_H + OUTER * 2;

    const SCALE = 3;
    const canvas = document.createElement('canvas');
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    const ctx = canvas.getContext('2d');
    ctx.scale(SCALE, SCALE);
    ctx.textBaseline = 'top';

    // Outer background
    ctx.fillStyle = '#EEF1F5';
    ctx.fillRect(0, 0, W, H);

    // Card shadow + white rounded card
    ctx.save();
    ctx.shadowColor = 'rgba(16, 24, 40, 0.10)';
    ctx.shadowBlur = 20;
    ctx.shadowOffsetY = 6;
    roundRectPath(ctx, CARD_X, OUTER, CARD_W, CARD_H, 20);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();

    // Card border
    roundRectPath(ctx, CARD_X, OUTER, CARD_W, CARD_H, 20);
    ctx.strokeStyle = '#E2E6EC';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Top yellow accent bar (clipped cleanly to card top corners)
    ctx.save();
    roundRectPath(ctx, CARD_X, OUTER, CARD_W, CARD_H, 20);
    ctx.clip();
    ctx.fillStyle = '#FFC20E';
    ctx.fillRect(CARD_X, OUTER, CARD_W, 8);
    ctx.restore();

    const drawDash = (yPos) => {
        ctx.save();
        ctx.strokeStyle = '#D9DDE3';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.moveTo(CARD_X + PAD, yPos);
        ctx.lineTo(CARD_X + CARD_W - PAD, yPos);
        ctx.stroke();
        ctx.restore();
    };

    let y = OUTER + 26;

    // Header: Yellow dot + Brand name + Badge
    ctx.fillStyle = '#FFC20E';
    ctx.beginPath();
    ctx.arc(CARD_X + PAD + 6, y + 10, 6, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#14161B';
    ctx.font = `800 17px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText(settings.name, CARD_X + PAD + 20, y);

    // Receipt type badge pill on right
    ctx.font = `700 12px ${FONT}`;
    const badgeW = Math.min(ctx.measureText(r.title).width + 20, 155);
    const badgeX = CARD_X + CARD_W - PAD - badgeW;
    roundRectPath(ctx, badgeX, y - 2, badgeW, 24, 12);
    ctx.fillStyle = '#FFF5D1';
    ctx.fill();
    ctx.fillStyle = '#1A1400';
    ctx.textAlign = 'center';
    ctx.fillText(r.title, badgeX + badgeW / 2, y + 4);

    // Date & Time
    y += 28;
    ctx.fillStyle = '#667085';
    ctx.font = `500 12px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText(r.dateStr || '', CARD_X + PAD, y);

    // Total fare section
    y += 30;
    ctx.fillStyle = '#667085';
    ctx.font = `600 13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText('စုစုပေါင်းကျသင့်ငွေ', W / 2, y);

    y += 22;
    ctx.fillStyle = '#14161B';
    ctx.font = `800 38px ${FONT}`;
    ctx.fillText(r.total.toLocaleString() + ' Ks', W / 2, y);

    // Stats box (Distance | Time)
    y += 58;
    const statsH = 62;
    roundRectPath(ctx, CARD_X + PAD, y, INNER_W, statsH, 14);
    ctx.fillStyle = '#F6F8FA';
    ctx.fill();

    // Vertical divider in stats box
    ctx.strokeStyle = '#E2E6EC';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(W / 2, y + 12);
    ctx.lineTo(W / 2, y + statsH - 12);
    ctx.stroke();

    const col1X = CARD_X + PAD + INNER_W / 4;
    const col2X = CARD_X + PAD + (INNER_W * 3) / 4;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#667085';
    ctx.font = `500 12px ${FONT}`;
    ctx.fillText('အကွာအဝေး', col1X, y + 11);
    ctx.fillText('ကြာချိန်', col2X, y + 11);

    ctx.fillStyle = '#14161B';
    ctx.font = `800 17px ${FONT}`;
    ctx.fillText(r.dist.toFixed(2) + ' km', col1X, y + 31);
    ctx.fillText(r.time + ' min', col2X, y + 31);

    // Divider before route
    y += statsH + 18;
    drawDash(y);
    y += 16;

    // Route section (From -> To)
    const railX = CARD_X + PAD + 6;
    const textX = CARD_X + PAD + 26;
    const fromY = y;
    const toY = fromY + 18 + fromLines.length * LINE_H + 14;

    // Green dot (From)
    ctx.fillStyle = '#0E9F6E';
    ctx.beginPath();
    ctx.arc(railX, fromY + 10, 5.5, 0, Math.PI * 2);
    ctx.fill();

    // Dotted vertical connector
    ctx.save();
    ctx.strokeStyle = '#98A2B3';
    ctx.lineWidth = 2;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(railX, fromY + 19);
    ctx.lineTo(railX, toY + 2);
    ctx.stroke();
    ctx.restore();

    // Red square (To)
    ctx.fillStyle = '#E5484D';
    roundRectPath(ctx, railX - 5, toY + 5, 10, 10, 2);
    ctx.fill();

    // From text
    ctx.textAlign = 'left';
    ctx.fillStyle = '#667085';
    ctx.font = `500 12px ${FONT}`;
    ctx.fillText('မှ', textX, fromY);
    ctx.fillStyle = '#14161B';
    ctx.font = `700 15px ${FONT}`;
    fromLines.forEach((ln, idx) => ctx.fillText(ln, textX, fromY + 18 + idx * LINE_H));

    // To text
    ctx.fillStyle = '#667085';
    ctx.font = `500 12px ${FONT}`;
    ctx.fillText('သို့', textX, toY);
    ctx.fillStyle = '#14161B';
    ctx.font = `700 15px ${FONT}`;
    toLines.forEach((ln, idx) => ctx.fillText(ln, textX, toY + 18 + idx * LINE_H));

    // Divider before breakdown
    y = toY + 18 + toLines.length * LINE_H + 14;
    drawDash(y);
    y += 16;

    // Itemized breakdown rows
    for (const row of rows) {
        ctx.textAlign = 'left';
        ctx.fillStyle = '#667085';
        ctx.font = `500 14px ${FONT}`;
        ctx.fillText(row.label, CARD_X + PAD, y);

        ctx.textAlign = 'right';
        ctx.fillStyle = row.muted ? '#98A2B3' : '#14161B';
        ctx.font = `700 14px ${FONT}`;
        ctx.fillText(row.val, CARD_X + CARD_W - PAD, y);
        y += 30;
    }

    // Footer
    y += 8;
    drawDash(y);
    y += 16;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#667085';
    ctx.font = `500 13px ${FONT}`;
    ctx.fillText('စီးနင်းအားပေးမှုအတွက် ကျေးဇူးတင်ပါသည်', W / 2, y);

    y += 22;
    ctx.fillStyle = '#14161B';
    ctx.font = `800 14px ${FONT}`;
    ctx.fillText('Tel: ' + settings.phone, W / 2, y);

    return canvas;
}

async function downloadReceiptImage() {
    if (!lastReceipt) return;
    const btn = $('btnSaveImage');
    btn.disabled = true;
    showAlert('ဘောင်ချာပုံ သိမ်းနေသည်…');
    try {
        const canvas = await renderReceiptCanvas(lastReceipt);
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Taxi_Receipt_${Date.now()}.png`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        showAlert('ဘောင်ချာပုံ သိမ်းပြီးပါပြီ။');
    } catch (e) {
        showAlert('ပုံသိမ်း၍မရပါ။ ထပ်မံကြိုးစားပါ။');
    } finally {
        btn.disabled = false;
    }
}

async function shareReceipt() {
    if (!lastReceipt) return;
    const btn = $('btnShareReceipt');
    btn.disabled = true;
    const r = lastReceipt;
    const text = `${settings.name}\nမှ: ${r.from}\nသို့: ${r.to}\nအကွာအဝေး: ${r.dist.toFixed(2)} km\nစုစုပေါင်း: ${r.total.toLocaleString()} Ks\nဖုန်း: ${settings.phone}`;

    try {
        if (navigator.canShare) {
            try {
                const canvas = await renderReceiptCanvas(r);
                const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
                const file = new File([blob], `Taxi_Receipt_${Date.now()}.png`, { type: 'image/png' });
                if (navigator.canShare({ files: [file] })) {
                    await navigator.share({ title: settings.name, text, files: [file] });
                    return;
                }
            } catch (e) {
                if (e.name === 'AbortError') return;
            }
        }
        if (navigator.share) {
            await navigator.share({ title: settings.name, text });
        } else {
            await navigator.clipboard.writeText(text);
            showAlert('ဘောင်ချာစာသား ကူးယူပြီးပါပြီ။');
        }
    } catch (e) {
        if (e.name !== 'AbortError') showAlert('မျှဝေ၍မရပါ။');
    } finally {
        btn.disabled = false;
    }
}

function saveToHistory() {
    if (!lastReceipt) return;
    const history = readJSON('taxi_history', []);
    const r = lastReceipt;
    history.unshift({
        ts: Date.now(),
        fareNum: r.total,
        distNum: r.dist,
        isDemo: !!r.demo,
        date: new Date().toLocaleString(),
        total: r.total.toLocaleString() + ' Ks ' + (r.demo ? '(Demo)' : r.isLive ? '(Live)' : '(Est)'),
        dist: r.dist.toFixed(2) + ' km',
        route: r.from + ' → ' + r.to
    });
    if (history.length > 50) history.length = 50;   // keep last 50
    localStorage.setItem('taxi_history', JSON.stringify(history));
    lastReceipt = null;                             // prevents saving the same trip twice
    closeModal('receiptModal');
    showAlert('Trip saved.');
}

function openHistory() {
    const list = $('historyList');
    const history = readJSON('taxi_history', []);
    list.textContent = '';

    // ဒီနေ့မောင်းထားသော စာရင်းပေါင်းခြင်း (Demo ခေါက်များ မပါဝင်ပါ)
    const today = new Date().toDateString();
    let tTrips = 0, tDist = 0, tEarn = 0;
    for (const h of history) {
        if (!h.isDemo && h.ts && new Date(h.ts).toDateString() === today) {
            tTrips++;
            tDist += Number(h.distNum) || 0;
            tEarn += Number(h.fareNum) || 0;
        }
    }
    $('historySummary').hidden = !tTrips;
    $('hsTrips').textContent = tTrips;
    $('hsDist').textContent = tDist.toFixed(1) + ' km';
    $('hsEarn').textContent = tEarn.toLocaleString() + ' Ks';

    if (!history.length) {
        const d = document.createElement('div');
        d.className = 'h-empty';
        d.innerHTML = '<i class="fas fa-box-open"></i><br>';
        d.append('No saved trips yet. Trips you save from a receipt appear here.');
        list.appendChild(d);
    } else {
        const frag = document.createDocumentFragment();
        for (const h of history) {
            const row = document.createElement('div'); row.className = 'h-item';
            const left = document.createElement('div');
            const t = document.createElement('div'); t.className = 'h-total'; t.textContent = h.total;
            const d = document.createElement('div'); d.className = 'h-date'; d.textContent = h.date;
            left.append(t, d);
            if (h.route) {
                const r = document.createElement('div'); r.className = 'h-route'; r.textContent = h.route;
                left.appendChild(r);
            }
            const km = document.createElement('div'); km.className = 'h-dist'; km.textContent = h.dist;
            row.append(left, km);
            frag.appendChild(row);
        }
        list.appendChild(frag);
    }
    $('historyModal').classList.add('active');
}

function clearHistory() {
    if (confirm('Are you sure you want to clear all history?')) {
        localStorage.removeItem('taxi_history');
        openHistory();
        showAlert('History cleared.');
    }
}

// ==========================================
// 9. OFFLINE MAP DOWNLOADER
// ==========================================
const TILE_CACHE_NAME = 'map-tiles-v2';   // must match sw.js
function lon2tile(lon, z) { return Math.floor((lon + 180) / 360 * 2 ** z); }
function lat2tile(lat, z) {
    const r = lat * Math.PI / 180;
    return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z);
}

async function downloadNaypyitawMap() {
    if (!navigator.onLine) return showAlert('Internet connection required to download map data.');
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
        return showAlert('Offline mode is not ready yet. Reload the app once and try again.');
    }

    const btn = $('btnDownloadMap'), bar = $('offlineBar'), status = $('offlineStatus');
    $('offlineProgress').style.display = 'block';
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Preparing…';

    // Naypyidaw bounding box: lat 19.65-19.85, lng 96.00-96.20, zoom 13-14 (~130 tiles)
    const urls = [];
    for (const z of [13, 14]) {
        const xMin = lon2tile(96.00, z), xMax = lon2tile(96.20, z);
        const yMin = lat2tile(19.85, z), yMax = lat2tile(19.65, z);
        for (let x = xMin; x <= xMax; x++)
            for (let y = yMin; y <= yMax; y++) urls.push(`https://tile.openstreetmap.org/${z}/${x}/${y}.png`);
    }

    // Tiles already saved are skipped, so a re-run only fetches what is missing
    const cache = await caches.open(TILE_CACHE_NAME);
    const todo = [];
    for (const u of urls) if (!(await cache.match(u))) todo.push(u);

    const total = urls.length;
    let done = total - todo.length, failed = 0, next = 0;
    const paint = () => {
        const pct = Math.round(done / total * 100);
        bar.style.width = pct + '%';
        status.textContent = `Caching: ${done} / ${total} tiles`;
        btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Downloading (${pct}%)`;
    };
    paint();

    // 3 at a time (gentle on the tile server, much faster than one-by-one)
    async function worker() {
        while (next < todo.length) {
            const u = todo[next++];
            try {
                const res = await fetch(u);               // goes through the service worker, which stores it
                if (!res.ok) failed++;
            } catch (e) { failed++; }
            done++;
            paint();
            await new Promise((r) => setTimeout(r, 40));
        }
    }
    await Promise.all([worker(), worker(), worker()]);

    status.textContent = failed
        ? `Finished with ${failed} missing tiles. Tap download again to retry.`
        : 'Download complete! Map is ready for offline use.';
    btn.innerHTML = failed ? 'Download Naypyitaw map' : '<i class="fas fa-check"></i> Map Downloaded';
    btn.disabled = false;
    setTimeout(() => {
        $('offlineProgress').style.display = 'none';
        status.textContent = '';
        btn.innerHTML = 'Download Naypyitaw map';
    }, 4000);
}

// ==========================================
// 10. UI EVENTS + INIT
// ==========================================
function openSettings() { applySettingsToUI(); $('settingsModal').classList.add('active'); }
function closeModal(id) { $(id).classList.remove('active'); }

let alertTimer;
function showAlert(msg) {
    const box = $('alertBox');
    box.textContent = msg;
    box.classList.add('show');
    clearTimeout(alertTimer);
    alertTimer = setTimeout(() => box.classList.remove('show'), 3000);
}

// ==========================================
// 10a. ACTIVATION CODE SYSTEM (Phone-Bound, Offline-Ready)
// ==========================================
const ACT_KEY = 'taxi_activated';
const ACT_PHONE_KEY = 'taxi_act_phone';
const ACT_SECRET = 'KOYE-TAXI-NPT-2026';
const ACT_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function cleanPhone(p) {
    let d = String(p || '').replace(/[^\d]/g, '');
    if (d.startsWith('959')) d = '09' + d.slice(3);
    return d;
}

function generateActivationCode(phone) {
    const clean = cleanPhone(phone);
    if (clean.length < 7) return '';
    const msg = ACT_SECRET + ':' + clean;
    let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
    for (let i = 0; i < msg.length; i++) {
        const c = msg.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i * 31), 0x85ebca6b) >>> 0;
    }
    let out = '';
    for (let i = 0; i < 4; i++) {
        out += ACT_CHARS[h1 % ACT_CHARS.length];
        h1 = Math.floor(h1 / ACT_CHARS.length);
    }
    out += '-';
    for (let i = 0; i < 4; i++) {
        out += ACT_CHARS[h2 % ACT_CHARS.length];
        h2 = Math.floor(h2 / ACT_CHARS.length);
    }
    return 'KYT-' + out;
}

function isAppActivated() {
    if (localStorage.getItem(ACT_KEY) !== '1') return false;
    const savedPhone = localStorage.getItem(ACT_PHONE_KEY) || '';
    const savedCode = localStorage.getItem('taxi_act_code') || '';
    return savedPhone.length >= 7 && savedCode === generateActivationCode(savedPhone);
}

function checkActivation() {
    if (isAppActivated()) {
        maybeShowSetup();
        return;
    }
    $('actPhone').value = localStorage.getItem(KEYS.phone) || '';
    $('actCode').value = '';
    $('activationModal').classList.add('active');
}

function activateApp() {
    const phone = cleanPhone($('actPhone').value);
    const inputCode = $('actCode').value.trim().toUpperCase().replace(/\s+/g, '');
    if (phone.length < 7) {
        showAlert('ဖုန်းနံပါတ် မှန်ကန်စွာ ထည့်သွင်းပါ။');
        $('actPhone').focus();
        return;
    }
    const expected = generateActivationCode(phone);
    if (inputCode !== expected) {
        showAlert('Activation Code မမှန်ကန်ပါ။ ဖုန်းနံပါတ်နှင့် Code ကို ပြန်စစ်ပါ။');
        $('actCode').focus();
        return;
    }
    localStorage.setItem(ACT_KEY, '1');
    localStorage.setItem(ACT_PHONE_KEY, phone);
    localStorage.setItem('taxi_act_code', expected);
    if (!localStorage.getItem(KEYS.phone)) localStorage.setItem(KEYS.phone, phone);
    closeModal('activationModal');
    showAlert('App ဖွင့်လှစ်ပြီးပါပြီ။');
    maybeShowSetup();
}

// ==========================================
// 10b. FIRST-TIME SETUP
// ==========================================
const SETUP_KEY = 'taxi_setup_done';

function maybeShowSetup() {
    if (localStorage.getItem(SETUP_KEY) === '1') return;
    $('setupName').value = localStorage.getItem(KEYS.name) || '';
    $('setupPhone').value = localStorage.getItem(KEYS.phone) || '';
    $('setupBase').value = settings.base;
    $('setupKm').value = settings.km;
    $('setupMin').value = settings.minFare;
    $('setupModal').classList.add('active');
}

function completeSetup() {
    const name = $('setupName').value.trim();
    const phone = $('setupPhone').value.replace(/[^\d+]/g, '');
    if (!name) {
        showAlert('Taxi / ယာဉ်မောင်းအမည် ထည့်သွင်းပါ။');
        $('setupName').focus();
        return;
    }
    const num = (id, cur) => {
        const n = parseInt($(id).value, 10);
        return (Number.isFinite(n) && n >= 0 && n <= 1e7) ? n : cur;
    };
    settings = {
        ...settings,
        name,
        phone: phone || settings.phone,
        base: num('setupBase', settings.base),
        km: num('setupKm', settings.km),
        minFare: num('setupMin', settings.minFare)
    };
    for (const k in settings) localStorage.setItem(KEYS[k], settings[k]);
    localStorage.setItem(SETUP_KEY, '1');
    applySettingsToUI();
    updatePreview();
    closeModal('setupModal');
    showAlert('အချက်အလက်များ သိမ်းဆည်းပြီးပါပြီ။');
}

function skipSetup() {
    localStorage.setItem(SETUP_KEY, '1');
    closeModal('setupModal');
}

function main() {
    initMap();
    applySettingsToUI();
    renderRecents();
    updatePreview();

    $('startInput').addEventListener('input', () => onSearchInput('start'));
    $('endInput').addEventListener('input', () => onSearchInput('end'));
    for (const id of ['startInput', 'endInput']) {
        $(id).addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.target.blur(); document.querySelectorAll('.suggestions-list').forEach((el) => el.classList.remove('active')); }
        });
    }

    // Hide suggestions when tapping outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.route-box'))
            document.querySelectorAll('.suggestions-list').forEach((el) => el.classList.remove('active'));
    });

    // Modals: tap the dark backdrop or press Escape to close (except setup & activation)
    document.querySelectorAll('.modal').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m && m.id !== 'setupModal' && m.id !== 'activationModal') closeModal(m.id); }));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') document.querySelectorAll('.modal.active').forEach((m) => { if (m.id !== 'setupModal' && m.id !== 'activationModal') closeModal(m.id); });
    });

    // Keep the floating call button just above the bottom card, whatever its height
    const card = $('controlsCard');
    const syncCard = () => document.documentElement.style.setProperty('--card-h', card.offsetHeight + 'px');
    syncCard();
    if ('ResizeObserver' in window) new ResizeObserver(syncCard).observe(card);

    setupHoldToStop();
    checkActivation();
    setTimeout(maybeResumeLive, 600);
}

window.addEventListener('DOMContentLoaded', main);

// PWA Service Worker
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        const hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.register('./sw.js').catch((err) => console.log('Service Worker registration failed:', err));
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (hadController) showAlert('App updated. Reopen to use the latest version.');
        });
    });
}
