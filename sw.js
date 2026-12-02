const CACHE_NAME = 'taxi-app-v9';
const TILE_CACHE = 'map-tiles-v2';

// ဤ Web App အလုပ်လုပ်ရန် မရှိမဖြစ်လိုအပ်သော အခြေခံဖိုင်များ
const ASSETS = [
    './',
    './index.html',
    './style.css',
    './app.js',
    './manifest.json',
    './locations.js',
    './icon.png',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
    'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.css',
    'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.js',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
    'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;700;800&family=Padauk:wght@400;700&display=swap'
];

// Install Event - အခြေခံဖိုင်များကို Download လုပ်ပြီး သိမ်းဆည်းခြင်း
self.addEventListener('install', (e) => {
    self.skipWaiting();
    e.waitUntil(
        caches.open(CACHE_NAME).then(cache => {
            return cache.addAll(ASSETS);
        })
    );
});

// Activate Event - Version အဟောင်းများကို ရှင်းလင်းခြင်း
self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then(keys => {
            return Promise.all(
                keys.filter(key => key !== CACHE_NAME && key !== TILE_CACHE)
                    .map(key => caches.delete(key))
            );
        })
    );
});

// Fetch Event - ဖိုင်များကို လှမ်းတောင်းတိုင်း ကြားဖြတ်စစ်ဆေးခြင်း
self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);

    // မြေပုံ အကွက်များ (Map Tiles) အတွက် သီးသန့် Logic
    if (url.hostname.includes('tile.openstreetmap.org')) {
        e.respondWith(
            caches.match(e.request).then(cachedResponse => {
                // Cache ထဲမှာရှိရင် အဲဒါကို တန်းပေးမယ် (Offline အလုပ်လုပ်ရန်)
                if (cachedResponse) {
                    return cachedResponse;
                }
                
                // Cache ထဲမှာ မရှိရင် Network ကနေ ဆွဲပြီး Cache ထဲသိမ်းမယ်
                return fetch(e.request).then(networkResponse => {
                    if(!networkResponse || networkResponse.status !== 200 || networkResponse.type !== 'basic' && networkResponse.type !== 'cors') {
                        return networkResponse;
                    }
                    const responseToCache = networkResponse.clone();
                    caches.open(TILE_CACHE).then(cache => {
                        cache.put(e.request, responseToCache);
                    });
                    return networkResponse;
                }).catch(() => {
                    // အင်တာနက်မရှိဘဲ Cache ထဲမှာလည်း မရှိရင် ဗလာပုံပြမည်
                    return new Response('', {status: 404, statusText: 'Offline'}); 
                });
            })
        );
        return; // မြေပုံအတွက် အောက်က Logic ကို ဆက်မလုပ်အောင် တားသည်
    }

    // အခြား ပုံမှန် Web ဖိုင်များအတွက် (Cache-First, Fallback to Network Strategy)
    e.respondWith(
        caches.match(e.request).then(cachedResponse => {
            if (cachedResponse) {
                return cachedResponse;
            }
            return fetch(e.request).catch(() => {
                // Page များကို မရပါက index.html သို့ ပြန်ပို့မည် (PWA Offline Fallback)
                if (e.request.mode === 'navigate') {
                    return caches.match('./index.html');
                }
            });
        })
    );
});


