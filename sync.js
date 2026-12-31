'use strict';
// ---------- Sincronización entre dispositivos ----------
// Forma principal: iniciar sesión con Google; cada cuenta solo puede leer y escribir su propia fila
// (tabla mi_energia_user_data). Alternativa: enlace privado con código (funciones mi_energia_get/put).
// Con Google activo también puede haber un enlace para un asistente (S.settings.assistCode): esa copia
// se combina en cada sincronización para que los cambios del asistente lleguen a todos los dispositivos.
// Cada día y cada sección de ajustes lleva la hora de su último cambio; al combinar gana el más reciente.

const SYNC_URL = 'https://utclwftzsyjrxplzdalt.supabase.co'; // proyecto manos-libres, tabla mi_energia_sync
const SYNC_KEY = 'sb_publishable_ry_cXttEc3PnH8F__sEKhA_Svj-h5gh'; // llave pública: puede ir en el código
const SYNC_STORE = 'energia.sync';
const META_PARTS = ['settings', 'customFoods', 'recipes', 'caffProducts', 'experiments'];

let sync = {};
try { sync = JSON.parse(localStorage.getItem(SYNC_STORE)) || {}; } catch (e) { sync = {}; }
function saveSync() { try { localStorage.setItem(SYNC_STORE, JSON.stringify(sync)); } catch (e) { /* sin espacio */ } }
let syncStatus = '';
// Al volver de la pantalla de Google la dirección trae ?code=…; se revisa antes de que Supabase la limpie
const fromGoogle = /[?&]code=/.test(location.search);
let switching = false; // true mientras se cambia de cuenta: no se guarda ni se sincroniza nada

// Cliente de Supabase (cargado desde el CDN; sin internet al abrir, la app funciona sin sincronizar)
const sb = window.supabase?.createClient(SYNC_URL, SYNC_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce', storageKey: 'energia.auth' },
});
let session = null;
function syncMode() { return session ? 'google' : sync.code ? 'link' : null; }

// Partes que se sincronizan por separado ('d:fecha' para cada día). La vista (ui) es de cada dispositivo.
function syncParts(st) {
  const p = {};
  for (const k of Object.keys(st.days || {})) p['d:' + k] = st.days[k];
  for (const k of META_PARTS) p[k] = st[k];
  return p;
}
let snap = null;
function takeSnap() { snap = Object.fromEntries(Object.entries(syncParts(S)).map(([k, v]) => [k, JSON.stringify(v)])); }

// Marca con la hora actual lo que cambió desde la última vez (se llama en cada guardado)
function stampChanges() {
  if (!snap) takeSnap();
  S._u ||= {};
  const now = Date.now();
  for (const [k, v] of Object.entries(syncParts(S))) {
    const j = JSON.stringify(v);
    if (snap[k] === j) continue;
    // Un día vacío que solo se abrió para verlo no cuenta como cambio
    if (k.startsWith('d:') && snap[k] === undefined && !hasData(v)) continue;
    S._u[k] = now;
    snap[k] = j;
  }
}

// Combina dos estados: por cada día / sección gana el cambio más reciente
function mergeState(L, R) {
  const out = { ...L, days: {}, _u: {} };
  const wiped = Math.max(L._wiped || 0, R._wiped || 0);
  if (wiped) out._wiped = wiped;
  const lp = syncParts(L), rp = syncParts(R);
  for (const k of new Set([...Object.keys(lp), ...Object.keys(rp)])) {
    const lv = lp[k], rv = rp[k];
    const lu = L._u?.[k] || 0, ru = R._u?.[k] || 0;
    let v, u;
    if (lv === undefined) { v = rv; u = ru; }
    else if (rv === undefined) { v = lv; u = lu; }
    else if (k.startsWith('d:') && !hasData(lv)) { v = rv; u = ru; }
    else if (k.startsWith('d:') && !hasData(rv)) { v = lv; u = lu; }
    else if (lu !== ru) { [v, u] = lu > ru ? [lv, lu] : [rv, ru]; }
    // Sin hora de cambio en ninguno (datos de antes de sincronizar): se queda el más completo
    else { v = JSON.stringify(lv).length >= JSON.stringify(rv).length ? lv : rv; u = lu; }
    if (k.startsWith('d:')) {
      if (u < wiped) continue; // borrado con "Borrar todos los datos"
      out.days[k.slice(2)] = v;
    } else out[k] = v;
    if (u) out._u[k] = u;
  }
  return out;
}

function syncReady() { return !!(SYNC_URL && SYNC_KEY); }

// Leer / guardar el estado en el servidor. Destino: { kind: 'google' } o { kind: 'link', code }
async function remoteGet(t) {
  if (t.kind === 'google') {
    const { data, error } = await sb.from('mi_energia_user_data').select('data').eq('user_id', session.user.id).maybeSingle();
    if (error) throw error;
    return data?.data ?? null;
  }
  return rpc('mi_energia_get', { p_key: t.code });
}
async function remotePut(t, payload) {
  if (t.kind === 'google') {
    const { error } = await sb.from('mi_energia_user_data')
      .upsert({ user_id: session.user.id, data: payload, updated_at: new Date().toISOString() });
    if (error) throw error;
    return;
  }
  await rpc('mi_energia_put', { p_key: t.code, p_data: payload });
}
async function rpc(fn, body) {
  const res = await fetch(`${SYNC_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SYNC_KEY, Authorization: `Bearer ${SYNC_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

function setSyncStatus(s) {
  syncStatus = s;
  const el = document.getElementById('sync-status');
  if (el) el.textContent = s;
}

let syncing = null, syncAgain = false;
async function syncNow() {
  if (switching || !syncMode() || !syncReady()) return;
  if (syncing) { syncAgain = true; return syncing; }
  syncing = (async () => {
    setSyncStatus('Sincronizando…');
    try {
      const strip = st => JSON.stringify({ ...st, ui: undefined });
      // Se combina con el estado actual (por si capturaste algo mientras llegaba la respuesta)
      let merged = { ...S };
      const pulled = [];
      const pull = async t => {
        const remote = await remoteGet(t);
        if (switching) throw new Error('cambio de cuenta');
        pulled.push({ t, remote });
        if (remote) merged = mergeState(merged, remote);
      };
      await pull(session ? { kind: 'google' } : { kind: 'link', code: sync.code });
      // El código del asistente viaja dentro de tus datos; se lee después de combinar con tu cuenta
      // para respetar si otro dispositivo ya lo revocó
      const assist = session && merged.settings?.assistCode;
      if (assist) await pull({ kind: 'link', code: assist });
      // Un asistente pudo guardar días incompletos: se completan antes de usarlos y se suben ya corregidos
      normalizeDays(merged);
      merged.ui = S.ui;
      const localChanged = strip(merged) !== strip(S);
      S = merged;
      try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* sin espacio */ }
      takeSnap();
      const { ui, ...payload } = merged;
      for (const { t, remote } of pulled) {
        if (switching) return;
        if (!remote || strip(remote) !== strip(payload)) await remotePut(t, payload);
      }
      sync.last = Date.now(); saveSync();
      setSyncStatus(`Sincronizado ${new Date(sync.last).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}`);
      // No redibuja si estás escribiendo, para no perder lo que llevas
      if (localChanged && !document.activeElement?.matches('input, textarea, select')) render();
    } catch (e) {
      setSyncStatus(navigator.onLine === false ? 'Sin conexión: se sincroniza al volver el internet' : 'No se pudo sincronizar; se reintenta en un momento');
    } finally {
      syncing = null;
      if (syncAgain) { syncAgain = false; syncNow(); }
    }
  })();
  return syncing;
}

// Cada cuenta tiene sus propios datos en el dispositivo. sync.owner es la cuenta dueña de lo que está
// en STORE; si entra otra, lo anterior se aparta (energia.v1@cuenta) y nunca se combina.
const stashKey = id => `${STORE}@${id || 'sin-cuenta'}`;
function switchAccount(uid) {
  switching = true;
  clearTimeout(syncTimer);
  try {
    localStorage.setItem(stashKey(sync.owner), JSON.stringify(S));
    const mine = localStorage.getItem(stashKey(uid));
    if (mine) localStorage.setItem(STORE, mine); else localStorage.removeItem(STORE);
    localStorage.removeItem(stashKey(uid));
    localStorage.setItem(SYNC_STORE, JSON.stringify({ owner: uid }));
  } catch (e) {
    // Sin espacio para apartar los datos: mejor no entrar que mezclarlos o perderlos
    switching = false;
    session = null;
    sb.auth.signOut({ scope: 'local' });
    alert('No hay espacio en este dispositivo para cambiar de cuenta. Tus datos no se modificaron.');
    return;
  }
  location.replace(location.origin + location.pathname);
}
// Devuelve true si hay que esperar porque se está cambiando de cuenta
function claimDevice(uid) {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(SYNC_STORE)) || {}; } catch (e) { /* se usa lo que hay en memoria */ }
  // Otra pestaña ya cambió de cuenta: solo hay que volver a cargar
  if (stored.owner === uid && sync.owner && sync.owner !== uid) { switching = true; location.reload(); return true; }
  if (sync.owner === uid) return false;
  const foreign = sync.owner || (fromGoogle && Object.values(S.days).some(hasData)
    && !confirm('Este dispositivo ya tiene registros guardados.\n\n¿Son tuyos?\n\nAceptar: se agregan a tu cuenta.\nCancelar: empiezas con tus propios datos, sin mezclarlos.'));
  if (foreign) { switchAccount(uid); return true; }
  sync.owner = uid; saveSync();
  return false;
}

let syncTimer = null;
function scheduleSync() {
  if (!syncMode()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, 2500);
}

function newSyncCode() {
  const b = crypto.getRandomValues(new Uint8Array(18));
  return [...b].map(x => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join('');
}
function syncLink() { return `${location.origin}${location.pathname}#sync=${sync.code}`; }

// Enlace para que un asistente (por ejemplo, una IA) lea y modifique tus datos
function assistSection() {
  const code = S.settings.assistCode;
  if (!code) {
    return `
    <h3>🤖 Acceso para un asistente</h3>
    <p class="muted" style="margin-top:0">Crea un enlace privado para que un asistente (por ejemplo, una IA) pueda leer y modificar tus datos. Sus cambios llegan a tu laptop y a tu teléfono.</p>
    <button data-act="sync-assist-on">Crear enlace para asistente</button>`;
  }
  return `
    <h3>🤖 Acceso para un asistente<span class="tag" style="margin-left:6px">activo</span></h3>
    <label class="f">Código<input readonly value="${esc(code)}" onclick="this.select()"></label>
    <div class="row mt">
      <button data-act="sync-assist-copy">📋 Copiar instrucciones para el asistente</button>
      <button class="link danger" data-act="sync-assist-off">Revocar acceso</button>
    </div>
    <p class="muted">⚠️ Quien tenga este código puede ver y cambiar todos tus datos, incluidos los de salud. Dáselo solo a tu asistente y revócalo cuando ya no lo necesites.</p>`;
}
function assistInstructions(code) {
  return `Acceso a mis datos de la app "Mi Energía" (registro diario de energía, sueño, comida, cafeína, suplementos y ejercicio).

Código de acceso: ${code}

Instrucciones técnicas (API, formato de datos y reglas para modificar): ${location.origin}${location.pathname}ASSISTANT.md

Resumen:
- Leer: POST ${SYNC_URL}/rest/v1/rpc/mi_energia_get con encabezados apikey: ${SYNC_KEY} y Content-Type: application/json, cuerpo {"p_key":"${code}"}
- Guardar: POST ${SYNC_URL}/rest/v1/rpc/mi_energia_put con cuerpo {"p_key":"${code}","p_data":<estado completo>}
- Si guardas el código en un almacenamiento seguro que lo manda como encabezado: usa X-Mi-Energia-Key con mi_energia_assist_get (cuerpo {}) y mi_energia_assist_put (cuerpo {"p_data":<estado completo>}).
- Antes de guardar, vuelve a leer, cambia solo lo necesario y pon la hora actual (milisegundos) en _u de cada día o sección que modifiques; si no, tu cambio se pierde al sincronizar.
- Haz cambios solo cuando yo te lo pida.`;
}

function syncStatusText() {
  return syncStatus || (sync.last ? `Última sincronización: ${new Date(sync.last).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Pendiente');
}

function syncCard() {
  if (!syncReady()) return '';
  if (session) {
    return `
  <section class="card" id="sync-card">
    <h2>☁️ Sincronizar dispositivos<span class="sub">activa</span></h2>
    <p style="margin-top:0">Conectado con Google como <b>${esc(session.user.email || '')}</b></p>
    <p class="muted" id="sync-status">${esc(syncStatusText())}</p>
    <p class="muted">En tu otro dispositivo abre la app y entra con la misma cuenta de Google. Solo tú puedes ver tus datos. Si otra persona usa la app, entra con su propia cuenta y sus datos quedan aparte.</p>
    <div class="row">
      <button data-act="sync-now">🔄 Sincronizar ahora</button>
      <button class="link danger" data-act="sync-logout">Cerrar sesión</button>
    </div>
    ${assistSection()}
  </section>`;
  }
  const google = sb ? `
    <button class="primary google" data-act="sync-google"><span class="g">G</span> Entrar con Google</button>
    <p class="muted">Entra con la misma cuenta en el teléfono y en la computadora y tus datos se combinan solos. Lo que ya tienes en este dispositivo se conserva.</p>`
    : '<p class="muted">Necesitas internet para entrar con Google. Abre la app con conexión.</p>';
  if (!sync.code) {
    return `
  <section class="card" id="sync-card">
    <h2>☁️ Sincronizar dispositivos</h2>
    ${google}
    <details class="mt"><summary class="muted">Otra opción: enlace privado sin cuenta</summary>
      <p class="muted">Activa la sincronización en un dispositivo y abre en el otro el enlace privado que te da.</p>
      <button data-act="sync-on">Activar con enlace</button>
      <h3>¿Ya la activaste en otro dispositivo?</h3>
      <div class="row"><input class="grow" id="sync-input" placeholder="Pega aquí el enlace o el código"><button data-act="sync-link">Vincular</button></div>
    </details>
  </section>`;
  }
  return `
  <section class="card" id="sync-card">
    <h2>☁️ Sincronizar dispositivos<span class="sub">con enlace</span></h2>
    <p class="muted" style="margin-top:0" id="sync-status">${esc(syncStatusText())}</p>
    <h3>Enlace para tu otro dispositivo</h3>
    <input readonly value="${esc(syncLink())}" onclick="this.select()" aria-label="Enlace de sincronización">
    <div class="row mt">
      <button data-act="sync-share">📤 Compartir enlace</button>
      <button data-act="sync-now">🔄 Sincronizar ahora</button>
    </div>
    <p class="muted">⚠️ Este enlace es la llave de tus datos: quien lo tenga puede verlos. Mándatelo solo a ti.</p>
    <button class="link danger" style="padding-left:0" data-act="sync-off">Desvincular este dispositivo</button>
    ${sb ? `<h3>Mejor con tu cuenta</h3>
    <button class="google" data-act="sync-google"><span class="g">G</span> Cambiar a entrar con Google</button>
    <p class="muted">Tus datos del enlace se pasan a tu cuenta. Después entra con Google en tus otros dispositivos.</p>` : ''}
  </section>`;
}

// Vincula este dispositivo con un código existente
function linkSync(code) {
  code = String(code).trim().replace(/^.*#sync=/, '');
  if (!/^[a-z0-9]{16,}$/.test(code)) return toast('Ese enlace o código no es válido');
  sync = { code, owner: sync.owner }; saveSync();
  toast('Dispositivo vinculado ✓ Combinando tus datos…');
  syncNow().then(() => render());
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act^="sync-"]');
  if (!el) return;
  switch (el.dataset.act) {
    case 'sync-on':
      sync = { code: newSyncCode(), owner: sync.owner }; saveSync();
      syncNow().then(() => render());
      render(); toast('Sincronización activada ✓');
      return;
    case 'sync-link': return linkSync(document.getElementById('sync-input').value);
    case 'sync-now': syncNow(); return;
    case 'sync-google':
      if (!sb) return toast('Necesitas internet para entrar con Google');
      sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } } })
        .then(({ error }) => { if (error) toast('No se pudo abrir Google: ' + error.message); });
      return;
    case 'sync-logout':
      if (confirm('¿Cerrar sesión? Tus datos se quedan en este dispositivo, pero dejarán de sincronizarse.')) {
        sb.auth.signOut().finally(() => { session = null; syncStatus = ''; render(); });
      }
      return;
    case 'sync-assist-on':
      if (!confirm('El asistente podrá ver y modificar todos tus datos. ¿Crear el enlace?')) return;
      S.settings.assistCode = newSyncCode();
      save(); syncNow().then(() => render()); render();
      toast('Enlace para asistente creado ✓');
      return;
    case 'sync-assist-copy': {
      const text = assistInstructions(S.settings.assistCode);
      navigator.clipboard.writeText(text).then(() => toast('Instrucciones copiadas ✓ Pégalas en tu asistente'),
        () => { prompt('Copia estas instrucciones:', text); });
      return;
    }
    case 'sync-assist-off': {
      if (!confirm('¿Revocar el acceso del asistente? Su código dejará de funcionar y se borra su copia en el servidor.')) return;
      const code = S.settings.assistCode;
      delete S.settings.assistCode;
      save();
      rpc('mi_energia_delete', { p_key: code }).catch(() => {}).finally(() => { syncNow(); render(); });
      toast('Acceso revocado ✓');
      return;
    }
    case 'sync-share':
      if (navigator.share) navigator.share({ title: 'Mi Energía: vincular dispositivo', url: syncLink() }).catch(() => {});
      else navigator.clipboard.writeText(syncLink()).then(() => toast('Enlace copiado ✓'), () => toast('Selecciona y copia el enlace'));
      return;
    case 'sync-off':
      if (confirm('¿Desvincular este dispositivo? Tus datos se quedan aquí, pero dejarán de sincronizarse.')) { sync = { owner: sync.owner }; saveSync(); syncStatus = ''; render(); }
      return;
  }
});

// Al abrir el enlace #sync=… en otro dispositivo
function checkSyncHash() {
  const m = location.hash.match(/^#sync=([a-z0-9]+)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!syncReady() || sync.code === m[1]) return;
  if (confirm('¿Vincular este dispositivo? Tus datos de aquí se combinarán con los del otro dispositivo.')) linkSync(m[1]);
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
window.addEventListener('online', () => syncNow());
takeSnap();
checkSyncHash();
if (sb) {
  sb.auth.onAuthStateChange((event, s) => {
    const was = session?.user?.id;
    if (switching || (s && s.user.id !== was && claimDevice(s.user.id))) return;
    session = s;
    if (s && s.user.id !== was) {
      // Al entrar con Google: lo del enlace (si había) ya está en este dispositivo y se sube a tu cuenta
      if (sync.code) { sync = { last: sync.last, owner: sync.owner }; saveSync(); }
      if (event === 'SIGNED_IN') toast('Conectado con Google ✓ Combinando tus datos…');
      syncNow().then(() => render());
    } else if (!s && was) render();
  });
} else syncNow();
