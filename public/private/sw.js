const CACHE='vetogram-private-shell-v5-chat2';
const SHELL=['/private/index.html','/private/private-v3.css','/private/private-v5.js','/private/manifest.webmanifest','/private/icon.svg','/private/icon-192.png','/private/icon-512.png'];
self.addEventListener('install',event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('vetogram-private-shell-')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
 const url=new URL(event.request.url);
 // No API responses, messages, stories, media, login grants or session cookies in Cache Storage.
 if(event.request.method!=='GET'||url.origin!==self.location.origin)return;
 if(event.request.mode==='navigate'&&url.pathname.startsWith('/private/')){
   event.respondWith(fetch(event.request).catch(()=>caches.match('/private/index.html')));return;
 }
 if(!SHELL.includes(url.pathname))return;
 event.respondWith(caches.match(url.pathname).then(cached=>cached||fetch(event.request)));
});
