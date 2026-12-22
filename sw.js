/* ============================================================
   sw.js — Service Worker do Romaneio HBJ
   - Deixa o app abrir e funcionar offline (cache dos arquivos).
   - Background Sync: ao voltar a internet, acorda o app pra enviar a fila.
   ============================================================ */
const CACHE = 'romaneio-hbj-v1';
const ARQUIVOS = [
  './',
  './index.html',
  './dados.js',
  './config.js',
  './sync.js',
  './manifest.json'
];

// instala e guarda os arquivos essenciais
self.addEventListener('install', (e)=>{
  e.waitUntil(
    caches.open(CACHE).then(c=>c.addAll(ARQUIVOS).catch(()=>{})).then(()=>self.skipWaiting())
  );
});

// limpa caches antigos
self.addEventListener('activate', (e)=>{
  e.waitUntil(
    caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())
  );
});

// responde offline: usa cache, cai pra rede; chamadas ao Supabase sempre vão à rede
self.addEventListener('fetch', (e)=>{
  const url = e.request.url;
  // nunca cacheia API/Storage do Supabase
  if(url.includes('supabase.co') || url.includes('/rest/v1') || url.includes('/storage/v1')){
    return; // deixa passar direto pra rede
  }
  if(e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(resp=>{
      return resp || fetch(e.request).then(r=>{
        // guarda cópia dos recursos próprios
        if(r && r.status===200 && (url.includes(self.registration.scope))){
          const clone = r.clone();
          caches.open(CACHE).then(c=>c.put(e.request, clone)).catch(()=>{});
        }
        return r;
      }).catch(()=> resp);
    })
  );
});

// Background Sync: dispara quando a internet volta (mesmo com app fechado, no Android)
self.addEventListener('sync', (e)=>{
  if(e.tag === 'sync-romaneios'){
    e.waitUntil(acordarClientesParaSincronizar());
  }
});

// Periodic Background Sync: o navegador acorda o app de tempos em tempos pra esvaziar a fila
self.addEventListener('periodicsync', (e)=>{
  if(e.tag === 'sync-romaneios-periodico'){
    e.waitUntil(acordarClientesParaSincronizar());
  }
});

// acorda as abas abertas pra sincronizar; se não houver, abre uma
async function acordarClientesParaSincronizar(){
  const lista = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
  if(lista.length){
    lista.forEach(c=>c.postMessage({ tipo:'sync-romaneios' }));
  } else {
    // nenhuma aba aberta: abre o app em segundo plano pra ele esvaziar a fila
    try{ await self.clients.openWindow('./index.html'); }catch(_){}
  }
}
