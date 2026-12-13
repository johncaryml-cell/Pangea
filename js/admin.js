/* ════════════════════════════════════════════════════
   PANEL DE ADMINISTRACIÓN
   Ocultar este panel NO es la seguridad: cada lectura la autorizan las
   reglas de Firestore (claim admin) y cada cambio lo ejecuta una Cloud
   Function que vuelve a verificar el token y el claim en el servidor.
════════════════════════════════════════════════════ */
import { db, callFn, fnErrorMessage } from './firebase.js?v=ac1884ab67';
import {
  collection, query, where, orderBy, limit, onSnapshot, getDocs, getDoc, doc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { escapeHtml, fmtDate, toMillis, toast, openDialog, copyText } from './ui.js?v=ac1884ab67';
import { session } from './session.js?v=ac1884ab67';
import { hydrateImages } from './reviews.js?v=ac1884ab67';
import { couponState } from './profile.js?v=ac1884ab67';

let built = false;
let currentTab = 'reviews';
let reviewFilter = 'pending';
let unsubReviews = null;
let unsubPendingCount = null;
let couponsCache = [];
let couponFilter = 'all';
let logsKind = 'admin';
/** Versión de este archivo (el ?v= que pone tools/version-assets.mjs): permite comprobar que no se usa uno antiguo. */
const PANEL_VERSION = new URL(import.meta.url).searchParams.get('v') || 'sin versión';
/** Última versión mostrada de cada reseña: el servidor comprueba que no cambió antes de eliminarla. */
const shownReviews = new Map();
const deletingReviews = new Set();

const TABS = [
  ['reviews', '📝 Reseñas'],
  ['coupons', '🎟️ Gestión de cupones'],
  ['verify', '🔍 Verificar cupón'],
  ['users', '👥 Usuarios'],
  ['logs', '🛡️ Registros']
];

export function showAdmin() {
  const root = document.getElementById('admin-root');
  if (!root || !session.isAdmin) return;
  if (!built) {
    root.innerHTML = `
      <div class="admin-tabs" role="tablist">
        ${TABS.map(([id, label]) => `<button class="admin-tab" role="tab" data-tab="${id}">${label}${id === 'reviews' ? '<span class="badge-n" id="adm-pending-n" hidden>0</span>' : ''}</button>`).join('')}
      </div>
      ${TABS.map(([id]) => `<section class="admin-panel" id="adm-${id}"></section>`).join('')}
      <p class="adm-kv" id="adm-version" style="text-align:right;opacity:.55;margin-top:14px">Versión del panel: <span class="mono">${escapeHtml(PANEL_VERSION)}</span></p>`;
    root.addEventListener('click', onClick);
    built = true;
    unsubPendingCount = onSnapshot(
      query(collection(db, 'reviews'), where('status', '==', 'pending'), orderBy('createdAt', 'desc'), limit(99)),
      snap => {
        const n = document.getElementById('adm-pending-n');
        if (n) { n.hidden = snap.size === 0; n.textContent = snap.size; }
      }, err => console.warn(err));
  }
  setTab(currentTab);
}

function setTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.admin-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.admin-panel').forEach(p => p.classList.toggle('active', p.id === 'adm-' + tab));
  if (tab !== 'reviews' && unsubReviews) { unsubReviews(); unsubReviews = null; }
  ({ reviews: renderReviewsPanel, coupons: renderCouponsPanel, verify: renderVerifyPanel, users: renderUsersPanel, logs: renderLogsPanel })[tab]();
}

async function onClick(e) {
  const t = e.target.closest('[data-tab]'); if (t) { setTab(t.dataset.tab); return; }
  const a = e.target.closest('[data-act]'); if (!a) return;
  const id = a.dataset.id;
  switch (a.dataset.act) {
    case 'rf': reviewFilter = a.dataset.v; renderReviewsPanel(); break;
    case 'approve': approve(id, a); break;
    case 'reject': reject(id, a, false); break;
    case 'unpublish': reject(id, a, true); break;
    case 'delete-review': deleteReview(id, a); break;
    case 'cf': couponFilter = a.dataset.v; drawCouponTable(); break;
    case 'coupon-open': openCoupon(id); break;
    case 'coupon-search': searchCoupon(); break;
    case 'coupons-reload': loadCoupons(); break;
    case 'redeem': redeem(id, a); break;
    case 'invalidate': invalidate(id, a); break;
    case 'verify-code': verify(id); break;
    case 'verify-run': verify(document.getElementById('verify-input').value); break;
    case 'user-open': openUser(id); break;
    case 'user-toggle': toggleUser(id, a.dataset.disabled === 'true', a); break;
    case 'lk': logsKind = a.dataset.v; renderLogsPanel(); break;
    case 'copy': copyText(a.dataset.v, a); break;
  }
}

const busy = (btn, on) => { if (btn) { btn.disabled = on; } };

/* ══════════════ RESEÑAS ══════════════ */
function renderReviewsPanel() {
  const p = document.getElementById('adm-reviews');
  p.innerHTML = `
    <div class="admin-toolbar">
      ${[['pending', '⏳ Pendientes'], ['legacy', '📦 Antiguas sin revisar'], ['approved', '✅ Publicadas'], ['rejected', '✖ Rechazadas']].map(([v, l]) =>
        `<button class="chip-btn ${reviewFilter === v ? 'active' : ''}" data-act="rf" data-v="${v}">${l}${v === 'legacy' ? ' <span id="adm-legacy-n"></span>' : ''}</button>`).join('')}
    </div>
    <div id="adm-review-summary"></div>
    <div id="adm-review-list"><div class="skeleton"></div></div>`;
  if (unsubReviews) unsubReviews();
  if (reviewFilter === 'legacy') { unsubReviews = watchLegacyReviews(); return; }
  refreshLegacyCount();
  unsubReviews = onSnapshot(
    query(collection(db, 'reviews'), where('status', '==', reviewFilter), orderBy('createdAt', 'desc'), limit(50)),
    snap => {
      const list = document.getElementById('adm-review-list');
      if (!list) return;
      list.innerHTML = snap.empty
        ? `<p class="rv-empty">No hay reseñas ${({ pending: 'pendientes', approved: 'publicadas', rejected: 'rechazadas' })[reviewFilter]}.</p>`
        : snap.docs.map(d => adminReviewCard({ id: d.id, ...d.data() })).join('');
      hydrateImages(list);
    },
    err => { document.getElementById('adm-review-list').innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`; }
  );
}

/* ── Reseñas del sistema anterior (index1.html) ──
   Documentos de "reviews" con { name, service, comment, imageUrl, ts } y SIN "status".
   No se pueden consultar con where('status'), así que se lee la colección (solo lectura,
   permitido al admin por las reglas) y se filtran aquí. No se escribe nada. */
const isLegacyUnreviewed = (r) => r.status === undefined || r.status === null;

function watchLegacyReviews() {
  return onSnapshot(collection(db, 'reviews'), snap => {
    const list = document.getElementById('adm-review-list');
    const sum = document.getElementById('adm-review-summary');
    if (!list) return;
    const legacy = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(isLegacyUnreviewed)
      .sort((a, b) => (toMillis(b.ts || b.createdAt) || 0) - (toMillis(a.ts || a.createdAt) || 0));
    const withImg = legacy.filter(r => r.imageUrl).length;
    const counter = document.getElementById('adm-legacy-n');
    if (counter) counter.textContent = `(${legacy.length})`;
    sum.innerHTML = `<div class="flag-note" style="color:var(--text);background:#f5c51810;border-color:#f5c51855">
      📦 <b>${legacy.length}</b> reseña(s) antigua(s) sin revisar en la colección <code>reviews</code> (de ${snap.size} documentos en total) ·
      🖼️ ${withImg} con imagen · ⚠️ ${legacy.length - withImg} sin imagen de prueba (revisión manual).
      Se muestran tal como están guardadas; nada se modifica hasta que apruebes o rechaces.</div>`;
    list.innerHTML = legacy.length ? legacy.map(adminReviewCard).join('')
      : '<p class="rv-empty">No hay reseñas antiguas pendientes de revisión.</p>';
  }, err => { document.getElementById('adm-review-list').innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`; });
}

/** Contador de antiguas sin revisar en el chip (una sola lectura por sesión). */
let legacyCount = null;
async function refreshLegacyCount() {
  try {
    if (legacyCount === null) {
      const snap = await getDocs(collection(db, 'reviews'));
      legacyCount = snap.docs.filter(d => isLegacyUnreviewed(d.data())).length;
    }
    const el = document.getElementById('adm-legacy-n');
    if (el) el.textContent = `(${legacyCount})`;
  } catch (e) { console.warn('No se pudo contar las reseñas antiguas', e); }
}

/** Une el formato nuevo y el antiguo sin cambiar los datos guardados. */
function reviewView(r) {
  const unreviewed = isLegacyUnreviewed(r);
  return {
    ...r,
    legacy: !!r.legacy || unreviewed,
    unreviewed,
    status: unreviewed ? 'pending' : r.status,
    authorName: r.authorName || r.name || '(sin nombre)',
    opinion: r.opinion || r.comment || '',
    serviceName: r.serviceName || r.service || '',
    createdAt: r.createdAt || r.ts || null
  };
}

function adminReviewCard(raw) {
  shownReviews.set(raw.id, raw);
  const r = reviewView(raw);
  const img = r.imagePath
    ? `<img class="proof" data-path="${escapeHtml(r.imagePath)}" alt="Prueba" data-zoom>`
    : (r.imageUrl ? `<img class="proof" src="${escapeHtml(r.imageUrl)}" alt="Prueba" data-zoom>` : '<div class="rv-empty">Sin imagen</div>');
  const flags = [];
  if (r.flags && r.flags.duplicateImageOf) flags.push(`⚠️ La misma imagen ya se usó en otra reseña (${escapeHtml(r.flags.duplicateImageOf)}). Si la apruebas, NO contará para cupones.`);
  if (r.flags && r.flags.duplicateTextOf) flags.push(`⚠️ Opinión idéntica a otra reseña (${escapeHtml(r.flags.duplicateTextOf)}). Si la apruebas, NO contará para cupones.`);
  if (r.legacy) flags.push('📦 Reseña del sistema anterior: sin dueño verificado, nunca cuenta para cupones.');
  if (r.legacy && !r.imagePath && !r.imageUrl) flags.push('⚠️ Registro antiguo SIN imagen de prueba: necesita revisión manual. Si la apruebas se publicará sin imagen.');
  if (r.legacy && !r.serviceName) flags.push('⚠️ Registro antiguo sin servicio indicado: aparecerá en «Otros servicios».');
  if (r.legacy && !r.opinion) flags.push('⚠️ Registro antiguo sin comentario.');
  return `
    <div class="adm-card ${r.flagged ? 'flagged' : ''}">
      <div>${img}</div>
      <div>
        <h4>${escapeHtml(r.authorName)} · <span style="color:var(--gold)">${escapeHtml(r.serviceName || r.serviceId || 'Servicio no indicado')}</span>
          ${r.unreviewed ? '<span class="st st-pending" style="margin-left:6px">⏳ Pendiente de verificación</span>' : ''}</h4>
        <div class="adm-kv">
          Usuario: <b>${escapeHtml(r.userEmail || '—')}</b> · uid <span class="mono">${escapeHtml(r.uid || '—')}</span><br>
          Enviada: <b>${fmtDate(r.createdAt, true)}</b> · ID original <span class="mono">${escapeHtml(r.id)}</span>
          ${r.moderatedAt ? `<br>Moderada: <b>${fmtDate(r.moderatedAt, true)}</b> por ${escapeHtml(r.moderatedByEmail || r.moderatedBy || '')}` : ''}
          ${r.couponId ? `<br>🎟️ Usada para el cupón <b class="mono">${escapeHtml(r.couponId)}</b>` : ''}
          ${r.status === 'approved' ? `<br>¿Cuenta para recompensas? <b>${r.rewardEligible ? 'Sí' : 'No'}</b>` : ''}
          ${r.rejectionReason ? `<br>Motivo de rechazo: <b>${escapeHtml(r.rejectionReason)}</b>` : ''}
        </div>
        ${flags.map(f => `<div class="flag-note">${f}</div>`).join('')}
        ${r.serviceDescription ? `<div class="adm-kv" style="margin-top:6px">Descripción del servicio:</div><div class="adm-text">${escapeHtml(r.serviceDescription)}</div>` : ''}
        <div class="adm-kv">Opinión:</div><div class="adm-text">${escapeHtml(r.opinion)}</div>
        <div class="adm-actions">
          ${r.status === 'pending' ? `
            ${r.imagePath || r.imageUrl ? `<label class="adm-check"><input type="checkbox" id="pub-${escapeHtml(r.id)}" checked> Publicar la imagen de prueba</label>` : ''}
            <button class="cs-btn cs-btn-ok cs-btn-sm" data-act="approve" data-id="${escapeHtml(r.id)}">✅ Aprobar</button>
            <button class="cs-btn cs-btn-danger cs-btn-sm" data-act="reject" data-id="${escapeHtml(r.id)}">✖ Rechazar</button>` : ''}
          ${r.status === 'approved' && !r.couponId ? `<button class="cs-btn cs-btn-ghost cs-btn-sm" data-act="unpublish" data-id="${escapeHtml(r.id)}">Retirar publicación</button>` : ''}
          <button class="cs-btn cs-btn-danger cs-btn-sm" data-act="delete-review" data-id="${escapeHtml(r.id)}" ${deletingReviews.has(r.id) ? 'disabled' : ''}>🗑️ Eliminar reseña</button>
        </div>
      </div>
    </div>`;
}

async function approve(id, btn) {
  const publishImage = document.getElementById('pub-' + id)?.checked !== false;
  busy(btn, true);
  try {
    const res = await callFn('approveReview', { reviewId: id, publishImage });
    legacyCount = null;
    if (res.couponCode) toast(`✅ Reseña aprobada. 🎟️ El usuario completó 3 reseñas aprobadas: cupón ${res.couponCode} generado.`, 'ok', 9000);
    else if (res.rewardQueued) toast(`✅ Reseña aprobada. El usuario ya tiene un cupón activo: esta reseña se guarda para su siguiente recompensa (${res.approvedCount} guardada(s)).`, 'ok', 8000);
    else if (res.rewardEligible) toast(`✅ Reseña aprobada y publicada. Lleva ${Math.min(res.approvedCount || 0, 3)} de 3 para su cupón.`, 'ok');
    else toast('✅ Reseña publicada (no cuenta para recompensas).', 'ok');
  } catch (e) { toast(fnErrorMessage(e), 'err'); busy(btn, false); }
}

async function reject(id, btn, unpublish) {
  const reason = await openDialog({
    title: unpublish ? 'Retirar reseña publicada' : 'Rechazar reseña',
    message: 'El motivo queda registrado y el cliente lo verá en su perfil.',
    input: { placeholder: 'Motivo (p.ej. la imagen no demuestra el servicio)', required: true, minLength: 3, requiredMessage: 'Escribe un motivo (mín. 3 caracteres).' },
    confirmText: unpublish ? 'Retirar' : 'Rechazar', danger: true
  });
  if (!reason) return;
  busy(btn, true);
  try { await callFn('rejectReview', { reviewId: id, reason }); legacyCount = null; toast('Reseña rechazada.', 'info'); }
  catch (e) { toast(fnErrorMessage(e), 'err'); busy(btn, false); }
}

/**
 * Eliminar reseña. La seguridad está en la Cloud Function deleteReview (claim admin,
 * transacción, cupones protegidos). Aquí solo se pide confirmación con motivo, se envía
 * el estado que se está viendo (si cambió, el servidor no elimina) y se evita el doble clic.
 */
async function deleteReview(id, btn) {
  if (deletingReviews.has(id)) return;
  const raw = shownReviews.get(id);
  if (!raw) { toast('No se encontró la reseña en el panel. Recarga la página.', 'err'); return; }
  const r = reviewView(raw);
  const statusLabel = r.unreviewed ? 'antigua sin revisar' : ({ pending: 'pendiente', approved: 'publicada', rejected: 'rechazada' })[r.status] || r.status;
  const notes = [
    `Reseña de «${r.authorName}» · ${r.serviceName || r.serviceId || 'servicio no indicado'} · ${statusLabel} · ID ${id}.`,
    'Se borrarán la reseña, su publicación y sus imágenes. Esta acción no se puede deshacer.',
    r.couponId ? `Generó el cupón ${r.couponId}: el cupón NO se borra ni se modifica (si sigue activo, primero debes invalidarlo).` : '',
    'No se generará ningún cupón nuevo. El motivo queda registrado.'
  ].filter(Boolean).join(' ');
  const reason = await openDialog({
    title: '🗑️ Eliminar reseña',
    message: notes,
    input: { placeholder: 'Motivo de la eliminación (obligatorio)', required: true, minLength: 3, requiredMessage: 'Escribe un motivo (mín. 3 caracteres).' },
    confirmText: 'Eliminar definitivamente', danger: true
  });
  if (!reason || deletingReviews.has(id)) return;
  deletingReviews.add(id);
  busy(btn, true);
  try {
    const res = await callFn('deleteReview', {
      reviewId: id, reason,
      expected: { uid: raw.uid ?? null, status: raw.status ?? null, couponId: raw.couponId ?? null }
    });
    legacyCount = null;
    shownReviews.delete(id);
    const extra = res.couponId ? ` El cupón ${res.couponId} se conserva como historial.` : '';
    if (res.filesFailed) toast(`🗑️ Reseña eliminada, pero ${res.filesFailed} imagen(es) no se pudieron borrar (quedó anotado en el registro).${extra}`, 'info', 9000);
    else toast(`🗑️ Reseña eliminada.${extra}`, 'ok', 7000);
  } catch (e) {
    console.error('deleteReview', e.code, e.message, e.details); // detalle técnico solo en la consola
    toast('No se pudo eliminar: ' + fnErrorMessage(e), 'err', 12000);
    busy(btn, false);
  } finally {
    deletingReviews.delete(id); // la lista se actualiza sola (onSnapshot) y la tarjeta desaparece
  }
}

/* ══════════════ CUPONES ══════════════ */
const STATE_LABEL = { available: ['st-ok', 'Disponible'], used: ['st-info', 'Utilizado'], expired: ['st-off', 'Caducado'], invalidated: ['st-bad', 'Invalidado'] };

function renderCouponsPanel() {
  document.getElementById('adm-coupons').innerHTML = `
    <div class="admin-toolbar">
      <input class="ref-input mono" id="coupon-search" placeholder="Buscar por código: CS-XXXX-XXXX-XXXX" autocomplete="off">
      <button class="cs-btn cs-btn-gold cs-btn-sm" data-act="coupon-search">Buscar</button>
      <button class="cs-btn cs-btn-ghost cs-btn-sm" data-act="coupons-reload">↻ Actualizar</button>
    </div>
    <div class="admin-toolbar">
      ${[['all', 'Todos'], ['available', 'Disponibles'], ['used', 'Utilizados'], ['expired', 'Caducados'], ['invalidated', 'Invalidados']].map(([v, l]) =>
        `<button class="chip-btn ${couponFilter === v ? 'active' : ''}" data-act="cf" data-v="${v}">${l}</button>`).join('')}
    </div>
    <div id="coupon-detail"></div>
    <div class="table-scroll"><table class="adm-table"><thead><tr>
      <th>Código</th><th>Usuario</th><th>Creado</th><th>Caduca</th><th>Estado</th></tr></thead>
      <tbody id="coupon-rows"><tr><td colspan="5">Cargando…</td></tr></tbody></table></div>`;
  document.getElementById('coupon-search').addEventListener('keydown', e => { if (e.key === 'Enter') searchCoupon(); });
  loadCoupons();
}

async function loadCoupons() {
  try {
    const snap = await getDocs(query(collection(db, 'coupons'), orderBy('createdAt', 'desc'), limit(300)));
    couponsCache = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    drawCouponTable();
  } catch (e) { document.getElementById('coupon-rows').innerHTML = `<tr><td colspan="5" class="form-error">${escapeHtml(e.message)}</td></tr>`; }
}

function drawCouponTable() {
  document.querySelectorAll('[data-act="cf"]').forEach(b => b.classList.toggle('active', b.dataset.v === couponFilter));
  const rows = couponsCache.filter(c => couponFilter === 'all' || couponState(c) === couponFilter);
  document.getElementById('coupon-rows').innerHTML = rows.length ? rows.map(c => {
    const [cls, label] = STATE_LABEL[couponState(c)];
    return `<tr class="clickable" data-act="coupon-open" data-id="${escapeHtml(c.id)}">
      <td class="mono">${escapeHtml(c.code)}</td>
      <td>${escapeHtml(c.ownerName || '')}<br><small style="color:var(--textdim)">${escapeHtml(c.ownerEmail || c.uid)}</small></td>
      <td>${fmtDate(c.createdAt, true)}</td><td>${fmtDate(c.expiresAt, true)}</td>
      <td><span class="st ${cls}">${label}</span></td></tr>`;
  }).join('') : '<tr><td colspan="5">No hay cupones en esta categoría.</td></tr>';
}

function normalizeInput(v) {
  let s = String(v || '').toUpperCase().replace(/[\s_]/g, '');
  if (!s.includes('-') && /^CS[A-Z0-9]{12}$/.test(s)) s = 'CS-' + s.slice(2).match(/.{4}/g).join('-');
  return s;
}

async function searchCoupon() {
  const code = normalizeInput(document.getElementById('coupon-search').value);
  if (!/^CS(-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){3}$/.test(code)) { toast('Formato de código no válido.', 'err'); return; }
  openCoupon(code);
}

async function openCoupon(code) {
  const box = document.getElementById('coupon-detail');
  box.innerHTML = '<div class="skeleton" style="min-height:120px"></div>';
  try {
    const snap = await getDoc(doc(db, 'coupons', code));
    if (!snap.exists()) { box.innerHTML = `<div class="adm-detail"><b>No existe ningún cupón con el código ${escapeHtml(code)}.</b></div>`; return; }
    const c = { id: snap.id, ...snap.data() };
    const st = couponState(c);
    const [cls, label] = STATE_LABEL[st];
    const [reviews, events] = await Promise.all([
      Promise.all((c.sourceReviewIds || []).map(async id => {
        const s = await getDoc(doc(db, 'reviews', id));
        if (s.exists()) return { id: s.id, ...s.data() };
        const del = await getDoc(doc(db, 'deletedReviews', id)).catch(() => null);
        return del && del.exists() ? { id, deleted: true, ...del.data() } : { id, missing: true };
      })),
      getDocs(query(collection(db, 'couponEvents'), where('code', '==', code), orderBy('at', 'desc'), limit(50)))
    ]);
    box.innerHTML = `
      <div class="adm-detail">
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
          <div class="coupon-code mono" style="margin:0;flex:1;min-width:240px">${escapeHtml(c.code)}</div>
          <span class="st ${cls}" style="font-size:.95rem">${label}</span>
        </div>
        <h4>Datos del cupón</h4>
        <div class="adm-grid2 adm-kv">
          <span>Usuario: <b>${escapeHtml(c.ownerName || '')}</b> (${escapeHtml(c.ownerEmail || '')})</span>
          <span>UID: <b class="mono">${escapeHtml(c.uid)}</b></span>
          <span>Descuento: <b>${escapeHtml(c.discountPercent)}%</b> · siguiente compra · uso único</span>
          <span>Emitido por: <b>${escapeHtml(c.issuer)}</b></span>
          <span>Creado: <b>${fmtDate(c.createdAt, true)}</b></span>
          <span>Caduca: <b>${fmtDate(c.expiresAt, true)}</b> (${Math.round((toMillis(c.expiresAt) - toMillis(c.createdAt)) / 86400000)} días)</span>
          ${c.usedAt ? `<span>Utilizado: <b>${fmtDate(c.usedAt, true)}</b> por ${escapeHtml(c.usedByEmail || '')}${c.usedNote ? ` — “${escapeHtml(c.usedNote)}”` : ''}</span>` : ''}
          ${c.invalidatedAt ? `<span>Invalidado: <b>${fmtDate(c.invalidatedAt, true)}</b> por ${escapeHtml(c.invalidatedByEmail || '')} — ${escapeHtml(c.invalidationReason || '')}</span>` : ''}
        </div>
        <h4>Reseñas que generaron el cupón</h4>
        <div class="adm-kv">${reviews.map(r => r.missing ? `• <span class="mono">${escapeHtml(r.id)}</span> (no encontrada)` :
          r.deleted ? `• 🗑️ <b>${escapeHtml(r.serviceName || r.serviceId || '')}</b> — ${escapeHtml(r.authorName || '')} <span class="mono" style="opacity:.6">${escapeHtml(r.id)}</span> · eliminada el ${fmtDate(r.deletedAt, true)} por ${escapeHtml(r.deletedByEmail || r.deletedBy || '')} — ${escapeHtml(r.reason || '')}` :
          `• <b>${escapeHtml(r.serviceName || r.serviceId)}</b> — ${escapeHtml(r.authorName)}: “${escapeHtml(String(r.opinion || '').slice(0, 90))}” <span class="mono" style="opacity:.6">${escapeHtml(r.id)}</span> · ${escapeHtml(r.status)}`).join('<br>')}</div>
        <h4>Historial</h4>
        <div class="adm-kv">${events.empty ? 'Sin eventos.' : events.docs.map(d => {
          const ev = d.data();
          return `• <b>${fmtDate(ev.at, true)}</b> — ${escapeHtml(EVENT_LABEL[ev.type] || ev.type)} · ${escapeHtml(ev.byEmail || ev.byUid || '')}${ev.details && (ev.details.reason || ev.details.note) ? ` — ${escapeHtml(ev.details.reason || ev.details.note)}` : ''}`;
        }).join('<br>')}</div>
        <div class="adm-actions">
          <button class="cs-btn cs-btn-ghost cs-btn-sm" data-act="verify-code" data-id="${escapeHtml(c.code)}">🔍 Verificar en el servidor</button>
          <button class="cs-btn cs-btn-ghost cs-btn-sm" data-act="copy" data-v="${escapeHtml(c.code)}">📋 Copiar código</button>
          ${st === 'available' ? `<button class="cs-btn cs-btn-ok cs-btn-sm" data-act="redeem" data-id="${escapeHtml(c.code)}">✔ Marcar como utilizado</button>` : ''}
          ${st !== 'used' && st !== 'invalidated' ? `<button class="cs-btn cs-btn-danger cs-btn-sm" data-act="invalidate" data-id="${escapeHtml(c.code)}">⛔ Invalidar</button>` : ''}
        </div>
      </div>`;
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { box.innerHTML = `<p class="form-error">${escapeHtml(e.message)}</p>`; }
}

async function refreshAfterChange(code) {
  if (document.getElementById('coupon-rows')) await loadCoupons();
  if (currentTab === 'verify') verify(code);
  else if (document.getElementById('coupon-detail')) openCoupon(code);
}

const EVENT_LABEL = { created: '🎟️ Creado automáticamente', used: '✔ Marcado como utilizado', invalidated: '⛔ Invalidado', expired: '⌛ Caducado', redeem_rejected: '🚫 Intento de canje rechazado', source_review_deleted: '🗑️ Una reseña de origen fue eliminada (el cupón no cambia)' };

async function redeem(code, btn) {
  const note = await openDialog({
    title: `Marcar ${code} como utilizado`,
    message: 'Hazlo solo después de comprobar la compra. Esta acción es definitiva: el cupón no podrá volver a usarse.',
    input: { placeholder: 'Nota opcional (p.ej. servicio y fecha de la compra)', required: false },
    confirmText: 'Marcar como utilizado'
  });
  if (note === null) return;
  busy(btn, true);
  try {
    const r = await callFn('redeemCoupon', { code, note });
    toast(`✔ Cupón ${code} marcado como utilizado.`, 'ok');
    if (r && r.nextCoupon) toast(`🎟️ El cliente tenía 3 reseñas aprobadas guardadas: se generó su siguiente cupón ${r.nextCoupon}.`, 'ok', 9000);
  }
  catch (e) { toast(fnErrorMessage(e), 'err'); busy(btn, false); }
  await refreshAfterChange(code);
}

async function invalidate(code, btn) {
  const reason = await openDialog({
    title: `Invalidar ${code}`, message: 'El cupón dejará de poder usarse. Queda registrado con tu usuario y el motivo.',
    input: { placeholder: 'Motivo de la invalidación', required: true, minLength: 3, requiredMessage: 'Escribe un motivo (mín. 3 caracteres).' },
    confirmText: 'Invalidar', danger: true
  });
  if (!reason) return;
  busy(btn, true);
  try { await callFn('invalidateCoupon', { code, reason }); toast(`⛔ Cupón ${code} invalidado.`, 'info'); }
  catch (e) { toast(fnErrorMessage(e), 'err'); busy(btn, false); }
  await refreshAfterChange(code);
}

/* ══════════════ VERIFICAR CUPÓN ══════════════ */
function renderVerifyPanel() {
  const p = document.getElementById('adm-verify');
  if (p.dataset.ready) return;
  p.dataset.ready = '1';
  p.innerHTML = `
    <div class="verify-box">
      <p class="adm-kv" style="margin-bottom:12px">Introduce el código que te envió el cliente. La comprobación se hace en el servidor contra Firebase y la firma criptográfica del sistema; el navegador no decide nada.</p>
      <input class="ref-input verify-input" id="verify-input" placeholder="CS-XXXX-XXXX-XXXX" maxlength="30" autocomplete="off">
      <button class="cs-btn cs-btn-gold" data-act="verify-run" style="width:100%">🔍 Verificar cupón</button>
      <div id="verify-result"></div>
    </div>`;
  document.getElementById('verify-input').addEventListener('keydown', e => { if (e.key === 'Enter') verify(e.target.value); });
}

const VERIFY_TITLE = {
  valid: '✅ Válido y disponible', used: '🔁 Ya utilizado', expired: '⌛ Caducado',
  invalidated: '⛔ Invalidado', not_found: '❌ Código inexistente o falso', tampered: '🚨 Falsificado o manipulado'
};

async function verify(rawCode) {
  if (currentTab !== 'verify') setTab('verify');
  const input = document.getElementById('verify-input');
  input.value = normalizeInput(rawCode);
  const out = document.getElementById('verify-result');
  if (!input.value) { out.innerHTML = ''; return; }
  out.innerHTML = '<div class="skeleton" style="min-height:120px;margin-top:18px"></div>';
  try {
    const r = await callFn('verifyCoupon', { code: input.value });
    const yes = (b) => b ? '✅' : '❌';
    out.innerHTML = `
      <div class="verify-result ${escapeHtml(r.state)}">
        <div class="verify-title">${VERIFY_TITLE[r.state] || r.state}</div>
        <div class="adm-kv">${escapeHtml(r.message || '')}</div>
        <ul class="checklist">
          <li>${yes(r.exists)} El código existe en Firebase</li>
          ${r.exists ? `
          <li>${yes(r.official)} Generado oficialmente por el sistema (firma del servidor válida)</li>
          <li>${yes(r.checks && r.checks.discountOk)} Descuento del 10% ${r.discountPercent !== 10 ? `(registrado: ${escapeHtml(r.discountPercent)}%)` : ''}</li>
          <li>${yes(r.checks && r.checks.durationOk)} Duración máxima de 30 días respetada</li>
          <li>${yes(r.checks && r.checks.withinValidity)} Dentro del período de validez</li>
          <li>${yes(r.canRedeem)} Puede reclamarse para una compra</li>` : ''}
        </ul>
        ${r.exists ? `<div class="adm-grid2 adm-kv">
          <span>Pertenece a: <b>${escapeHtml(r.ownerName || '')}</b> (${escapeHtml(r.ownerEmail || r.uid)})</span>
          <span>Estado registrado: <b>${escapeHtml(r.status)}</b></span>
          <span>Creado: <b>${fmtDate(r.createdAt, true)}</b></span>
          <span>Caduca: <b>${fmtDate(r.expiresAt, true)}</b></span>
          ${r.usedAt ? `<span>Utilizado: <b>${fmtDate(r.usedAt, true)}</b> por ${escapeHtml(r.usedByEmail || '')}</span>` : ''}
          ${r.invalidatedAt ? `<span>Invalidado: <b>${fmtDate(r.invalidatedAt, true)}</b> — ${escapeHtml(r.invalidationReason || '')}</span>` : ''}
        </div>
        <div class="adm-actions">
          ${r.canRedeem ? `<button class="cs-btn cs-btn-ok cs-btn-sm" data-act="redeem" data-id="${escapeHtml(r.code)}">✔ Marcar como utilizado</button>` : ''}
          <button class="cs-btn cs-btn-ghost cs-btn-sm" data-act="coupon-open-from-verify" data-id="${escapeHtml(r.code)}">Ver detalle e historial</button>
        </div>` : ''}
      </div>`;
    out.querySelector('[data-act="coupon-open-from-verify"]')?.addEventListener('click', () => { setTab('coupons'); setTimeout(() => openCoupon(r.code), 50); });
  } catch (e) {
    out.innerHTML = `<p class="form-error" style="margin-top:14px">${escapeHtml(fnErrorMessage(e))}</p>`;
  }
}

/* ══════════════ USUARIOS ══════════════ */
async function renderUsersPanel() {
  const p = document.getElementById('adm-users');
  p.innerHTML = `<div id="user-detail"></div>
    <div class="table-scroll"><table class="adm-table"><thead><tr><th>Nombre</th><th>UID</th><th>Registrado</th></tr></thead>
    <tbody id="user-rows"><tr><td colspan="3">Cargando…</td></tr></tbody></table></div>`;
  try {
    const snap = await getDocs(query(collection(db, 'users'), orderBy('createdAt', 'desc'), limit(300)));
    document.getElementById('user-rows').innerHTML = snap.empty ? '<tr><td colspan="3">Sin usuarios.</td></tr>' :
      snap.docs.map(d => `<tr class="clickable" data-act="user-open" data-id="${escapeHtml(d.id)}">
        <td>${escapeHtml(d.get('displayName') || '')}</td><td class="mono">${escapeHtml(d.id)}</td><td>${fmtDate(d.get('createdAt'))}</td></tr>`).join('');
  } catch (e) { document.getElementById('user-rows').innerHTML = `<tr><td colspan="3" class="form-error">${escapeHtml(e.message)}</td></tr>`; }
}

async function openUser(uid) {
  const box = document.getElementById('user-detail');
  box.innerHTML = '<div class="skeleton" style="min-height:100px"></div>';
  try {
    const u = await callFn('getUserInfo', { uid });
    box.innerHTML = `
      <div class="adm-detail">
        <div class="adm-grid2 adm-kv">
          <span>Correo: <b>${escapeHtml(u.email || '—')}</b> ${u.emailVerified ? '✅' : '(sin verificar)'}</span>
          <span>UID: <b class="mono">${escapeHtml(u.uid)}</b></span>
          <span>Alta: <b>${escapeHtml(u.createdAt || '')}</b></span>
          <span>Último acceso: <b>${escapeHtml(u.lastSignIn || '')}</b></span>
          <span>Estado: ${u.disabled ? '<span class="st st-bad">Deshabilitado</span>' : '<span class="st st-ok">Activo</span>'} ${u.isAdmin ? '<span class="st st-info">Admin</span>' : ''}</span>
          <span>Reseñas: <b>${u.reviews.total}</b> (⏳${u.reviews.pending} ✅${u.reviews.approved} ✖${u.reviews.rejected})</span>
          <span>Cupones: <b>${u.coupons.total}</b> (disponibles ${u.coupons.available}, utilizados ${u.coupons.used})</span>
        </div>
        <div class="adm-actions">
          ${u.isAdmin || u.uid === session.user.uid ? '<span class="adm-kv">Los administradores se gestionan con el script seguro set-admin.js.</span>' :
            `<button class="cs-btn ${u.disabled ? 'cs-btn-ok' : 'cs-btn-danger'} cs-btn-sm" data-act="user-toggle" data-id="${escapeHtml(u.uid)}" data-disabled="${u.disabled ? 'false' : 'true'}">${u.disabled ? '✔ Rehabilitar cuenta' : '⛔ Deshabilitar cuenta'}</button>`}
        </div>
      </div>`;
  } catch (e) { box.innerHTML = `<p class="form-error">${escapeHtml(fnErrorMessage(e))}</p>`; }
}

async function toggleUser(uid, disabled, btn) {
  const reason = await openDialog({
    title: disabled ? 'Deshabilitar cuenta' : 'Rehabilitar cuenta',
    message: disabled ? 'El usuario no podrá iniciar sesión y sus sesiones abiertas se cerrarán.' : 'El usuario podrá volver a iniciar sesión.',
    input: { placeholder: 'Motivo', required: true, minLength: 3 }, confirmText: 'Confirmar', danger: disabled
  });
  if (!reason) return;
  busy(btn, true);
  try { await callFn('setUserDisabled', { uid, disabled, reason }); toast('Cambio aplicado.', 'ok'); openUser(uid); }
  catch (e) { toast(fnErrorMessage(e), 'err'); busy(btn, false); }
}

/* ══════════════ REGISTROS ══════════════ */
const ACTION_LABEL = {
  'review.approve': 'Reseña aprobada', 'review.reject': 'Reseña rechazada/retirada', 'review.delete': '🗑️ Reseña eliminada', 'coupon.verify': 'Cupón verificado',
  'coupon.redeem': 'Cupón utilizado', 'coupon.invalidate': 'Cupón invalidado', 'user.view': 'Usuario consultado',
  'user.disable': 'Usuario deshabilitado', 'user.enable': 'Usuario rehabilitado',
  unauthorized_admin_call: '🚨 Intento de acción admin sin permiso', unauthenticated_call: 'Llamada sin sesión',
  revoked_or_disabled_token: 'Token revocado o cuenta deshabilitada', rate_limited: 'Límite de frecuencia superado',
  coupon_redeem_rejected: 'Canje rechazado', coupon_not_found: 'Código inexistente consultado',
  coupon_tampered_detected: '🚨 Cupón manipulado detectado', duplicate_review_image: 'Imagen de reseña repetida',
  review_image_reused_by_other_user: '⚠️ Imagen usada por otro usuario', invalid_image_content: 'Archivo no válido como imagen',
  redeem_invalid_code_format: 'Canje con formato inválido'
};

async function renderLogsPanel() {
  const p = document.getElementById('adm-logs');
  p.innerHTML = `
    <div class="admin-toolbar">
      <button class="chip-btn ${logsKind === 'admin' ? 'active' : ''}" data-act="lk" data-v="admin">Actividad administrativa</button>
      <button class="chip-btn ${logsKind === 'security' ? 'active' : ''}" data-act="lk" data-v="security">Seguridad</button>
    </div>
    <div class="table-scroll"><table class="adm-table"><thead><tr><th>Fecha</th><th>Acción</th><th>Quién</th><th>Objetivo / detalles</th></tr></thead>
    <tbody id="log-rows"><tr><td colspan="4">Cargando…</td></tr></tbody></table></div>`;
  try {
    const col = logsKind === 'admin' ? 'adminLogs' : 'securityEvents';
    const snap = await getDocs(query(collection(db, col), orderBy('at', 'desc'), limit(150)));
    document.getElementById('log-rows').innerHTML = snap.empty ? '<tr><td colspan="4">Sin registros.</td></tr>' : snap.docs.map(d => {
      const l = d.data();
      const key = l.action || l.type;
      const det = l.details ? Object.entries(l.details).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '';
      return `<tr><td>${fmtDate(l.at, true)}</td><td>${escapeHtml(ACTION_LABEL[key] || key)}</td>
        <td>${escapeHtml(l.adminEmail || l.email || l.adminUid || l.uid || '—')}${l.ip ? `<br><small class="mono" style="color:var(--textdim)">${escapeHtml(l.ip)}</small>` : ''}</td>
        <td><span class="mono">${escapeHtml(l.target || '')}</span>${det ? `<br><small style="color:var(--textdim)">${escapeHtml(det).slice(0, 300)}</small>` : ''}</td></tr>`;
    }).join('');
  } catch (e) { document.getElementById('log-rows').innerHTML = `<tr><td colspan="4" class="form-error">${escapeHtml(e.message)}</td></tr>`; }
}
