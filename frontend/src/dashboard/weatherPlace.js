// This device's position, for the Weather widget and the greeting's weather.
const HERE_KEY = 'nexus.weather.here';   // last known coords, so a revisit paints at once
export function readHere() {
  try {
    const v = JSON.parse(localStorage.getItem(HERE_KEY) || 'null');
    return v && Number.isFinite(v.lat) && Number.isFinite(v.lon) ? v : null;
  } catch { return null; }
}
export function saveHere(v) {
  try { localStorage.setItem(HERE_KEY, JSON.stringify(v)); } catch { /* private mode: fine */ }
}

// The browser's position, once per visit; resolves null when refused/unavailable.
export function locate() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve({ error: 'unsupported' }); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      (e) => resolve({ error: e?.code === 1 ? 'denied' : 'unavailable' }),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 30 * 60 * 1000 },
    );
  });
}
