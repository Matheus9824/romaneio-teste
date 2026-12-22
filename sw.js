/* ============================================================
   sw.js — Service Worker do Romaneio HBJ
   - Deixa o app abrir e funcionar offline (cache dos arquivos).
   - ENVIA a fila direto ao Supabase de dentro do próprio SW,
     sem precisar reabrir o app (Background Sync + Periodic Sync).
   ============================================================ */
const CACHE = 'romaneio-hbj-v6';
const ARQUIVOS = [
  './','./index.html','./dados.js','./config.js','./sync.js','./manifest.json','./icon-192.png','./icon-512.png',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.0/dist/umd/supabase.min.js'
];

/* credenciais do Supabase (a chave é publishable/pública — já fica exposta no navegador) */
const SUPA_URL = 'https://rmrmwqtzjrdensjvgxzz.supabase.co';
const SUPA_KEY = 'sb_publishable_eMFR3mpiEQyQB_nXsV3aRw_sepdA-6_';

/* ---------- ciclo de vida ---------- */
self.addEventListener('install', (e)=>{
  e.waitUntil(caches.open(CACHE).then(c=>Promise.all(ARQUIVOS.map(a=>c.add(a).catch(()=>{})))).then(()=>self.skipWaiting()));
});
self.addEventListener('activate', (e)=>{
  e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));
});
/* Arquivos do app: internet primeiro (versão nova entra sozinha), cópia salva se não
   houver sinal ou se demorar mais de 4s. Fontes e bibliotecas: cópia salva primeiro. */
async function redePrimeiro(req){
  const c=await caches.open(CACHE);
  const rede=fetch(req).then(r=>{ if(r.ok) c.put(req,r.clone()).catch(()=>{}); return r; });
  rede.catch(()=>{});
  const salvo=await c.match(req,{ignoreSearch:true});
  if(!salvo) return rede;
  const espera=new Promise(res=>setTimeout(()=>res(salvo),4000));
  return Promise.race([rede.then(r=>r.ok?r:salvo).catch(()=>salvo), espera]);
}
async function cachePrimeiro(req){
  const c=await caches.open(CACHE);
  const salvo=await c.match(req); if(salvo) return salvo;
  const r=await fetch(req);
  if(r.ok||r.type==='opaque') c.put(req,r.clone()).catch(()=>{});
  return r;
}
self.addEventListener('fetch', (e)=>{
  if(e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if(url.origin === self.location.origin) e.respondWith(redePrimeiro(e.request));
  else if(/(^|\.)(jsdelivr\.net|googleapis\.com|gstatic\.com)$/.test(url.hostname)) e.respondWith(cachePrimeiro(e.request));
});

/* ---------- gatilhos de envio em background ---------- */
self.addEventListener('sync', (e)=>{
  // se sobrar viagem, devolve erro: é isso que faz o Android agendar nova tentativa
  if(e.tag === 'sync-romaneios') e.waitUntil(enviarFilaNoSW().then(lerTudo).then(p=>{ if(p.length) throw new Error('fila pendente'); }));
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
// altera um item da fila numa única transação; fn devolve false para não gravar
function alterar(id, fn){
  return abrirDB().then(db=>new Promise((res,rej)=>{
    const tx=db.transaction(STORE,'readwrite'); const st=tx.objectStore(STORE); let ok=false;
    const g=st.get(id);
    g.onsuccess=()=>{ const it=g.result; if(it && fn(it)!==false){ ok=true; st.put(it); } };
    tx.oncomplete=()=>res(ok); tx.onerror=()=>rej(tx.error);
  }));
}
/* A reserva vence: se o Android matar o envio no meio, a viagem volta a ser tentada.
   É renovada a cada foto enviada. */
const RESERVA_MS=3*60*1000;
const reservar=id=>alterar(id,it=>{ if(typeof it.enviando==='number' && Date.now()-it.enviando<RESERVA_MS) return false; it.enviando=Date.now(); });
const liberar=id=>alterar(id,it=>{ it.enviando=0; });
// guarda o que já subiu, para a próxima tentativa continuar em vez de duplicar
const gravarProgresso=(id,p)=>alterar(id,it=>{ it.progresso=p; it.enviando=Date.now(); });

/* ---------- envio direto ao Supabase (REST) ---------- */
const H = { 'apikey':SUPA_KEY, 'Authorization':'Bearer '+SUPA_KEY, 'Content-Type':'application/json' };
const nump = v => { v=(v||'').toString().replace(/\./g,'').replace(',','.'); const n=parseFloat(v); return isNaN(n)?null:n; };
const kmInt = v => { const n=parseInt((v||'').replace(/\D/g,''),10); return isNaN(n)?null:n; };

async function dataUrlParaBlob(dataUrl){
  const resp = await fetch(dataUrl); return await resp.blob();
}

/* Grava uma linha com id gerado aqui no aparelho. Se a resposta se perder e a tentativa
   repetir, o banco responde "já existe" (23505) e isso conta como enviado: nunca duplica. */
async function gravar(tabela, corpo){
  const r=await fetch(SUPA_URL+'/rest/v1/'+tabela, {method:'POST', headers:{...H,'Prefer':'return=minimal'}, body:JSON.stringify(corpo)});
  if(r.ok) return;
  const erro=await r.json().catch(()=>({}));
  if(r.status===409 && erro.code==='23505') return;
  const e=erroHttp(tabela,r); e.code=erro.code; throw e;
}
function erroHttp(oque,r){ const e=new Error(oque+' '+r.status); e.http=r.status; return e; }

async function enviarUma(item){
  const d=item.viagem, prog=item.progresso||{fotos:{}};
  // 1) cria a viagem
  const kmIni=kmInt(d.kmIni), kmFim=kmInt(d.kmFim);
  const viagem={
    n_controle:d.nControle, nf:d.nf||null, origem:d.origem||null, destino:d.destino||null,
    produto:(d.produtos&&d.produtos[0])||null, peso:nump(d.qtdEntregue), unidade:d.unEntregue||null,
    data_carregamento:d.dataCarreg||null, data_entrega:d.dataEntrega||null,
    motorista:d.motorista||null, placa:d.placa||null, carreta1:d.carreta1||null, dolly:d.dolly||null, carreta2:d.carreta2||null,
    km_inicial:kmIni, km_final:kmFim, km_rodado:(kmFim&&kmIni)?(kmFim-kmIni):null,
    observacoes:d.obs||null, recebimento:d.recebimento||null, assinatura_motorista:d.assinMot||null, programacao_id:d.programacaoId||null
  };
  if(!prog.viagemId){ prog.viagemId=d.uuid||crypto.randomUUID(); await gravarProgresso(item.id,prog); }
  if(!prog.viagemOk){
    await gravar('viagens',{id:prog.viagemId,...viagem});
    prog.viagemOk=true;
    await gravarProgresso(item.id,prog);
  }
  const viagemId=prog.viagemId;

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
      const chave=i+'_'+k;
      if(!prog.fotos[chave]){
        const blob=await dataUrlParaBlob(arr[k]);
        const tipo=((d.fotosTipo||[])[i]||[])[k]; // romaneio, ticket ou canhoto: vai no nome do arquivo
        const path=viagemId+'/carga'+(i+1)+(tipo?'_'+tipo:'')+'_'+(k+1)+'_'+Date.now()+'.jpg';
        const up=await fetch(SUPA_URL+'/storage/v1/object/canhotos/'+path, {method:'POST', headers:{'apikey':SUPA_KEY,'Authorization':'Bearer '+SUPA_KEY,'Content-Type':blob.type||'image/jpeg'}, body:blob});
        if(!up.ok) throw erroHttp('foto',up); // não descarta foto: tenta de novo depois
        prog.fotos[chave]=path;
        await gravarProgresso(item.id,prog);
      }
      paths.push(prog.fotos[chave]);
    }
    cargas[i].foto_canhoto_path=paths.join(';')||null;
  }

  // 4) grava cargas
  if(!prog.cargaIds){ prog.cargaIds=cargas.map(()=>crypto.randomUUID()); await gravarProgresso(item.id,prog); }
  try{ await gravar('cargas',cargas.map((c,i)=>({id:prog.cargaIds[i], ...c, viagem_id:viagemId}))); }
  catch(e){
    // a viagem foi excluída no painel antes de terminar de chegar: manda inteira de novo
    if(e.code==='23503'){ prog.viagemOk=false; await gravarProgresso(item.id,prog); }
    throw e;
  }
  return viagemId;
}

let rodando=null, denovo=false;
function enviarFilaNoSW(){
  if(rodando){ denovo=true; return rodando; } // chegou viagem nova durante o envio: passa de novo
  rodando=(async()=>{ do{ denovo=false; await passarFila(); }while(denovo); })().finally(()=>{ rodando=null; });
  return rodando;
}
async function passarFila(){
    const pend=await lerTudo();
    for(const item of pend){
      const ok = await reservar(item.id);      // trava o item (evita envio duplicado)
      if(!ok) continue;                        // outro envio já pegou esse
      try{ await enviarUma(item); await remover(item.id); }
      catch(e){ await liberar(item.id); if(!e.http) break; } // sem net: para; recusa do servidor: segue para a próxima
    }
    // avisa as abas abertas (pra atualizar o badge, se houver)
    const cs=await self.clients.matchAll({type:'window', includeUncontrolled:true});
    cs.forEach(c=>c.postMessage({tipo:'fila-atualizada'}));
}
