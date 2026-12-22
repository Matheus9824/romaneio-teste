/* ============================================================
   sync.js — fila offline + sincronização automática
   - Guarda cada viagem finalizada no IndexedDB (aguenta as fotos).
   - Tenta enviar na hora; o que falhar fica na fila.
   - Reenvia sozinho ao voltar a internet (online, visibilitychange)
     e pede Background Sync ao Service Worker (Android envia com app fechado).
   ============================================================ */
(function(){
  const DB_NOME = 'romaneio_fila';
  const STORE = 'pendentes';

  function abrirDB(){
    return new Promise((res,rej)=>{
      const req = indexedDB.open(DB_NOME, 1);
      req.onupgradeneeded = ()=>{
        const db = req.result;
        if(!db.objectStoreNames.contains(STORE)){
          db.createObjectStore(STORE, { keyPath:'id' });
        }
      };
      req.onsuccess = ()=>res(req.result);
      req.onerror = ()=>rej(req.error);
    });
  }

  async function addPendente(viagem){
    const db = await abrirDB();
    return new Promise((res,rej)=>{
      const tx = db.transaction(STORE,'readwrite');
      const item = { id: viagem.id || ('v_'+Date.now()+'_'+Math.random().toString(36).slice(2,8)), viagem, criado_em: Date.now() };
      tx.objectStore(STORE).put(item);
      tx.oncomplete = ()=>res(item.id);
      tx.onerror = ()=>rej(tx.error);
    });
  }

  async function listarPendentes(){
    const db = await abrirDB();
    return new Promise((res,rej)=>{
      const tx = db.transaction(STORE,'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = ()=>res(req.result||[]);
      req.onerror = ()=>rej(req.error);
    });
  }

  async function removerPendente(id){
    const db = await abrirDB();
    return new Promise((res,rej)=>{
      const tx = db.transaction(STORE,'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = ()=>res();
      tx.onerror = ()=>rej(tx.error);
    });
  }

  async function contarPendentes(){
    const p = await listarPendentes();
    return p.length;
  }

  // há um Service Worker ativo para este app? (mesmo que ainda não controle a página)
  async function temSWAtivo(){
    if(!('serviceWorker' in navigator)) return false;
    try{ const reg=await navigator.serviceWorker.getRegistration(); return !!(reg && reg.active); }
    catch(_){ return false; }
  }

  let sincronizando = false;
  /* Tenta enviar tudo que está na fila. Usa window.enviarViagemSupabase (do index).
     IMPORTANTE: se houver Service Worker ativo, QUEM ENVIA é o SW (evita envio duplicado).
     A aba só envia quando não há SW (navegador antigo/sem suporte). */
  async function sincronizar(){
    if(sincronizando) return;
    if(!navigator.onLine) return;
    sincronizando = true;
    try{
      if(await temSWAtivo()){ await pedirEnvioAoSW(); return; } // delega ao SW; a aba não envia
      if(typeof window.enviarViagemSupabase !== 'function') return;
      const pend = await listarPendentes();
      for(const item of pend){
        try{
          const res = await window.enviarViagemSupabase(item.viagem);
          if(res && res.ok){ await removerPendente(item.id); }
          else { break; } // falhou (provável sem net) — tenta tudo de novo depois
        }catch(e){ break; }
      }
    } finally {
      sincronizando = false;
      if(typeof window.atualizarBadgeFila === 'function'){
        try{ window.atualizarBadgeFila(await contarPendentes()); }catch(_){}
      }
    }
  }

  async function pedirBackgroundSync(){
    try{
      if(!('serviceWorker' in navigator) || !('SyncManager' in window)) return;
      const reg = await navigator.serviceWorker.ready;
      await reg.sync.register('sync-romaneios');
      if('periodicSync' in reg){
        const st = await navigator.permissions.query({name:'periodic-background-sync'});
        if(st.state==='granted') await reg.periodicSync.register('sync-romaneios-periodico', { minInterval: 15*60*1000 });
      }
    }catch(_){}
  }

  /* API pública */
  window.FilaOffline = {
    enfileirar: async function(viagem){
      const id = await addPendente(viagem);
      // não espera: se o SW não estiver pronto, a viagem já está salva e a tela segue
      pedirBackgroundSync();
      // tenta já: sincronizar() decide sozinho (SW em background, ou a aba se não houver SW)
      sincronizar();
      if(typeof window.atualizarBadgeFila === 'function'){
        try{ window.atualizarBadgeFila(await contarPendentes()); }catch(_){}
      }
      return id;
    },
    sincronizar: sincronizar,
    contar: contarPendentes,
    pendente: async id => (await listarPendentes()).some(i=>i.id===id)
  };

  // gatilhos automáticos de reenvio (sincronizar decide: SW ou aba)
  window.addEventListener('online', ()=>{ sincronizar(); });
  document.addEventListener('visibilitychange', ()=>{ if(!document.hidden){ sincronizar(); } });
  window.addEventListener('focus', ()=>{ sincronizar(); });
  // ao carregar, tenta esvaziar a fila
  window.addEventListener('load', ()=>{ setTimeout(()=>{ sincronizar(); }, 1500); });

  // o Service Worker avisa quando o Background Sync disparou / enviou a fila
  if('serviceWorker' in navigator){
    navigator.serviceWorker.addEventListener('message', (ev)=>{
      const t = ev.data && ev.data.tipo;
      if(t === 'sync-romaneios'){ sincronizar(); }
      if(t === 'fila-atualizada'){
        if(typeof window.atualizarBadgeFila === 'function'){
          contarPendentes().then(window.atualizarBadgeFila).catch(()=>{});
        }
      }
    });
  }

  // pede ao SW que envie a fila agora (ele envia sozinho, mesmo com app em background)
  async function pedirEnvioAoSW(){
    try{
      if('serviceWorker' in navigator){
        const reg = await navigator.serviceWorker.ready;
        if(reg.active) reg.active.postMessage({ tipo:'enviar-agora' });
      }
    }catch(_){}
  }
})();
