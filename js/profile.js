/* ════════════════════════════════════════════════════
   PERFIL DE USUARIO — datos de la cuenta, foto, reseñas enviadas,
   progreso de recompensa, «Cupones disponibles» e historial.
   Solo se leen los documentos propios (lo garantizan las reglas).
════════════════════════════════════════════════════ */
import { db, storage } from './firebase.js?v=4fcb3f88a4';
import {
  collection, query, where, orderBy, onSnapshot, doc, getDoc, updateDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { updateProfile } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { escapeHtml, fmtDate, toMillis, initials, toast, copyText, waLink, WA_ICON, navigate } from './ui.js?v=4fcb3f88a4';
import { session, onSessionChange, displayNameOf } from './session.js?v=4fcb3f88a4';
import { serviceName } from './services.js?v=4fcb3f88a4';
import { hydrateImages } from './reviews.js?v=4fcb3f88a4';
import { CATALOG, KINDS, DEFAULT_APPEARANCE, FREE_IDS, findOption, isAvailable, normalizeAppearance, sameAppearance } from './appearance.js?v=4fcb3f88a4';

let unsubs = [];
let myReviews = [];
let myCoupons = [];
let boundUid = null;
let couponsLoaded = false; // la primera lectura carga los existentes; los que lleguen después son nuevos
let draft = { ...DEFAULT_APPEARANCE };   // apariencia en vista previa (aún sin guardar)
let wsKind = 'theme';
let unlocked = new Set();                // "tipo:id" desbloqueados (userUnlocks/{uid}); hoy todo es gratuito
let savingAppearance = false;

const REVIEW_STATUS = {
  pending:  ['st-pending', '⏳ Pendiente'],
  approved: ['st-ok', '✅ Aprobada'],
  rejected: ['st-bad', '✖ Rechazada']
};

export function couponState(c, now = Date.now()) {
  if (c.status === 'used') return 'used';
  if (c.status === 'invalidated') return 'invalidated';
  if (c.status === 'expired' || toMillis(c.expiresAt) <= now) return 'expired';
  return 'available';
}
const COUPON_BADGE = {
  available:   ['st-ok', 'Disponible'],
  used:        ['st-info', 'Utilizado'],
  expired:     ['st-off', 'Caducado'],
  invalidated: ['st-bad', 'Invalidado']
};

function stopSubs() { unsubs.forEach(u => u()); unsubs = []; boundUid = null; myReviews = []; myCoupons = []; couponsLoaded = false; }
onSessionChange(s => { if (!s.user || s.user.uid !== boundUid) stopSubs(); });

function subscribe() {
  const uid = session.user.uid;
  if (boundUid === uid) return;
  stopSubs();
  boundUid = uid;
  unsubs.push(onSnapshot(
    query(collection(db, 'reviews'), where('uid', '==', uid), orderBy('createdAt', 'desc')),
    snap => { myReviews = snap.docs.map(d => ({ id: d.id, ...d.data() })); renderDynamic(); },
    err => { console.error(err); renderError('reseñas'); }
  ));
  unsubs.push(onSnapshot(
    query(collection(db, 'coupons'), where('uid', '==', uid), orderBy('createdAt', 'desc')),
    snap => {
      const before = new Set(myCoupons.map(c => c.id));
      myCoupons = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      // Antes se exigía before.size > 0, así que el PRIMER cupón del usuario nunca mostraba el aviso.
      if (couponsLoaded && !snap.metadata.hasPendingWrites && myCoupons.some(c => !before.has(c.id))) toast('🎉 ¡Has conseguido un nuevo cupón del 10%!', 'ok', 8000);
      couponsLoaded = true;
      renderDynamic();
    },
    err => { console.error(err); renderError('cupones'); }
  ));
}

function renderError(what) {
  const el = document.getElementById('pf-errors');
  if (el) el.textContent = `No se pudieron cargar tus ${what}. Si el problema continúa, recarga la página.`;
}

export function showProfile() {
  const root = document.getElementById('profile-root');
  if (!root || !session.user) return;
  const u = session.user;
  const name = displayNameOf();
  const photo = session.profile && session.profile.photoURL;
  const saved = savedAppearance();
  draft = { ...saved };
  wsKind = 'theme';
  root.innerHTML = `
    <div class="profile-card player-card" id="pf-card">
      <div class="pc-banner" aria-hidden="true"></div>
      <div class="pc-body">
        <div class="pc-frame" title="Cambiar foto de perfil">
          <div class="profile-photo" id="pf-photo" role="button" tabindex="0" aria-label="Cambiar foto de perfil">
            ${photo ? `<img src="${escapeHtml(photo)}" alt="Foto de perfil">` : escapeHtml(initials(name))}
          </div>
        </div>
        <input type="file" id="pf-photo-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden>
        <div class="profile-info">
          <div class="profile-name-row">
            <input class="profile-name-input" id="pf-name" maxlength="30" value="${escapeHtml(name)}" aria-label="Nombre de usuario">
            <button class="cs-btn cs-btn-gold cs-btn-sm" id="pf-save">Guardar nombre</button>
          </div>
          <div class="pc-title-slot"></div>
          <div class="profile-meta">
            <span>📧 <b>${escapeHtml(u.email || '')}</b></span>
            <span>${u.emailVerified ? '✅ Correo verificado' : '✉️ Correo sin verificar'}</span>
            <span>📅 Miembro desde <b>${fmtDate(u.metadata.creationTime)}</b></span>
            <span>🕓 Último acceso <b>${fmtDate(u.metadata.lastSignInTime, true)}</b></span>
            ${session.isAdmin ? '<span class="st st-info">🛡️ Administrador</span>' : ''}
          </div>
        </div>
        <button class="cs-btn cs-btn-ghost cs-btn-sm pc-customize" id="pf-customize" type="button" aria-expanded="false" aria-controls="pf-workshop">🎨 Personalizar perfil</button>
      </div>
    </div>

    <section class="profile-section workshop" id="pf-workshop" hidden aria-labelledby="ws-heading">
      <h3 id="ws-heading">🎨 Taller de apariencia <span class="ws-state" id="ws-state"></span></h3>
      <p class="ws-intro">Elige tema, marco, banner y título: verás el resultado al momento, pero nada cambia hasta que pulses <b>Guardar apariencia</b>. Es solo decoración: no da ventajas, no cuesta nada y no afecta a cupones ni recompensas.</p>
      <div class="ws-layout">
        <div class="ws-preview" aria-label="Vista previa">
          <span class="ws-preview-tag">Vista previa</span>
          <div class="player-card pc-mini" id="ws-mini">
            <div class="pc-banner" aria-hidden="true"></div>
            <div class="pc-body">
              <div class="pc-frame"><div class="profile-photo">${photo ? `<img src="${escapeHtml(photo)}" alt="">` : escapeHtml(initials(name))}</div></div>
              <div class="profile-info">
                <div class="pc-mini-name">${escapeHtml(name)}</div>
                <div class="pc-title-slot"></div>
              </div>
            </div>
          </div>
        </div>
        <div class="ws-options">
          <div class="ws-tabs" role="tablist" aria-label="Qué quieres personalizar">
            ${WS_TABS.map(([k, label]) => `<button type="button" class="ws-tab" role="tab" data-ws-kind="${k}" aria-selected="false">${label}</button>`).join('')}
          </div>
          <div class="ws-grid" id="ws-grid" role="radiogroup"></div>
          <p class="ws-note" id="ws-note"></p>
        </div>
      </div>
      <div class="ws-actions">
        <button type="button" class="cs-btn cs-btn-ghost cs-btn-sm" id="ws-reset">↺ Restaurar predeterminada</button>
        <button type="button" class="cs-btn cs-btn-ghost cs-btn-sm" id="ws-discard">Descartar cambios</button>
        <button type="button" class="cs-btn cs-btn-gold" id="ws-save">💾 Guardar apariencia</button>
      </div>
    </section>
    <div class="form-error" id="pf-errors"></div>

    <div class="profile-section">
      <h3>🎯 Progreso hacia tu próximo cupón</h3>
      <div class="progress-reward" id="pf-progress"><div class="skeleton" style="min-height:60px"></div></div>
    </div>

    <div class="profile-section">
      <h3>🏆 Vitrina de logros</h3>
      <p class="trophy-intro">Estos sí son logros reales: se consiguen con tu actividad en Clash Services.</p>
      <div class="trophies" id="pf-trophies"></div>
    </div>

    <div class="profile-section">
      <h3>🎟️ Cupones disponibles <span class="count" id="pf-cnt-av">0</span></h3>
      <div class="coupons-grid" id="pf-coupons"><div class="skeleton"></div></div>
    </div>

    <div class="profile-section">
      <h3>📜 Historial de cupones <span class="count" id="pf-cnt-hist">0</span></h3>
      <div class="coupons-grid" id="pf-coupons-hist"></div>
    </div>

    <div class="profile-section">
      <h3>⭐ Mis reseñas <span class="count" id="pf-cnt-rev">0</span></h3>
      <div class="my-reviews" id="pf-reviews"><div class="skeleton" style="min-height:80px"></div></div>
    </div>`;

  document.getElementById('pf-save').onclick = saveName;
  const photoEl = document.getElementById('pf-photo');
  const photoInput = document.getElementById('pf-photo-input');
  photoEl.onclick = () => photoInput.click();
  photoEl.onkeydown = (e) => { if (e.key === 'Enter') photoInput.click(); };
  photoInput.onchange = () => uploadPhoto(photoInput.files[0]);
  wireWorkshop();
  applyAppearance(saved);

  subscribe();
  loadUnlocks();
  renderDynamic();
}

function renderDynamic() {
  if (!document.getElementById('pf-coupons')) return;
  const now = Date.now();
  const available = myCoupons.filter(c => couponState(c, now) === 'available');
  const history = myCoupons.filter(c => couponState(c, now) !== 'available');

  document.getElementById('pf-cnt-av').textContent = available.length;
  document.getElementById('pf-cnt-hist').textContent = history.length;
  document.getElementById('pf-cnt-rev').textContent = myReviews.length;

  document.getElementById('pf-coupons').innerHTML = available.length
    ? available.map(c => couponCard(c, now)).join('')
    : '<p class="rv-empty">No tienes cupones disponibles todavía. Consigue 3 reseñas aprobadas (pueden ser del mismo servicio) para obtener un 10% de descuento.</p>';
  document.getElementById('pf-coupons-hist').innerHTML = history.length
    ? history.map(c => couponCard(c, now)).join('')
    : '<p class="rv-empty">Aquí aparecerán tus cupones utilizados, caducados o invalidados.</p>';

  // Progreso (solo informativo: el servidor es quien decide): reseñas aprobadas, válidas y aún no usadas
  const saved = myReviews.filter(r => r.status === 'approved' && r.rewardEligible && !r.couponId).length;
  const n = Math.min(saved, 3);
  const pendingCount = myReviews.filter(r => r.status === 'pending').length;
  const hasActive = available.length > 0;
  document.getElementById('pf-progress').innerHTML = `
    <b style="color:var(--gold2)">${n} de 3 reseñas aprobadas</b>
    <div class="dots">${[0, 1, 2].map(i => `<span class="dot ${i < n ? 'on' : ''}"></span>`).join('')}</div>
    <p>Cada reseña aprobada suma un punto, sea del mismo servicio o de otro. Al completar 3 se genera automáticamente un cupón personal del <b>10%</b> para tu siguiente compra, válido 30 días.
    ${hasActive ? `<br>🎟️ Ya tienes un cupón activo: tus nuevas reseñas aprobadas se guardan para la siguiente recompensa, que se generará cuando lo uses o caduque${saved ? ` (${saved} guardada(s))` : ''}.` : ''}
    ${pendingCount ? `<br>⏳ Tienes ${pendingCount} reseña(s) en revisión; cuentan cuando se aprueban.` : ''}</p>
    <button class="cs-btn cs-btn-ghost cs-btn-sm" data-nav="referencias" style="margin-top:8px">⭐ Escribir una reseña</button>`;

  renderTrophies();

  const list = document.getElementById('pf-reviews');
  list.innerHTML = myReviews.length ? myReviews.map(r => {
    const [cls, label] = REVIEW_STATUS[r.status] || ['st-off', r.status];
    return `
      <div class="my-review">
        ${r.imagePath ? `<img data-path="${escapeHtml(r.imagePath)}" alt="Prueba" data-zoom>` : '<span></span>'}
        <div>
          <div class="t">${escapeHtml(r.serviceName || serviceName(r.serviceId))}</div>
          <div class="s">${escapeHtml(String(r.opinion || '').slice(0, 140))}${(r.opinion || '').length > 140 ? '…' : ''}</div>
          <div class="s">Enviada el ${fmtDate(r.createdAt)}
            ${r.status === 'rejected' && r.rejectionReason ? ` · Motivo: ${escapeHtml(r.rejectionReason)}` : ''}
            ${r.couponId ? ' · 🎟️ Ya usada para un cupón' : ''}
            ${r.status === 'approved' && !r.rewardEligible ? ' · No cuenta para recompensas' : ''}</div>
        </div>
        <span class="st ${cls}">${label}</span>
      </div>`;
  }).join('') : '<p class="rv-empty">Aún no has enviado reseñas.</p>';
  hydrateImages(list);
}

function couponCard(c, now) {
  const state = couponState(c, now);
  const [cls, label] = COUPON_BADGE[state];
  const name = displayNameOf();
  const msg = `Hola, soy ${name}. Quiero utilizar mi cupón de descuento del 10% en mi próxima compra.\nCódigo del cupón: ${c.code}`;
  return `
    <div class="coupon ${state === 'available' ? '' : 'off'}">
      <div class="coupon-top">
        <div class="coupon-pct">10%<small>DTO.</small></div>
        <span class="st ${cls}">${label}</span>
      </div>
      <div class="coupon-code">${escapeHtml(c.code)}</div>
      <div class="coupon-dates">
        <span>Generado: <b>${fmtDate(c.createdAt, true)}</b></span>
        <span>Caduca: <b>${fmtDate(c.expiresAt, true)}</b></span>
        ${state === 'used' ? `<span>Utilizado: <b>${fmtDate(c.usedAt, true)}</b></span>` : ''}
        <span>Válido solo para tu siguiente compra · uso único</span>
      </div>
      ${state === 'available' ? `
      <div class="coupon-actions">
        <button class="cs-btn cs-btn-gold cs-btn-sm copy-btn" data-copy="${escapeHtml(c.code)}">📋 Copiar código</button>
        <a class="cs-btn cs-btn-wa cs-btn-sm" target="_blank" rel="noopener" href="${waLink(msg)}">${WA_ICON} Reclamar cupón por WhatsApp</a>
      </div>` : ''}
    </div>`;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy]');
  if (b && b.closest('#profile-root')) {
    copyText(b.dataset.copy, b).then(ok => ok && toast('Código copiado. ¡Envíalo por WhatsApp para usar tu descuento!', 'ok'));
  }
});

async function saveName() {
  const input = document.getElementById('pf-name');
  const name = input.value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 30) { toast('El nombre debe tener entre 2 y 30 caracteres.', 'err'); return; }
  try {
    await updateDoc(doc(db, 'users', session.user.uid), { displayName: name, updatedAt: serverTimestamp() });
    await updateProfile(session.user, { displayName: name }).catch(() => {});
    session.profile = { ...(session.profile || {}), displayName: name };
    window.dispatchEvent(new Event('cs:profile-updated'));
    const miniName = document.querySelector('#ws-mini .pc-mini-name');
    if (miniName) miniName.textContent = name;
    toast('✅ Nombre actualizado.', 'ok');
  } catch (e) {
    console.error(e);
    toast('No se pudo guardar el nombre.', 'err');
  }
}

async function uploadPhoto(file) {
  if (!file) return;
  if (!/^image\/(jpeg|png|webp|gif)$/.test(file.type)) { toast('Usa una imagen JPG, PNG, WEBP o GIF.', 'err'); return; }
  // Mismos límites que storage.rules (1 KB < tamaño < 2 MB)
  if (file.size >= 2 * 1024 * 1024) { toast('La foto debe pesar menos de 2 MB.', 'err'); return; }
  if (file.size <= 1024) { toast('La foto es demasiado pequeña (mínimo 1 KB).', 'err'); return; }
  const photoEl = document.getElementById('pf-photo');
  photoEl.style.opacity = '.5';
  try {
    const r = ref(storage, `profilePhotos/${session.user.uid}/avatar`);
    await uploadBytes(r, file, { contentType: file.type });
    const url = await getDownloadURL(r);
    await updateDoc(doc(db, 'users', session.user.uid), { photoURL: url, updatedAt: serverTimestamp() });
    await updateProfile(session.user, { photoURL: url }).catch(() => {});
    session.profile = { ...(session.profile || {}), photoURL: url };
    photoEl.innerHTML = `<img src="${escapeHtml(url)}" alt="Foto de perfil">`;
    const mini = document.querySelector('#ws-mini .profile-photo');
    if (mini) mini.innerHTML = `<img src="${escapeHtml(url)}" alt="">`;
    window.dispatchEvent(new Event('cs:profile-updated'));
    toast('✅ Foto de perfil actualizada.', 'ok');
  } catch (e) {
    console.error(e);
    toast('No se pudo subir la foto.', 'err');
  } finally {
    photoEl.style.opacity = '';
  }
}

/* ══════════════ APARIENCIA: ficha de jugador, taller y vista previa ══════════════ */
const WS_TABS = [['theme', '🏰 Temas'], ['frame', '🖼️ Marcos'], ['banner', '🏞️ Banners'], ['title', '🎖️ Títulos']];
const WS_NOTES = {
  theme: 'El tema cambia los colores, bordes, fondos y detalles de todo tu perfil.',
  frame: 'El marco rodea tu foto sin recortarla ni deformarla.',
  banner: 'El banner es el fondo de la cabecera de tu ficha.',
  title: 'Los títulos son decorativos: los eliges tú y no representan logros conseguidos. Tus logros reales están en la «Vitrina de logros».'
};

function savedAppearance() {
  return normalizeAppearance(session.profile && session.profile.appearance, unlocked);
}

function titleHtml(id) {
  const o = findOption('title', id);
  if (!o || id === 'ninguno') return '';
  return `<span class="pc-title" title="Título decorativo elegido por el jugador (no es un logro)" aria-label="Título decorativo: ${escapeHtml(o.name)}"><i aria-hidden="true">${o.icon}</i>${escapeHtml(o.name)}</span>`;
}

/** Aplica una apariencia a la ficha principal, a la vista previa y a los acentos del perfil. */
function applyAppearance(a) {
  const root = document.getElementById('profile-root');
  if (!root) return;
  root.dataset.pfTheme = a.theme;
  root.querySelectorAll('.player-card').forEach(card => {
    card.dataset.pfTheme = a.theme;
    card.querySelector('.pc-banner').dataset.banner = a.banner;
    card.querySelector('.pc-frame').dataset.frame = a.frame;
    card.querySelector('.pc-title-slot').innerHTML = titleHtml(a.title);
  });
}

function wireWorkshop() {
  const ws = document.getElementById('pf-workshop');
  const toggle = document.getElementById('pf-customize');
  toggle.onclick = () => {
    const open = ws.hidden;
    ws.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? '✖ Cerrar taller' : '🎨 Personalizar perfil';
    if (open) { renderWorkshop(); ws.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  };
  ws.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-ws-kind]');
    if (tab) { wsKind = tab.dataset.wsKind; renderWorkshop(); return; }
    const opt = e.target.closest('[data-ws-opt]');
    if (opt && !opt.disabled) {
      draft = { ...draft, [wsKind]: opt.dataset.wsOpt };
      applyAppearance(draft);
      renderWorkshop();
    }
  });
  document.getElementById('ws-reset').onclick = () => { draft = { ...DEFAULT_APPEARANCE }; applyAppearance(draft); renderWorkshop(); };
  document.getElementById('ws-discard').onclick = () => { draft = savedAppearance(); applyAppearance(draft); renderWorkshop(); };
  document.getElementById('ws-save').onclick = saveAppearance;
}

function optionPreview(kind, o) {
  if (kind === 'theme') return `<span class="sw-theme" data-pf-theme="${o.id}"><i></i><i></i><i></i></span>`;
  if (kind === 'frame') return `<span class="pc-frame sw-frame" data-frame="${o.id}"><span class="profile-photo">${escapeHtml(initials(displayNameOf()))}</span></span>`;
  if (kind === 'banner') return `<span class="pc-banner sw-banner" data-banner="${o.id}"></span>`;
  return `<span class="sw-title">${o.id === 'ninguno' ? '<em>Sin título</em>' : `<span class="pc-title"><i aria-hidden="true">${o.icon}</i>${escapeHtml(o.name)}</span>`}</span>`;
}

function renderWorkshop() {
  const grid = document.getElementById('ws-grid');
  if (!grid) return;
  document.querySelectorAll('#pf-workshop [data-ws-kind]').forEach(t => {
    const on = t.dataset.wsKind === wsKind;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', String(on));
  });
  grid.dataset.kind = wsKind;
  grid.setAttribute('aria-label', WS_TABS.find(t => t[0] === wsKind)[1]);
  grid.innerHTML = CATALOG[wsKind].map(o => {
    const sel = draft[wsKind] === o.id;
    const ok = isAvailable(wsKind, o.id, unlocked);
    return `<button type="button" class="ws-opt ${sel ? 'on' : ''} ${ok ? '' : 'locked'}" role="radio" aria-checked="${sel}" data-ws-opt="${o.id}" ${ok ? '' : 'disabled'}>
        ${optionPreview(wsKind, o)}
        <b>${optionLabel(wsKind, o)}</b>
        ${o.desc ? `<small>${escapeHtml(o.desc)}</small>` : ''}
        ${ok ? '' : `<small class="ws-lock">🔒 ${escapeHtml(o.unlock.label || 'Se desbloquea en promociones o recompensas')}</small>`}
      </button>`;
  }).join('');
  document.getElementById('ws-note').textContent = WS_NOTES[wsKind];
  const saved = savedAppearance();
  const dirty = !sameAppearance(draft, saved);
  const isDefault = sameAppearance(draft, DEFAULT_APPEARANCE);
  const st = document.getElementById('ws-state');
  st.textContent = dirty ? '● Vista previa sin guardar' : '✔ Guardado';
  st.classList.toggle('dirty', dirty);
  document.getElementById('ws-save').disabled = !dirty || savingAppearance;
  document.getElementById('ws-discard').disabled = !dirty;
  document.getElementById('ws-reset').disabled = isDefault;
  document.getElementById('pf-workshop').classList.toggle('dirty', dirty);
}
function optionLabel(kind, o) { return `${kind === 'title' ? '' : o.icon + ' '}${escapeHtml(o.name)}`; }

async function saveAppearance() {
  if (savingAppearance || !session.user) return;
  const value = normalizeAppearance(draft, unlocked);
  savingAppearance = true;
  const btn = document.getElementById('ws-save');
  btn.disabled = true;
  try {
    await updateDoc(doc(db, 'users', session.user.uid), { appearance: value, updatedAt: serverTimestamp() });
    session.profile = { ...(session.profile || {}), appearance: value };
    window.dispatchEvent(new Event('cs:profile-updated'));
    toast('✅ Apariencia guardada. ¡Así verás tu perfil cada vez que entres!', 'ok');
  } catch (e) {
    console.error(e);
    toast('No se pudo guardar la apariencia. Inténtalo de nuevo.', 'err');
  } finally {
    savingAppearance = false;
    renderWorkshop();
  }
}

/** Desbloqueos futuros: solo se consultan si el catálogo tiene opciones bloqueables. */
async function loadUnlocks() {
  const hasLocked = KINDS.some(k => CATALOG[k].length !== FREE_IDS[k].length);
  if (!hasLocked || !session.user) return;
  try {
    const wasDirty = !sameAppearance(draft, savedAppearance());
    const snap = await getDoc(doc(db, 'userUnlocks', session.user.uid));
    unlocked = new Set(snap.exists() && Array.isArray(snap.data().items) ? snap.data().items : []);
    if (!wasDirty) { draft = savedAppearance(); applyAppearance(draft); }
    renderWorkshop();
  } catch (e) { console.warn('No se pudieron leer los desbloqueos', e.code || e); }
}

/* Logros reales (derivados de tus reseñas y cupones; nunca se eligen) */
function renderTrophies() {
  const el = document.getElementById('pf-trophies');
  if (!el) return;
  const approved = myReviews.filter(r => r.status === 'approved').length;
  const list = [
    ['🛡️', 'Aldeano registrado', 'Creaste tu cuenta en Clash Services.', true],
    ['✍️', 'Primera reseña', 'Envía tu primera reseña.', myReviews.length >= 1],
    ['⭐', 'Reseña aprobada', 'Consigue que aprueben una reseña.', approved >= 1],
    ['🏅', 'Tres aprobadas', 'Alcanza 3 reseñas aprobadas.', approved >= 3],
    ['🎟️', 'Primer cupón', 'Obtén tu primer cupón de recompensa.', myCoupons.length >= 1]
  ];
  el.innerHTML = list.map(([icon, name, how, got]) => `
    <div class="trophy ${got ? 'got' : ''}" title="${escapeHtml(how)}">
      <span class="trophy-ic" aria-hidden="true">${got ? icon : '🔒'}</span>
      <b>${escapeHtml(name)}</b>
      <small>${got ? 'Conseguido' : escapeHtml(how)}</small>
    </div>`).join('');
}

export { navigate };
