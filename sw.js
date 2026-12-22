/* ============================================================
   sw.js — Service Worker do Romaneio HBJ
   - Deixa o app abrir e funcionar offline (cache dos arquivos).
   - ENVIA a fila direto ao Supabase de dentro do próprio SW,
     sem precisar reabrir o app (Background Sync + Periodic Sync).
   ============================================================ */
const CACHE = 'romaneio-hbj-v3';
const ARQUIVOS = [
  './','./index.html','./dados.js','./config.js','./sync.js','./manifest.json'
];

/* credenciais do Supabase (a chave é publishable/pública — já fica exposta no navegador) */
const SUPA_URL = 'https://rmrmwqtzjrdensjvgxzz.supabase.co';
const SUPA_KEY = 'sb_publishable_eMFR3mpiEQyQB_nXsV3aRw_sepdA-6_';

/* ---------- ciclo de vida ---------- */
self.addEventListener('install', (e)=>{
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ARQUIVOS).catch(()=>{})).then(()=>self.skipWaiting()));
});
self.addEventListener('activate', (e)=>{
  e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', (e)=>{
  const url = e.request.url;
  if(url.includes('supabase.co')) return; // API/Storage sempre vão à rede
  if(e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(resp=> resp || fetch(e.request).then(r=>{
      if(r && r.status===200 && url.includes(self.registration.scope)){
        const clone=r.clone(); caches.open(CACHE).then(c=>c.put(e.request, clone)).catch(()=>{});
      }
      return r;
    }).catch(()=>resp))
  );
});

/* ---------- gatilhos de envio em background ---------- */
self.addEventListener('sync', (e)=>{
  if(e.tag === 'sync-romaneios') e.waitUntil(enviarFilaNoSW());
});
self.addEventListener('periodicsync', (e)=>{
  if(e.tag === 'sync-romaneios-periodico') e.waitUntil(enviarFilaNoSW());
});
self.addEventListener('message', (e)=>{
  if(e.data && e.data.tipo === 'enviar-agora') e.waitUntil(enviarFilaNoSW());
});

/* ---------- IndexedDB (mesma base do sync.js) ---------- */
const DB_NOME='romaneio_fila', STORE='pendentes';
function abrirDB(){
  return new Promise((res,rej)=>{
    const req=indexedDB.open(DB_NOME,1);
    req.onupgradeneeded=()=>{ const db=req.result; if(!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE,{keyPath:'id'}); };
    req.onsuccess=()=>res(req.result); req.onerror=()=>rej(req.error);
  });
}
function lerTudo(){
  return abrirDB().then(db=>new Promise((res,rej)=>{
    const r=db.transaction(STORE,'readonly').objectStore(STORE).getAll();
    r.onsuccess=()=>res(r.result||[]); r.onerror=()=>rej(r.error);
  }));
}
function remover(id){
  return abrirDB().then(db=>new Promise((res,rej)=>{
    const tx=db.transaction(STORE,'readwrite'); tx.objectStore(STORE).delete(id);
    tx.oncomplete=()=>res(); tx.onerror=()=>rej(tx.error);
  }));
}
// marca um item como "enviando" de forma atômica; retorna false se já estava marcado
function reservar(id){
  return abrirDB().then(db=>new Promise((res,rej)=>{
    const tx=db.transaction(STORE,'readwrite'); const st=tx.objectStore(STORE);
    const g=st.get(id);
    g.onsuccess=()=>{
      const it=g.result;
      if(!it){ res(false); return; }               // já removido por outro envio
      if(it.enviando){ res(false); return; }        // já está sendo enviado
      it.enviando=true; st.put(it);
    };
    tx.oncomplete=()=>res(true); tx.onerror=()=>rej(tx.error);
  }));
}
// desmarca (libera pra tentar de novo se o envio falhou)
function liberar(id){
  return abrirDB().then(db=>new Promise((res)=>{
    const tx=db.transaction(STORE,'readwrite'); const st=tx.objectStore(STORE);
    const g=st.get(id);
    g.onsuccess=()=>{ const it=g.result; if(it){ it.enviando=false; st.put(it); } };
    tx.oncomplete=()=>res(); tx.onerror=()=>res();
  }));
}

/* ---------- envio direto ao Supabase (REST) ---------- */
const H = { 'apikey':SUPA_KEY, 'Authorization':'Bearer '+SUPA_KEY, 'Content-Type':'application/json' };
const nump = v => { v=(v||'').toString().replace(/\./g,'').replace(',','.'); const n=parseFloat(v); return isNaN(n)?null:n; };
const kmInt = v => { const n=parseInt((v||'').replace(/\D/g,''),10); return isNaN(n)?null:n; };

async function dataUrlParaBlob(dataUrl){
  const resp = await fetch(dataUrl); return await resp.blob();
}

async function enviarUma(d){
  // 1) cria a viagem
  const kmIni=kmInt(d.kmIni), kmFim=kmInt(d.kmFim);
  const viagem={
    n_controle:d.nControle, nf:d.nf||null, origem:d.origem||null, destino:d.destino||null,
    produto:(d.produtos&&d.produtos[0])||null, peso:nump(d.qtdEntregue), unidade:d.unEntregue||null,
    data_carregamento:d.dataCarreg||null, data_entrega:d.dataEntrega||null,
    motorista:d.motorista||null, placa:d.placa||null, carreta1:d.carreta1||null, dolly:d.dolly||null, carreta2:d.carreta2||null,
    km_inicial:kmIni, km_final:kmFim, km_rodado:(kmFim&&kmIni)?(kmFim-kmIni):null,
    observacoes:d.obs||null, recebimento:d.recebimento||null, assinatura_motorista:d.assinMot||null
  };
  const rv=await fetch(SUPA_URL+'/rest/v1/viagens', {method:'POST', headers:{...H,'Prefer':'return=representation'}, body:JSON.stringify(viagem)});
  if(!rv.ok) throw new Error('viagens '+rv.status);
  const viagemId=(await rv.json())[0].id;

  // 2) cargas
  const cargas=[{ordem:1, romaneio:d.nControle, nf:d.nf, peso:nump(d.qtdEntregue), unidade:d.unEntregue, produto:(d.produtos&&d.produtos[0])||null, origem:d.origem, destino:d.destino}];
  (d.insercoes||[]).forEach((x,i)=>cargas.push({ordem:i+2, romaneio:x.romaneio, nf:x.nf, peso:nump(x.peso), unidade:x.un, produto:x.produto, origem:x.origem, destino:x.destino}));

  // 3) fotos (várias por carga) -> Storage
  const fotos=d.fotosCanhoto||[];
  for(let i=0;i<cargas.length;i++){
    let arr=fotos[i]; if(!Array.isArray(arr)) arr=arr?[arr]:[];
    const paths=[];
    for(let k=0;k<arr.length;k++){
      if(!arr[k]) continue;
      try{
        const blob=await dataUrlParaBlob(arr[k]);
        const path=viagemId+'/carga'+(i+1)+'_'+(k+1)+'_'+Date.now()+'.jpg';
        const up=await fetch(SUPA_URL+'/storage/v1/object/canhotos/'+path, {method:'POST', headers:{'apikey':SUPA_KEY,'Authorization':'Bearer '+SUPA_KEY,'Content-Type':blob.type||'image/jpeg','x-upsert':'true'}, body:blob});
        if(up.ok) paths.push(path);
      }catch(_){}
    }
    if(paths.length) cargas[i].foto_canhoto_path=paths.join(';');
  }

  // 4) grava cargas
  const rc=await fetch(SUPA_URL+'/rest/v1/cargas', {method:'POST', headers:H, body:JSON.stringify(cargas.map(c=>({...c, viagem_id:viagemId})))});
  if(!rc.ok) throw new Error('cargas '+rc.status);
  return viagemId;
}

let rodando=false;
async function enviarFilaNoSW(){
  if(rodando) return; rodando=true;
  try{
    const pend=await lerTudo();
    for(const item of pend){
      const ok = await reservar(item.id);      // trava o item (evita envio duplicado)
      if(!ok) continue;                        // outro envio já pegou esse
      try{ await enviarUma(item.viagem); await remover(item.id); }
      catch(e){ await liberar(item.id); break; } // falhou (provável sem net) — libera e para
    }
    // avisa as abas abertas (pra atualizar o badge, se houver)
    const cs=await self.clients.matchAll({type:'window', includeUncontrolled:true});
    cs.forEach(c=>c.postMessage({tipo:'fila-atualizada'}));
  } finally { rodando=false; }
}
