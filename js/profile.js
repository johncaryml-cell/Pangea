/* ════════════════════════════════════════════════════
   PERFIL DE USUARIO — datos de la cuenta, foto, reseñas enviadas,
   progreso de recompensa, «Cupones disponibles» e historial.
   Solo se leen los documentos propios (lo garantizan las reglas).
════════════════════════════════════════════════════ */
import { db, storage } from './firebase.js?v=acbb5c3c4f';
import {
  collection, query, where, orderBy, onSnapshot, doc, updateDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { updateProfile } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { escapeHtml, fmtDate, toMillis, initials, toast, copyText, waLink, WA_ICON, navigate } from './ui.js?v=acbb5c3c4f';
import { session, onSessionChange, displayNameOf } from './session.js?v=acbb5c3c4f';
import { serviceName } from './services.js?v=acbb5c3c4f';
import { hydrateImages } from './reviews.js?v=acbb5c3c4f';

let unsubs = [];
let myReviews = [];
let myCoupons = [];
let boundUid = null;
let couponsLoaded = false; // la primera lectura carga los existentes; los que lleguen después son nuevos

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
  root.innerHTML = `
    <div class="profile-card">
      <div class="profile-photo" id="pf-photo" title="Cambiar foto de perfil" role="button" tabindex="0">
        ${photo ? `<img src="${escapeHtml(photo)}" alt="Foto de perfil">` : escapeHtml(initials(name))}
      </div>
      <input type="file" id="pf-photo-input" accept="image/jpeg,image/png,image/webp,image/gif" hidden>
      <div class="profile-info">
        <div class="profile-name-row">
          <input class="profile-name-input" id="pf-name" maxlength="30" value="${escapeHtml(name)}" aria-label="Nombre de usuario">
          <button class="cs-btn cs-btn-gold cs-btn-sm" id="pf-save">Guardar nombre</button>
        </div>
        <div class="profile-meta">
          <span>📧 <b>${escapeHtml(u.email || '')}</b></span>
          <span>${u.emailVerified ? '✅ Correo verificado' : '✉️ Correo sin verificar'}</span>
          <span>📅 Miembro desde <b>${fmtDate(u.metadata.creationTime)}</b></span>
          <span>🕓 Último acceso <b>${fmtDate(u.metadata.lastSignInTime, true)}</b></span>
          ${session.isAdmin ? '<span class="st st-info">🛡️ Administrador</span>' : ''}
        </div>
      </div>
    </div>
    <div class="form-error" id="pf-errors"></div>

    <div class="profile-section">
      <h3>🎯 Progreso hacia tu próximo cupón</h3>
      <div class="progress-reward" id="pf-progress"><div class="skeleton" style="min-height:60px"></div></div>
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

  subscribe();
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
    photoEl.innerHTML = `<img src="${url}" alt="Foto de perfil">`;
    window.dispatchEvent(new Event('cs:profile-updated'));
    toast('✅ Foto de perfil actualizada.', 'ok');
  } catch (e) {
    console.error(e);
    toast('No se pudo subir la foto.', 'err');
  } finally {
    photoEl.style.opacity = '';
  }
}

export { navigate };
