/* ════════════════════════════════════════════════════
   RESEÑAS — listado público (solo aprobadas) y envío con prueba.
   El navegador NO escribe en Firestore: sube la imagen a su carpeta de
   Storage y llama a la Cloud Function submitReview, que valida todo y
   crea la reseña en estado "pendiente".
════════════════════════════════════════════════════ */
import { db, storage, callFn, fnErrorMessage } from './firebase.js';
import { collection, query, orderBy, limit, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ref, uploadBytesResumable, getDownloadURL } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { escapeHtml, fmtDate, initials, observeReveals, toast } from './ui.js';
import { session, displayNameOf } from './session.js';
import { serviceName } from './services.js';

const MAX_BYTES = 5 * 1024 * 1024;
const MIN_BYTES = 1024;
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const urlCache = new Map();

/** Resuelve la URL de descarga de una ruta de Storage (con caché). */
export async function storageUrl(path) {
  if (!path) return '';
  if (!urlCache.has(path)) urlCache.set(path, getDownloadURL(ref(storage, path)).catch(() => ''));
  return urlCache.get(path);
}
export function hydrateImages(root) {
  root.querySelectorAll('img[data-path]').forEach(async img => {
    const url = await storageUrl(img.dataset.path);
    if (url) img.src = url; else img.remove();
  });
}

/* ── Tarjeta pública ── */
export function reviewCard(r) {
  const img = r.imagePath
    ? `<img class="rv-img" data-path="${escapeHtml(r.imagePath)}" alt="Prueba del servicio de ${escapeHtml(r.authorName)}" loading="lazy" data-zoom>`
    : (r.imageUrl ? `<img class="rv-img" src="${escapeHtml(r.imageUrl)}" alt="Prueba del servicio de ${escapeHtml(r.authorName)}" loading="lazy" data-zoom>` : '');
  const avatar = r.avatarUrl ? `<img src="${escapeHtml(r.avatarUrl)}" alt="">` : escapeHtml(initials(r.authorName));
  return `
    <article class="rv-card reveal">
      <div class="rv-head">
        <div class="rv-avatar">${avatar}</div>
        <div>
          <div class="rv-name">${escapeHtml(r.authorName)}</div>
          <div class="rv-verified">${r.legacy ? '⭐ Reseña' : '✅ Reseña verificada por el equipo'}</div>
        </div>
      </div>
      <span class="rv-service">${escapeHtml(r.serviceName || serviceName(r.serviceId) || 'Servicio')}</span>
      <div class="rv-stars" aria-hidden="true">★★★★★</div>
      <p class="rv-opinion">${escapeHtml(r.opinion)}</p>
      ${r.serviceDescription ? `<p class="rv-desc">${escapeHtml(r.serviceDescription)}</p>` : ''}
      ${img}
      <div class="rv-date">${r.approvedAt ? 'Publicada el ' + fmtDate(r.approvedAt) : ''}</div>
    </article>`;
}

/* ── Suscripción en tiempo real a las reseñas aprobadas ── */
let unsubPublic = null;
export function startPublicReviews() {
  if (unsubPublic) return;
  const q = query(collection(db, 'publicReviews'), orderBy('approvedAt', 'desc'), limit(60));
  unsubPublic = onSnapshot(q, snap => {
    const list = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const full = document.getElementById('reviews-list');
    const home = document.getElementById('home-reviews');
    const empty = '<p class="rv-empty">Aún no hay reseñas publicadas. ¡Sé el primero en compartir tu experiencia!</p>';
    if (full) { full.innerHTML = list.length ? list.map(reviewCard).join('') : empty; hydrateImages(full); observeReveals(full); }
    if (home) { home.innerHTML = list.length ? list.slice(0, 6).map(reviewCard).join('') : empty; hydrateImages(home); observeReveals(home); }
    const services = new Set(list.map(r => r.serviceId || r.serviceName)).size;
    document.querySelectorAll('[data-stat="reviews"]').forEach(el => el.textContent = list.length >= 60 ? '60+' : String(list.length));
    document.querySelectorAll('[data-stat="services"]').forEach(el => el.textContent = String(services));
  }, err => {
    console.error(err);
    const full = document.getElementById('reviews-list');
    if (full) full.innerHTML = '<p class="rv-empty" style="color:var(--fire)">No se pudieron cargar las reseñas.</p>';
  });
}

/* ── Formulario ── */
let pendingFile = null;

function setFile(file) {
  const zone = document.getElementById('ref-drop');
  const err = document.getElementById('ref-error');
  err.textContent = '';
  if (!file) return;
  if (!TYPES[file.type]) { err.textContent = 'Formato no válido. Usa JPG, PNG, WEBP o GIF.'; return; }
  if (file.size > MAX_BYTES) { err.textContent = 'La imagen supera 5 MB.'; return; }
  if (file.size < MIN_BYTES) { err.textContent = 'La imagen es demasiado pequeña.'; return; }
  pendingFile = file;
  const url = URL.createObjectURL(file);
  zone.classList.add('has-file');
  zone.innerHTML = `✅ ${escapeHtml(file.name)} <small>(${(file.size / 1024).toFixed(0)} KB)</small><img src="${url}" alt="Vista previa">`;
}

function resetForm() {
  ['ref-desc', 'ref-comment'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('ref-service').value = '';
  pendingFile = null;
  const zone = document.getElementById('ref-drop');
  zone.classList.remove('has-file');
  zone.innerHTML = '📷 <b>Imagen de prueba (obligatoria)</b><br>Toca o arrastra aquí una captura que demuestre que recibiste el servicio';
  document.getElementById('ref-img-input').value = '';
}

export function prefillReviewName() {
  const n = document.getElementById('ref-name');
  if (n && !n.value) n.value = displayNameOf().slice(0, 40);
}

function randomId() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}

async function submit() {
  const err = document.getElementById('ref-error');
  const btn = document.getElementById('ref-submit-btn');
  const bar = document.getElementById('ref-progress');
  err.textContent = '';
  if (!session.user) { err.textContent = 'Debes iniciar sesión.'; return; }

  const data = {
    authorName: document.getElementById('ref-name').value.trim(),
    serviceId: document.getElementById('ref-service').value,
    serviceDescription: document.getElementById('ref-desc').value.trim(),
    opinion: document.getElementById('ref-comment').value.trim()
  };
  const missing = [];
  if (data.authorName.length < 2) missing.push('tu nombre');
  if (!data.serviceId) missing.push('el servicio contratado');
  if (data.serviceDescription.length < 10) missing.push('la descripción del servicio (mín. 10 caracteres)');
  if (data.opinion.length < 10) missing.push('tu opinión (mín. 10 caracteres)');
  if (!pendingFile) missing.push('la imagen de prueba');
  if (missing.length) { err.textContent = 'Falta: ' + missing.join(', ') + '.'; return; }

  btn.disabled = true;
  bar.classList.add('show');
  const fill = bar.querySelector('i');
  try {
    const path = `reviewUploads/${session.user.uid}/${randomId()}.${TYPES[pendingFile.type]}`;
    const task = uploadBytesResumable(ref(storage, path), pendingFile, { contentType: pendingFile.type });
    await new Promise((resolve, reject) => {
      task.on('state_changed', s => { fill.style.width = `${Math.round(s.bytesTransferred / s.totalBytes * 85)}%`; }, reject, resolve);
    });
    btn.textContent = '⏳ Verificando…';
    const res = await callFn('submitReview', { ...data, uploadPath: path });
    fill.style.width = '100%';
    resetForm();
    toast(res.flagged
      ? '📨 Reseña enviada. El equipo la revisará con especial atención antes de publicarla.'
      : '📨 ¡Reseña enviada! Quedó pendiente de revisión. Puedes ver su estado en tu perfil.', 'ok', 6500);
  } catch (e) {
    console.error(e);
    err.textContent = e.code === 'storage/unauthorized'
      ? 'No se pudo subir la imagen (formato o tamaño no permitido).'
      : fnErrorMessage(e);
  } finally {
    btn.disabled = false;
    btn.textContent = '⭐ Enviar reseña';
    setTimeout(() => { bar.classList.remove('show'); fill.style.width = '0'; }, 800);
  }
}

export function initReviewForm() {
  const zone = document.getElementById('ref-drop');
  const input = document.getElementById('ref-img-input');
  if (!zone) return;
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => setFile(input.files[0]));
  ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); zone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', e => setFile(e.dataTransfer.files[0]));
  document.getElementById('ref-submit-btn').addEventListener('click', submit);
}

export function setReviewFormAccess(isLoggedIn) {
  const form = document.getElementById('ref-form');
  const locked = document.getElementById('ref-form-locked');
  if (!form || !locked) return;
  form.style.display = isLoggedIn ? '' : 'none';
  locked.style.display = isLoggedIn ? 'none' : '';
  if (isLoggedIn) prefillReviewName();
}
