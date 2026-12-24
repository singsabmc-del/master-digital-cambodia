/* Master Digital service worker: app shell offline, always fresh manifest/icons when online. */
const V='md-v5';
const SHELL=['/','/index.html','/logo.png','/logo-dark.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET')return;
  // Never cache Firebase APIs, Telegram API, auth or video
  if(u.origin!==location.origin&&!/fonts\.(googleapis|gstatic)\.com$|www\.gstatic\.com$/.test(u.hostname))return;
  // Always fetch dynamic manifest and synced app icons network-first so logo updates apply immediately
  if(u.origin===location.origin&&(u.pathname==='/manifest.webmanifest'||u.pathname.startsWith('/app-icon/')||/^\/((icon-192|icon-512|maskable-192|maskable-512|apple-touch-icon|favicon|mark)\.png|favicon\.ico)$/.test(u.pathname))){
    e.respondWith(fetch(r).then(res=>{if(res.ok){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>caches.match(r)));
    return;
  }
  if(r.mode==='navigate'){ // pages: network first, offline fallback
    e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(V).then(c=>c.put(u.pathname==='/admin'||u.pathname==='/admin.html'?'/admin.html':'/index.html',cp));return res}).catch(()=>caches.match(u.pathname.startsWith('/admin')?'/admin.html':'/index.html')));
    return;
  }
  // static assets, fonts and the Firebase SDK files: cache first, refresh in background
  e.respondWith(caches.match(r).then(hit=>{const net=fetch(r).then(res=>{if(res.ok||res.type==='opaque'){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}return res}).catch(()=>hit);return hit||net}));
});
