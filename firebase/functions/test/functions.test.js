'use strict';
/**
 * Pruebas de flujo de las Cloud Functions con el simulador en memoria.
 *   cd firebase/functions && node --test test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('./fake-firebase');
const fn = require('../index');

const DAY = 86400000;
let n = 0;

async function submit(tok, uid, serviceId, extra = {}) {
  const path = `reviewUploads/${uid}/upload${String(++n).padStart(6, '0')}.png`;
  F.putImage(path, extra.kind || 'png', 4096 + n); // tamaño distinto → hash distinto
  if (extra.samePathAs) { F.state.files.set(path, { ...F.state.files.get(extra.samePathAs) }); }
  return fn.submitReview(F.req(tok, {
    authorName: 'Cliente ' + uid, serviceId,
    serviceDescription: 'Descripción del servicio ' + serviceId,
    opinion: extra.opinion || `Opinión única ${n} sobre ${serviceId}`,
    uploadPath: path
  }));
}
const approve = (adminTok, reviewId, publishImage = true) => fn.approveReview(F.req(adminTok, { reviewId, publishImage }));
const rejectsWith = async (p, code) => { await assert.rejects(p, e => { assert.equal(e.code, code, e.message); return true; }); };

test.beforeEach(() => F.reset());

test('reseña completa → pendiente; la imagen se mueve y no se puede reutilizar', async () => {
  const u = F.addUser('u1');
  const r = await submit(u, 'u1', 'capital');
  const doc = F.state.docs.get('reviews/' + r.reviewId);
  assert.equal(doc.status, 'pending');
  assert.equal(doc.couponId, null);
  assert.match(doc.imagePath, new RegExp(`^reviewProofs/u1/${r.reviewId}\\.png$`));
  assert.ok(F.state.files.has(doc.imagePath));
  assert.equal([...F.state.files.keys()].filter(k => k.startsWith('reviewUploads/')).length, 0);
  assert.equal(F.state.docs.has('publicReviews/' + r.reviewId), false, 'no se publica sin aprobación');
});

test('reseña sin imagen o con campos vacíos → rechazada', async () => {
  const u = F.addUser('u1');
  await rejectsWith(fn.submitReview(F.req(u, { authorName: 'Ana', serviceId: 'capital', serviceDescription: 'xxxxxxxxxxxx', opinion: 'yyyyyyyyyyyy', uploadPath: '' })), 'invalid-argument');
  await rejectsWith(fn.submitReview(F.req(u, { uploadPath: 'reviewUploads/u1/abcdefgh.png' })), 'invalid-argument');
  await rejectsWith(fn.submitReview(F.req(u, { authorName: 'Ana', serviceId: 'capital', serviceDescription: 'xxxxxxxxxxxx', opinion: 'yyyyyyyyyyyy', uploadPath: 'reviewUploads/u1/noexiste1.png' })), 'failed-precondition');
});

test('archivo que no es imagen real (HTML con extensión .png) → rechazado', async () => {
  const u = F.addUser('u1');
  await rejectsWith(submit(u, 'u1', 'capital', { kind: 'html' }), 'invalid-argument');
});

test('sin sesión → unauthenticated', async () => {
  await rejectsWith(fn.submitReview(F.req(null, {})), 'unauthenticated');
});

test('un usuario normal no puede aprobar, rechazar, verificar, canjear ni invalidar', async () => {
  const u = F.addUser('u1');
  const r = await submit(u, 'u1', 'capital');
  await rejectsWith(fn.approveReview(F.req(u, { reviewId: r.reviewId })), 'permission-denied');
  await rejectsWith(fn.rejectReview(F.req(u, { reviewId: r.reviewId, reason: 'xxx' })), 'permission-denied');
  await rejectsWith(fn.verifyCoupon(F.req(u, { code: 'CS-AAAA-BBBB-CCCC' })), 'permission-denied');
  await rejectsWith(fn.redeemCoupon(F.req(u, { code: 'CS-AAAA-BBBB-CCCC' })), 'permission-denied');
  await rejectsWith(fn.invalidateCoupon(F.req(u, { code: 'CS-AAAA-BBBB-CCCC', reason: 'xxx' })), 'permission-denied');
  await rejectsWith(fn.getUserInfo(F.req(u, { uid: 'u1' })), 'permission-denied');
  const sec = [...F.state.docs.entries()].filter(([p, d]) => p.startsWith('securityEvents/') && d.type === 'unauthorized_admin_call');
  assert.equal(sec.length, 6, 'cada intento queda registrado');
});

test('un token forjado con admin:true en el navegador es rechazado', async () => {
  F.addUser('u1');
  await rejectsWith(fn.approveReview(F.forgedReq('u1', { reviewId: 'x' })), 'unauthenticated');
});

test('admin al que se le retiró el permiso (tokens revocados) ya no puede operar', async () => {
  const a = F.addUser('boss', { admin: true });
  F.state.users.get('boss').revokedAt = Date.now() + 1000;
  await rejectsWith(fn.verifyCoupon(F.req(a, { code: 'CS-AAAA-BBBB-CCCC' })), 'unauthenticated');
});

test('2 reseñas aprobadas → sin cupón; la 3.ª de otro servicio → cupón del 10% a 30 días', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r1 = await submit(u, 'u1', 'capital');
  const r2 = await submit(u, 'u1', 'murallas');
  assert.equal((await approve(a, r1.reviewId)).couponCode, null);
  assert.equal((await approve(a, r2.reviewId)).couponCode, null);
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('coupons/')).length, 0);
  const r3 = await submit(u, 'u1', 'items');
  const res = await approve(a, r3.reviewId);
  assert.match(res.couponCode, /^CS-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const c = F.state.docs.get('coupons/' + res.couponCode);
  assert.equal(c.discountPercent, 10);
  assert.equal(c.uid, 'u1');
  assert.equal(c.status, 'available');
  assert.equal(c.expiresAt.toMillis() - c.createdAt.toMillis(), 30 * DAY);
  assert.deepEqual(new Set(c.sourceReviewIds), new Set([r1.reviewId, r2.reviewId, r3.reviewId]));
  for (const id of c.sourceReviewIds) assert.equal(F.state.docs.get('reviews/' + id).couponId, res.couponCode);
  assert.ok(F.state.docs.has('publicReviews/' + r3.reviewId));
  assert.ok(F.state.files.has(`publicReviews/${r3.reviewId}.png`));
});

test('3 reseñas del mismo servicio → la 3.ª aprobación genera el cupón', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await submit(u, 'u1', 'capital')).reviewId);

  assert.equal((await approve(a, ids[0])).couponCode, null, '1.ª aprobación: sin cupón');
  assert.equal((await approve(a, ids[1])).couponCode, null, '2.ª aprobación: sin cupón');
  const res = await approve(a, ids[2]);
  assert.ok(res.couponCode, '3.ª aprobación: cupón generado');

  const coupons = [...F.state.docs.entries()].filter(([p]) => p.startsWith('coupons/'));
  assert.equal(coupons.length, 1, 'existe un único cupón');
  const c = coupons[0][1];
  assert.equal(c.code, res.couponCode);
  assert.equal(c.discountPercent, 10);
  assert.equal(c.uid, 'u1');
  assert.deepEqual([...c.sourceReviewIds].sort(), [...ids].sort(), 'asociado a las tres reseñas');
  for (const id of ids) assert.equal(F.state.docs.get('reviews/' + id).couponId, res.couponCode);
});

test('una reseña no genera dos cupones: después hacen falta 3 nuevas', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const couponsNow = () => [...F.state.docs.entries()].filter(([p]) => p.startsWith('coupons/')).map(([, d]) => d);

  // Primer cupón con 3 reseñas aprobadas
  const firstIds = [];
  let firstCode = null;
  for (const s of ['capital', 'murallas', 'items']) {
    const id = (await submit(u, 'u1', s)).reviewId;
    firstIds.push(id);
    firstCode = (await approve(a, id)).couponCode || firstCode;
  }
  assert.ok(firstCode, 'primer cupón generado');

  // Mientras el primer cupón está activo, 3 reseñas nuevas NO generan un segundo cupón
  F.state.docs.delete('rateLimits/review_u1'); // el backend limita a 5 reseñas/día: simula que pasó un día
  const newIds = [];
  for (const s of ['clanes', 'cuentas', 'bases_th']) {
    const id = (await submit(u, 'u1', s)).reviewId;
    newIds.push(id);
    const r = await approve(a, id);
    assert.equal(r.couponCode, null, 'con cupón activo no se emite otro');
    assert.equal(r.rewardQueued, true, 'la reseña queda acumulada');
    assert.equal(F.state.docs.get('reviews/' + id).couponId, null);
  }
  assert.equal(couponsNow().length, 1, 'sigue existiendo un solo cupón');

  // Al canjear el primero (redeemCoupon, admin) se genera automáticamente el segundo
  const red = await fn.redeemCoupon(F.req(a, { code: firstCode, note: 'compra verificada' }));
  assert.equal(red.state, 'used');
  assert.ok(red.nextCoupon, 'segundo cupón generado al canjear el primero');
  assert.equal(F.state.docs.get('coupons/' + firstCode).status, 'used');

  const all = couponsNow();
  assert.equal(all.length, 2, 'exactamente dos cupones');
  const first = all.find(c => c.code === firstCode);
  const second = all.find(c => c.code === red.nextCoupon);
  assert.deepEqual([...first.sourceReviewIds].sort(), [...firstIds].sort(), 'el 1.º usa sus 3 reseñas');
  assert.deepEqual([...second.sourceReviewIds].sort(), [...newIds].sort(), 'el 2.º usa las 3 reseñas nuevas');
  assert.equal(second.status, 'available');
  assert.equal(second.discountPercent, 10);
  for (const id of firstIds) assert.ok(!second.sourceReviewIds.includes(id), 'ninguna reseña del 1.º se reutiliza');
  for (const id of firstIds) assert.equal(F.state.docs.get('reviews/' + id).couponId, firstCode);
  for (const id of newIds) assert.equal(F.state.docs.get('reviews/' + id).couponId, red.nextCoupon);
  assert.equal((await fn.verifyCoupon(F.req(a, { code: red.nextCoupon }))).state, 'valid');
});

test('reseñas rechazadas y pendientes no cuentan', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r1 = await submit(u, 'u1', 'capital');
  const r2 = await submit(u, 'u1', 'murallas');
  await fn.rejectReview(F.req(a, { reviewId: r2.reviewId, reason: 'Prueba no válida' }));
  await approve(a, r1.reviewId);
  await submit(u, 'u1', 'clanes'); // pendiente
  const r4 = await submit(u, 'u1', 'items');
  assert.equal((await approve(a, r4.reviewId)).couponCode, null);
});

test('misma imagen reutilizada por otro usuario → marcada y no cuenta para recompensa', async () => {
  const u1 = F.addUser('u1'); const u2 = F.addUser('u2'); const a = F.addUser('boss', { admin: true });
  const r1 = await submit(u1, 'u1', 'capital');
  const proof = F.state.docs.get('reviews/' + r1.reviewId).imagePath;
  const path = 'reviewUploads/u2/copiada0001.png';
  F.state.files.set(path, { ...F.state.files.get(proof) });
  const r2 = await fn.submitReview(F.req(u2, { authorName: 'Copión', serviceId: 'capital', serviceDescription: 'Copié la imagen', opinion: 'Opinión diferente 123', uploadPath: path }));
  assert.equal(r2.flagged, true);
  const res = await approve(a, r2.reviewId);
  assert.equal(res.rewardEligible, false);
});

test('el mismo usuario no puede reenviar la misma imagen', async () => {
  const u = F.addUser('u1');
  const r1 = await submit(u, 'u1', 'capital');
  const proof = F.state.docs.get('reviews/' + r1.reviewId).imagePath;
  const path = 'reviewUploads/u1/otravez001.png';
  F.state.files.set(path, { ...F.state.files.get(proof) });
  await rejectsWith(fn.submitReview(F.req(u, { authorName: 'Ana', serviceId: 'murallas', serviceDescription: 'Otro servicio aquí', opinion: 'Otra opinión distinta', uploadPath: path })), 'already-exists');
});

test('aprobar dos veces la misma reseña → rechazado', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r = await submit(u, 'u1', 'capital');
  await approve(a, r.reviewId);
  await rejectsWith(approve(a, r.reviewId), 'failed-precondition');
});

async function makeCoupon() {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  let code = null;
  for (const s of ['capital', 'murallas', 'items']) code = (await approve(a, (await submit(u, 'u1', s)).reviewId)).couponCode;
  return { u, a, code };
}

test('verificar: válido, inventado, caducado, invalidado, utilizado, manipulado', async () => {
  const { a, code } = await makeCoupon();
  let v = await fn.verifyCoupon(F.req(a, { code: code.toLowerCase().replace(/-/g, ' ') }));
  assert.equal(v.state, 'valid'); assert.equal(v.official, true); assert.equal(v.uid, 'u1'); assert.equal(v.discountPercent, 10);

  v = await fn.verifyCoupon(F.req(a, { code: 'CS-ZZZZ-ZZZZ-ZZZZ' }));
  assert.equal(v.state, 'not_found');
  v = await fn.verifyCoupon(F.req(a, { code: 'DESCUENTO-GRATIS' }));
  assert.equal(v.state, 'not_found');

  // Manipulación directa en la base de datos (p.ej. desde la consola): 50% → detectado
  const doc = F.state.docs.get('coupons/' + code);
  F.state.docs.set('coupons/' + code, { ...doc, discountPercent: 50 });
  assert.equal((await fn.verifyCoupon(F.req(a, { code }))).state, 'tampered');
  F.state.docs.set('coupons/' + code, { ...doc, expiresAt: F.Timestamp.fromMillis(doc.expiresAt.toMillis() + 10 * DAY) });
  assert.equal((await fn.verifyCoupon(F.req(a, { code }))).state, 'tampered');
  F.state.docs.set('coupons/' + code, doc);

  // Caducado: vencido aunque la tarea programada aún no lo haya marcado
  F.state.docs.set('coupons/' + code, { ...doc, createdAt: F.Timestamp.fromMillis(Date.now() - 31 * DAY), expiresAt: F.Timestamp.fromMillis(Date.now() - DAY) });
  // (la firma ya no coincide con las nuevas fechas → la verificación lo trata como manipulado, nunca como válido)
  assert.notEqual((await fn.verifyCoupon(F.req(a, { code }))).state, 'valid');
  F.state.docs.set('coupons/' + code, doc);

  await fn.invalidateCoupon(F.req(a, { code, reason: 'Prueba de invalidación' }));
  assert.equal((await fn.verifyCoupon(F.req(a, { code }))).state, 'invalidated');
  await rejectsWith(fn.redeemCoupon(F.req(a, { code })), 'failed-precondition');
});

test('cupón caducado de verdad (firmado con fechas pasadas) → expired y no canjeable', async () => {
  const { a, code } = await makeCoupon();
  const L = require('../src/logic');
  const doc = F.state.docs.get('coupons/' + code);
  const createdAtMs = Date.now() - 31 * DAY, expiresAtMs = createdAtMs + 30 * DAY;
  const signature = L.signCoupon(F.SECRET, { code, uid: doc.uid, discountPercent: 10, createdAtMs, expiresAtMs });
  F.state.docs.set('coupons/' + code, { ...doc, createdAt: F.Timestamp.fromMillis(createdAtMs), expiresAt: F.Timestamp.fromMillis(expiresAtMs), signature });
  assert.equal((await fn.verifyCoupon(F.req(a, { code }))).state, 'expired');
  await rejectsWith(fn.redeemCoupon(F.req(a, { code })), 'failed-precondition');
  await fn.expireCoupons();
  assert.equal(F.state.docs.get('coupons/' + code).status, 'expired');
});

test('canjear: una vez sí, la segunda no; dos canjes simultáneos solo consumen uno', async () => {
  const { a, code } = await makeCoupon();
  const results = await Promise.allSettled([
    fn.redeemCoupon(F.req(a, { code, note: 'A' })),
    fn.redeemCoupon(F.req(a, { code, note: 'B' })),
    fn.redeemCoupon(F.req(a, { code, note: 'C' }))
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 2);
  const c = F.state.docs.get('coupons/' + code);
  assert.equal(c.status, 'used');
  assert.equal(c.usedBy, 'boss');
  assert.equal((await fn.verifyCoupon(F.req(a, { code }))).state, 'used');
  await rejectsWith(fn.invalidateCoupon(F.req(a, { code, reason: 'reactivar?' })), 'failed-precondition');
  const events = [...F.state.docs.values()].filter(d => d.code === code && d.type);
  assert.ok(events.some(e => e.type === 'created'));
  assert.equal(events.filter(e => e.type === 'used').length, 1);
  assert.equal(events.filter(e => e.type === 'redeem_rejected').length, 2);
  const logs = [...F.state.docs.entries()].filter(([p, d]) => p.startsWith('adminLogs/') && d.action === 'coupon.redeem');
  assert.equal(logs.length, 1);
  assert.equal(logs[0][1].adminUid, 'boss');
  assert.ok(logs[0][1].at && logs[0][1].at.toMillis());
});

test('retirar una reseña que ya generó cupón no está permitido', async () => {
  const { a, code } = await makeCoupon();
  const rid = F.state.docs.get('coupons/' + code).sourceReviewIds[0];
  await rejectsWith(fn.rejectReview(F.req(a, { reviewId: rid, reason: 'quitar' })), 'failed-precondition');
});

test('límite de envío de reseñas por día', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const services = ['capital', 'murallas', 'items', 'clanes', 'cuentas'];
  for (const s of services) { const r = await submit(u, 'u1', s); await approve(a, r.reviewId); }
  await rejectsWith(submit(u, 'u1', 'bases_th'), 'resource-exhausted');
});

test('deshabilitar usuario: corta su acceso a las funciones; no se puede deshabilitar a un admin', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true }); F.addUser('boss2', { admin: true });
  await fn.setUserDisabled(F.req(a, { uid: 'u1', disabled: true, reason: 'Fraude' }));
  await rejectsWith(submit(u, 'u1', 'capital'), 'unauthenticated');
  await rejectsWith(fn.setUserDisabled(F.req(a, { uid: 'boss2', disabled: true, reason: 'x x x' })), 'failed-precondition');
  await rejectsWith(fn.setUserDisabled(F.req(a, { uid: 'boss', disabled: true, reason: 'x x x' })), 'failed-precondition');
});

/* ══════════ Reseñas del sistema anterior (formato de index1.html) ══════════ */
function putLegacy(id, fields) {
  // Exactamente lo que escribía el index1.html original: addDoc(reviews, { name, service, comment, ts, imageUrl })
  F.state.docs.set('reviews/' + id, { ts: F.Timestamp.fromMillis(Date.UTC(2026, 3, 10)), imageUrl: null, ...fields });
}
const snapshotDocs = () => JSON.stringify([...F.state.docs.entries()].filter(([p]) => p.startsWith('reviews/')));

test('legacy: aprobar una reseña antigua sin "status" la publica con sus datos originales, sin duplicar', async () => {
  const a = F.addUser('boss', { admin: true });
  const url = 'https://firebasestorage.googleapis.com/v0/b/x/o/reviews_images%2F1_a.jpg?alt=media&token=t';
  putLegacy('OLD1', { name: 'ClasherPro', service: 'Subida de muros', comment: 'Muy rápido', imageUrl: url });
  const before = F.state.docs.get('reviews/OLD1');
  const res = await approve(a, 'OLD1');
  assert.equal(res.couponCode, null);
  assert.equal(res.rewardEligible, false);
  const pub = F.state.docs.get('publicReviews/OLD1');        // mismo id que el original
  assert.equal(pub.authorName, 'ClasherPro');
  assert.equal(pub.opinion, 'Muy rápido');
  assert.equal(pub.serviceName, 'Subida de muros');           // texto original
  assert.equal(pub.serviceId, 'murallas');                    // agrupado en Maxeo de murallas
  assert.equal(pub.imageUrl, url);                            // imagen original, sin copiar ni inventar
  assert.equal(pub.legacy, true);
  assert.equal(pub.createdAt.toMillis(), before.ts.toMillis()); // fecha original
  const after = F.state.docs.get('reviews/OLD1');
  for (const k of ['name', 'service', 'comment', 'imageUrl', 'ts']) assert.deepEqual(after[k], before[k], `campo ${k} intacto`);
  assert.equal(after.status, 'approved');
  assert.equal(after.createdAt.toMillis(), before.ts.toMillis());
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('reviews/')).length, 1, 'sin duplicados');
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('publicReviews/')).length, 1);
  await rejectsWith(approve(a, 'OLD1'), 'failed-precondition');
});

test('legacy: sin imagen se puede aprobar tras revisión manual; no se inventa ninguna imagen', async () => {
  const a = F.addUser('boss', { admin: true });
  putLegacy('OLD2', { name: 'Ana', service: 'Algo raro', comment: 'Bien' });
  await approve(a, 'OLD2');
  const pub = F.state.docs.get('publicReviews/OLD2');
  assert.equal(pub.imageUrl, null);
  assert.equal(pub.imagePath, null);
  assert.equal(pub.serviceId, null);                          // no reconocido → "Otros servicios"
  assert.equal(pub.serviceName, 'Algo raro');
});

test('legacy: rechazar conserva el documento y sus campos; no se publica', async () => {
  const a = F.addUser('boss', { admin: true });
  putLegacy('OLD3', { name: 'Leo', service: 'Capital', comment: 'Spam' });
  const before = F.state.docs.get('reviews/OLD3');
  await fn.rejectReview(F.req(a, { reviewId: 'OLD3', reason: 'Sin prueba verificable' }));
  const after = F.state.docs.get('reviews/OLD3');
  assert.ok(after, 'no se borra');
  for (const k of ['name', 'service', 'comment', 'ts']) assert.deepEqual(after[k], before[k]);
  assert.equal(after.status, 'rejected');
  assert.equal(after.legacy, true);
  assert.equal(F.state.docs.has('publicReviews/OLD3'), false);
});

test('legacy: un usuario normal no puede aprobarlas', async () => {
  const u = F.addUser('u1');
  putLegacy('OLD4', { name: 'X', service: 'Capital', comment: 'Y' });
  const before = snapshotDocs();
  await rejectsWith(fn.approveReview(F.req(u, { reviewId: 'OLD4' })), 'permission-denied');
  assert.equal(snapshotDocs(), before, 'nada cambia');
});

test('legacy: reseñas ya migradas con el script (status pending + legacy) también funcionan', async () => {
  const a = F.addUser('boss', { admin: true });
  putLegacy('OLD5', { name: 'Mia', service: 'Bases liga leyenda', comment: 'Top', status: 'pending', legacy: true, authorName: 'Mia', opinion: 'Top', serviceName: 'Bases liga leyenda', serviceId: null, createdAt: F.Timestamp.fromMillis(1) });
  await approve(a, 'OLD5');
  assert.equal(F.state.docs.get('publicReviews/OLD5').serviceId, 'liga_leyenda');
});

test('guessServiceId reconoce los servicios del texto libre antiguo', () => {
  const { guessServiceId } = require('../src/services');
  const cases = { 'Capital del clan': 'capital', 'Subida de Muros': 'murallas', 'Bases VIP nombre': 'bases_vip', 'Base Liga Legendaria': 'liga_leyenda',
    'venta de cuenta th16': 'cuentas', 'Skins y runas': 'items', 'Bot para donar': 'bot_donaciones', 'Clan nivel 20': 'clanes', 'Diseño de base TH12': 'bases_th', '': null, 'Excelente': null };
  for (const [t, id] of Object.entries(cases)) assert.equal(guessServiceId(t), id, t);
});

/* ══════════ Reglas de recompensa adicionales ══════════ */
test('una 4.ª reseña NO genera otro cupón mientras haya uno activo; queda guardada', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  for (const s of ['capital', 'capital', 'items']) await approve(a, (await submit(u, 'u1', s)).reviewId);
  const r4 = await submit(u, 'u1', 'murallas');
  const res = await approve(a, r4.reviewId);
  assert.equal(res.couponCode, null);
  assert.equal(res.rewardQueued, true);
  assert.equal(F.state.docs.get('reviews/' + r4.reviewId).couponId, null, 'sigue disponible para el próximo cupón');
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('coupons/')).length, 1);
});

test('al usar el cupón con solo 2 reseñas guardadas no se emite otro', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  let first = null;
  for (const s of ['capital', 'items', 'clanes']) first = (await approve(a, (await submit(u, 'u1', s)).reviewId)).couponCode || first;
  for (const s of ['items', 'items']) await approve(a, (await submit(u, 'u1', s)).reviewId);
  const red = await fn.redeemCoupon(F.req(a, { code: first }));
  assert.equal(red.nextCoupon, null);
  F.state.docs.delete('rateLimits/review_u1');
  const r = await approve(a, (await submit(u, 'u1', 'capital')).reviewId);
  assert.ok(r.couponCode, 'la 3.ª reseña guardada genera el cupón');
});

test('cuando el cupón activo CADUCA, las reseñas guardadas generan el siguiente', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  let first = null;
  for (const s of ['capital', 'capital', 'capital']) first = (await approve(a, (await submit(u, 'u1', s)).reviewId)).couponCode || first;
  F.state.docs.delete('rateLimits/review_u1');
  for (const s of ['items', 'items', 'items']) await approve(a, (await submit(u, 'u1', s)).reviewId);
  const doc = F.state.docs.get('coupons/' + first);
  F.state.docs.set('coupons/' + first, { ...doc, expiresAt: F.Timestamp.fromMillis(Date.now() - 1000) });
  await fn.expireCoupons();
  assert.equal(F.state.docs.get('coupons/' + first).status, 'expired');
  const coupons = [...F.state.docs.entries()].filter(([p]) => p.startsWith('coupons/')).map(([, d]) => d);
  assert.equal(coupons.length, 2);
  assert.equal(coupons.filter(c => c.status === 'available' && c.issuer === 'system:afterExpire').length, 1);
});

test('aprobaciones simultáneas no generan dos cupones ni cuentan una reseña dos veces', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await submit(u, 'u1', 'capital')).reviewId);
  const res = await Promise.all(ids.map(id => approve(a, id)));
  assert.equal(res.filter(r => r.couponCode).length, 1);
  const c = [...F.state.docs.entries()].filter(([p]) => p.startsWith('coupons/'));
  assert.equal(c.length, 1);
  assert.equal(new Set(c[0][1].sourceReviewIds).size, 3);
  const marked = ids.filter(id => F.state.docs.get('reviews/' + id).couponId);
  assert.equal(marked.length, 3);
});

test('abrir WhatsApp o copiar el código no consume el cupón (solo redeemCoupon lo hace)', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  let code = null;
  for (const s of ['capital', 'capital', 'capital']) code = (await approve(a, (await submit(u, 'u1', s)).reviewId)).couponCode || code;
  // El navegador del cliente no tiene ninguna función para cambiar el cupón: solo puede leerlo.
  await rejectsWith(fn.redeemCoupon(F.req(u, { code })), 'permission-denied');
  assert.equal(F.state.docs.get('coupons/' + code).status, 'available');
});

/* ══════════ Auditoría: casos corregidos ══════════ */
test('si la aprobación falla (rechazada a la vez por otro admin), la copia pública de la prueba se elimina', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true }); const a2 = F.addUser('boss2', { admin: true });
  const r = await submit(u, 'u1', 'capital');
  const proof = F.state.docs.get('reviews/' + r.reviewId).imagePath;
  const [rej, app] = await Promise.allSettled([
    fn.rejectReview(F.req(a2, { reviewId: r.reviewId, reason: 'Prueba no válida' })),
    approve(a, r.reviewId)
  ]);
  assert.equal(rej.status, 'fulfilled');
  assert.equal(app.status, 'rejected');
  assert.equal(F.state.docs.get('reviews/' + r.reviewId).status, 'rejected');
  assert.equal(F.state.files.has(`publicReviews/${r.reviewId}.png`), false, 'no queda imagen pública huérfana');
  assert.ok(F.state.files.has(proof), 'la prueba privada se conserva');
  assert.equal(F.state.docs.has('publicReviews/' + r.reviewId), false);
});

test('dos admins aprueban a la vez: una aprobación gana y la imagen pública se conserva', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true }); const a2 = F.addUser('boss2', { admin: true });
  const r = await submit(u, 'u1', 'capital');
  const res = await Promise.allSettled([approve(a, r.reviewId), approve(a2, r.reviewId)]);
  assert.equal(res.filter(x => x.status === 'fulfilled').length, 1);
  assert.ok(F.state.files.has(`publicReviews/${r.reviewId}.png`));
  assert.ok(F.state.docs.has('publicReviews/' + r.reviewId));
});

test('llamadas sin sesión no escriben nada en Firestore', async () => {
  const before = F.state.docs.size;
  for (let i = 0; i < 20; i++) await rejectsWith(fn.verifyCoupon(F.req(null, { code: 'CS-AAAA-BBBB-CCCC' })), 'unauthenticated');
  assert.equal(F.state.docs.size, before);
});

test('legacy: retirar una reseña antigua publicada no borra su imagen original', async () => {
  const a = F.addUser('boss', { admin: true });
  const url = 'https://firebasestorage.googleapis.com/v0/b/x/o/reviews_images%2Fold.jpg?alt=media';
  F.state.files.set('reviews_images/old.jpg', { buf: Buffer.alloc(2000), meta: { contentType: 'image/jpeg' } });
  putLegacy('OLD9', { name: 'Eva', service: 'Capital', comment: 'Bien', imageUrl: url });
  await approve(a, 'OLD9');
  await fn.rejectReview(F.req(a, { reviewId: 'OLD9', reason: 'Retirada por revisión' }));
  assert.ok(F.state.files.has('reviews_images/old.jpg'), 'la imagen original sigue en Storage');
  assert.equal(F.state.docs.get('reviews/OLD9').imageUrl, url);
  assert.equal(F.state.docs.get('reviews/OLD9').comment, 'Bien');
});

test('legacy: las reseñas antiguas no se aprueban solas al consultarlas ni al aprobar otras', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  putLegacy('OLD10', { name: 'Leo', service: 'Muros', comment: 'Ok' });
  for (const s of ['capital', 'capital', 'capital']) await approve(a, (await submit(u, 'u1', s)).reviewId);
  await fn.verifyCoupon(F.req(a, { code: 'CS-ZZZZ-ZZZZ-ZZZZ' }));
  const d = F.state.docs.get('reviews/OLD10');
  assert.equal(d.status, undefined, 'sigue sin estado (pendiente de revisión)');
  assert.equal(F.state.docs.has('publicReviews/OLD10'), false);
});

test('las 3 reseñas de un cupón deben ser del mismo usuario: reseñas de otros no cuentan', async () => {
  const u1 = F.addUser('u1'); const u2 = F.addUser('u2'); const a = F.addUser('boss', { admin: true });
  await approve(a, (await submit(u1, 'u1', 'capital')).reviewId);
  await approve(a, (await submit(u1, 'u1', 'capital')).reviewId);
  const r = await approve(a, (await submit(u2, 'u2', 'capital')).reviewId);
  assert.equal(r.couponCode, null);
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('coupons/')).length, 0);
});

/* ── Auditoría final: correcciones añadidas ── */

test('la prueba guardada es EXACTAMENTE la imagen validada (mismo hash; sin copia posterior)', async () => {
  const u = F.addUser('u1');
  const r = await submit(u, 'u1', 'capital');
  const doc = F.state.docs.get('reviews/' + r.reviewId);
  const stored = F.state.files.get(doc.imagePath);
  assert.equal(require('../src/logic').sha256(stored.buf), doc.imageHash);
  assert.equal(stored.meta.contentType, 'image/png');
});

test('aprobación simultánea con y sin imagen: nunca queda una copia pública huérfana', async () => {
  for (let i = 0; i < 6; i++) {
    F.reset();
    const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true }); const a2 = F.addUser('boss2', { admin: true });
    const r = await submit(u, 'u1', 'capital');
    const calls = [approve(a, r.reviewId, true), approve(a2, r.reviewId, false)];
    if (i % 2) calls.reverse();
    const res = await Promise.allSettled(calls);
    assert.equal(res.filter(x => x.status === 'fulfilled').length, 1);
    const pub = F.state.docs.get('publicReviews/' + r.reviewId);
    const copy = `publicReviews/${r.reviewId}.png`;
    assert.equal(F.state.files.has(copy), pub.imagePath === copy, 'la copia existe solo si la publicación la usa');
  }
});

test('legacy: el script de migración solo AÑADE campos; no sobrescribe ni aprueba', () => {
  const { legacyAdditions, isLegacyUnreviewed } = require('../../scripts/migrate-legacy-reviews');
  const NOW = 'SERVER_TS';
  const original = { name: 'Ana', service: 'Capital', comment: 'Todo bien', imageUrl: 'https://firebasestorage.googleapis.com/x', ts: 123, uid: 'u-antiguo', createdAt: 99 };
  const frozen = JSON.stringify(original);
  const { additions, kept } = legacyAdditions(original, NOW);
  assert.equal(JSON.stringify(original), frozen, 'el objeto original no se modifica');
  for (const k of Object.keys(original)) assert.ok(!(k in additions), `no se sobrescribe el campo original ${k}`);
  assert.deepEqual(kept.sort(), ['createdAt', 'imageUrl', 'uid'].sort());
  assert.equal(additions.status, 'pending');
  assert.equal(additions.legacy, true);
  assert.equal(additions.rewardEligible, false);
  assert.equal(additions.opinion, 'Todo bien');
  assert.ok(isLegacyUnreviewed({ name: 'x' }));
  assert.ok(isLegacyUnreviewed({ status: null }));
  assert.ok(!isLegacyUnreviewed({ status: 'approved' }));
});

test('legacy: una reseña antigua migrada con uid propio sigue sin contar para cupones', async () => {
  const { legacyAdditions } = require('../../scripts/migrate-legacy-reviews');
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  for (const s of ['capital', 'murallas']) await approve(a, (await submit(u, 'u1', s)).reviewId);
  const orig = { name: 'Leo', service: 'Capital', comment: 'Muy bien', uid: 'u1', ts: F.Timestamp.fromMillis(Date.UTC(2026, 0, 1)) };
  F.state.docs.set('reviews/OLDX', { ...orig, ...legacyAdditions(orig, F.Timestamp.fromMillis(Date.now())).additions });
  const res = await approve(a, 'OLDX');
  assert.equal(res.couponCode, null);
  assert.equal(F.state.docs.get('reviews/OLDX').rewardEligible, false);
  assert.equal(F.state.docs.get('reviews/OLDX').uid, 'u1');
  assert.equal(F.state.docs.get('reviews/OLDX').comment, 'Muy bien');
  assert.equal([...F.state.docs.keys()].filter(k => k.startsWith('coupons/')).length, 0);
});
