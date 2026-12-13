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

/* ══════════════ Eliminar reseñas (deleteReview) ══════════════ */
const expectedOf = (id) => {
  const d = F.state.docs.get('reviews/' + id) || {};
  return { uid: d.uid ?? null, status: d.status ?? null, couponId: d.couponId ?? null };
};
const del = (tok, reviewId, extra = {}) => fn.deleteReview(F.req(tok, { reviewId, reason: 'Reseña de prueba', expected: expectedOf(reviewId), ...extra }));
const docsUnder = (prefix) => Object.fromEntries([...F.state.docs.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, JSON.stringify(v)]));
const coupons = () => [...F.state.docs.entries()].filter(([k]) => k.startsWith('coupons/'));
const resetRate = (uid) => F.state.docs.delete('rateLimits/review_' + uid); // límite de 5 reseñas/día (escenarios largos)
const logsOf = (action) => [...F.state.docs.entries()].filter(([k, d]) => k.startsWith('adminLogs/') && d.action === action).map(([, d]) => d);

/** Usuario con 3 reseñas aprobadas → cupón generado. */
async function userWithCoupon(adminTok, uid) {
  const u = F.addUser(uid);
  const ids = [];
  let code = null;
  for (const s of ['capital', 'murallas', 'items']) {
    const r = await submit(u, uid, s);
    ids.push(r.reviewId);
    code = (await approve(adminTok, r.reviewId)).couponCode || code;
  }
  assert.ok(code, 'se generó el cupón');
  return { tok: u, ids, code };
}

test('eliminar: un usuario normal (ni un token forjado, ni sin sesión) no puede eliminar reseñas', async () => {
  const u = F.addUser('u1');
  const r = await submit(u, 'u1', 'capital');
  await rejectsWith(del(u, r.reviewId), 'permission-denied');
  await rejectsWith(fn.deleteReview(F.forgedReq('u1', { reviewId: r.reviewId, reason: 'xxx', expected: expectedOf(r.reviewId) })), 'unauthenticated');
  await rejectsWith(fn.deleteReview(F.req(null, { reviewId: r.reviewId, reason: 'xxx', expected: {} })), 'unauthenticated');
  assert.ok(F.state.docs.has('reviews/' + r.reviewId), 'la reseña sigue intacta');
  assert.ok(F.state.files.has(F.state.docs.get('reviews/' + r.reviewId).imagePath));
  assert.equal(logsOf('review.delete').length, 0);
  assert.ok([...F.state.docs.values()].some(d => d.type === 'unauthorized_admin_call' && d.details && d.details.action === 'deleteReview'));
});

test('eliminar: solo admin:true exacto y vigente — claim "true" (texto) o permisos revocados no sirven', async () => {
  const u = F.addUser('u1');
  const r = await submit(u, 'u1', 'capital');
  const fake = F.addUser('mallory');
  F.state.users.get('mallory').customClaims = { admin: 'true' };
  await rejectsWith(del(fake, r.reviewId), 'permission-denied');
  const ex = F.addUser('exadmin', { admin: true });
  F.state.users.get('exadmin').revokedAt = Date.now() + 1000;   // se le retiró el permiso y se revocaron sus tokens
  await rejectsWith(del(ex, r.reviewId), 'unauthenticated');
  const off = F.addUser('off', { admin: true });
  F.state.users.get('off').disabled = true;                      // cuenta de admin deshabilitada
  await rejectsWith(del(off, r.reviewId), 'unauthenticated');
  assert.ok(F.state.docs.has('reviews/' + r.reviewId));
  assert.equal(F.state.docs.has('deletedReviews/' + r.reviewId), false);
  assert.equal(logsOf('review.delete').length, 0);
});

test('eliminar: un administrador elimina una reseña pendiente (documento, imagen y registro mínimo)', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r = await submit(u, 'u1', 'capital');
  const proof = F.state.docs.get('reviews/' + r.reviewId).imagePath;
  const res = await del(a, r.reviewId);
  assert.equal(res.ok, true);
  assert.equal(res.previousStatus, 'pending');
  assert.equal(F.state.docs.has('reviews/' + r.reviewId), false);
  assert.equal(F.state.files.has(proof), false, 'se borra la prueba privada');
  const tomb = F.state.docs.get('deletedReviews/' + r.reviewId);
  assert.equal(tomb.uid, 'u1');
  assert.equal(tomb.previousStatus, 'pending');
  assert.equal(tomb.storageCleanup, 'done');
  assert.equal(tomb.opinion, undefined, 'el registro no guarda el texto de la reseña');
  for (const k of ['userEmail', 'opinion', 'serviceDescription', 'imagePath', 'imageUrl']) {
    assert.ok(!(k in tomb), `el registro mínimo no guarda ${k}`);
  }
  assert.ok(!JSON.stringify(tomb).includes('u1@test.com'), 'no guarda el correo del cliente');
});

test('eliminar: se elimina la copia pública (documento e imagen) de una reseña aprobada', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r = await submit(u, 'u1', 'capital');
  await approve(a, r.reviewId);
  const pubImg = F.state.docs.get('publicReviews/' + r.reviewId).imagePath;
  assert.ok(F.state.files.has(pubImg));
  await del(a, r.reviewId);
  assert.equal(F.state.docs.has('publicReviews/' + r.reviewId), false, 'ya no es visible públicamente');
  assert.equal(F.state.files.has(pubImg), false, 'sin imagen pública huérfana');
  assert.equal([...F.state.files.keys()].filter(k => k.includes(r.reviewId)).length, 0);
  assert.equal(F.state.docs.get('deletedReviews/' + r.reviewId).wasPublic, true);
});

test('eliminar: imágenes — copia huérfana, reseñas antiguas e imágenes de otros', async () => {
  const u = F.addUser('u1'); const u2 = F.addUser('u2'); const a = F.addUser('boss', { admin: true });
  // Aprobada SIN publicar imagen, pero con una copia pública huérfana de una aprobación interrumpida
  const r = await submit(u, 'u1', 'capital');
  await approve(a, r.reviewId, false);
  const orphan = `publicReviews/${r.reviewId}.png`;
  F.putImage(orphan);
  const other = await submit(u2, 'u2', 'capital');
  const otherProof = F.state.docs.get('reviews/' + other.reviewId).imagePath;
  await del(a, r.reviewId);
  assert.equal(F.state.files.has(orphan), false, 'se borra la copia huérfana');
  assert.ok(F.state.files.has(otherProof), 'no se toca la imagen de otra reseña');

  // Reseñas antiguas: se borra su imagen original solo si nadie más la usa
  const url = (p) => `https://firebasestorage.googleapis.com/v0/b/demo/o/${encodeURIComponent(p)}?alt=media`;
  F.putImage('reviews_images/a.png'); F.putImage('reviews_images/shared.png');
  F.state.docs.set('reviews/OLD1', { name: 'Eva', service: 'Capital', comment: 'Bien', imageUrl: url('reviews_images/a.png'), ts: 1 });
  F.state.docs.set('reviews/OLD2', { name: 'Leo', service: 'Capital', comment: 'Bien', imageUrl: url('reviews_images/shared.png'), ts: 2 });
  F.state.docs.set('reviews/OLD3', { name: 'Ana', service: 'Capital', comment: 'Bien', imageUrl: url('reviews_images/shared.png'), ts: 3 });
  F.state.docs.set('reviews/OLD4', { name: 'Mal', service: 'Capital', comment: 'x', imageUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/reviewProofs%2Fu2%2Fsecreto.png?alt=media', ts: 4 });
  F.putImage('reviewProofs/u2/secreto.png');
  await del(a, 'OLD1');
  await del(a, 'OLD2');
  await del(a, 'OLD4');
  assert.equal(F.state.files.has('reviews_images/a.png'), false);
  assert.ok(F.state.files.has('reviews_images/shared.png'), 'la usa otra reseña: se conserva');
  assert.ok(F.state.files.has('reviewProofs/u2/secreto.png'), 'una URL antigua no puede borrar archivos fuera de reviews_images/');
  assert.equal(F.state.docs.get('deletedReviews/OLD1').previousStatus, 'legacy_unreviewed');
});

test('eliminar: una reseña eliminada deja de contar para recompensas futuras', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r1 = await submit(u, 'u1', 'capital'); await approve(a, r1.reviewId);
  const r2 = await submit(u, 'u1', 'murallas'); await approve(a, r2.reviewId);
  await del(a, r1.reviewId);
  const r3 = await submit(u, 'u1', 'items');
  const res3 = await approve(a, r3.reviewId);
  assert.equal(res3.couponCode, null, 'solo quedan 2 válidas: no hay cupón');
  assert.equal(coupons().length, 0);
  const r4 = await submit(u, 'u1', 'capital');
  const res4 = await approve(a, r4.reviewId);
  assert.ok(res4.couponCode);
  assert.deepEqual(F.state.docs.get('coupons/' + res4.couponCode).sourceReviewIds.sort(), [r2.reviewId, r3.reviewId, r4.reviewId].sort());
  // Reenviar la MISMA imagen de una reseña eliminada no vuelve a contar
  resetRate('u1');
  const r5 = await submit(u, 'u1', 'murallas'); await approve(a, r5.reviewId);
  const buf = F.state.files.get(F.state.docs.get('reviews/' + r5.reviewId).imagePath).buf;
  await del(a, r5.reviewId);
  F.state.files.set('reviewUploads/u1/reenvio0001.png', { buf, meta: { contentType: 'image/png' } });
  const again = await fn.submitReview(F.req(u, { authorName: 'Cliente', serviceId: 'murallas', serviceDescription: 'Descripción del servicio', opinion: 'Otra opinión distinta y larga', uploadPath: 'reviewUploads/u1/reenvio0001.png' }));
  assert.equal(F.state.docs.get('reviews/' + again.reviewId).flags.duplicateImageOf, r5.reviewId);
  assert.equal((await approve(a, again.reviewId)).rewardEligible, false);
});

test('eliminar: el cupón invalidado asociado se conserva intacto como historial', async () => {
  const a = F.addUser('boss', { admin: true });
  const { ids, code } = await userWithCoupon(a, 'prueba');
  await fn.invalidateCoupon(F.req(a, { code, reason: 'Cupón de prueba' }));
  const before = JSON.stringify(F.state.docs.get('coupons/' + code));
  const eventsBefore = docsUnder('couponEvents/');
  const pubFiles = ids.map(id => F.state.docs.get('publicReviews/' + id).imagePath);
  const proofFiles = ids.map(id => F.state.docs.get('reviews/' + id).imagePath);
  for (const f of [...pubFiles, ...proofFiles]) assert.ok(F.state.files.has(f));
  for (const id of ids) {
    const res = await del(a, id);
    assert.equal(res.couponId, code);
    assert.equal(res.couponStatus, 'invalidated');
  }
  assert.equal(JSON.stringify(F.state.docs.get('coupons/' + code)), before, 'el cupón no cambia');
  assert.deepEqual(F.state.docs.get('coupons/' + code).sourceReviewIds.sort(), [...ids].sort());
  for (const id of ids) {
    assert.equal(F.state.docs.has('reviews/' + id), false);
    assert.equal(F.state.docs.get('deletedReviews/' + id).couponId, code, 'la referencia del cupón sigue resolviéndose');
  }
  const evs = [...F.state.docs.values()].filter(d => d.code === code && d.type === 'source_review_deleted');
  assert.equal(evs.length, 3);
  for (const [k, v] of Object.entries(eventsBefore)) assert.equal(JSON.stringify(F.state.docs.get(k)), v, 'el historial anterior no cambia');
  for (const id of ids) assert.equal(F.state.docs.has('publicReviews/' + id), false, 'publicación eliminada');
  for (const f of [...pubFiles, ...proofFiles]) assert.equal(F.state.files.has(f), false, 'imagen eliminada: ' + f);
  assert.equal([...F.state.files.keys()].filter(k => k.includes('/prueba/') || k.startsWith('publicReviews/')).length, 0, 'sin imágenes huérfanas');
  assert.equal(coupons().length, 1, 'ni se borra el cupón ni se crea otro');
  for (const id of ids) assert.equal(F.state.docs.get('deletedReviews/' + id).storageCleanup, 'done');
  assert.ok(F.state.users.has('prueba'), 'la cuenta no se elimina');
});

test('eliminar: si el cupón asociado sigue ACTIVO se rechaza y no cambia nada', async () => {
  const a = F.addUser('boss', { admin: true });
  const { ids, code } = await userWithCoupon(a, 'u1');
  const snapshot = JSON.stringify([...F.state.docs.entries()]);
  await rejectsWith(del(a, ids[0]), 'failed-precondition');
  assert.equal(JSON.stringify([...F.state.docs.entries()]), snapshot);
  assert.equal(F.state.docs.get('coupons/' + code).status, 'available');
});

test('eliminar: no se modifican recompensas, reseñas ni cupones de otros usuarios', async () => {
  const a = F.addUser('boss', { admin: true });
  const real = await userWithCoupon(a, 'real');
  const realExtra = await submit(real.tok, 'real', 'capital'); await approve(a, realExtra.reviewId); // guardada para la siguiente
  const test1 = await userWithCoupon(a, 'prueba');
  await fn.invalidateCoupon(F.req(a, { code: test1.code, reason: 'Cupón de prueba' }));
  const realDocs = () => JSON.stringify([
    ...Object.entries(docsUnder('coupons/')).filter(([k]) => k !== 'coupons/' + test1.code),
    ...Object.entries(docsUnder('reviews/')).filter(([, v]) => JSON.parse(v).uid === 'real'),
    ...Object.entries(docsUnder('publicReviews/')).filter(([k]) => [...real.ids, realExtra.reviewId].some(id => k.endsWith(id)))
  ]);
  const before = realDocs();
  const realFiles = [...F.state.files.keys()].filter(k => k.includes('/real/') || [...real.ids, realExtra.reviewId].some(id => k.includes(id)));
  for (const id of test1.ids) await del(a, id);
  assert.equal(realDocs(), before);
  for (const f of realFiles) assert.ok(F.state.files.has(f), 'se conserva ' + f);
});

test('eliminar: reseñas inexistentes, ya eliminadas, id no válido o estado distinto del mostrado', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  await rejectsWith(fn.deleteReview(F.req(a, { reviewId: 'NOEXISTE', reason: 'xxx', expected: {} })), 'not-found');
  await rejectsWith(fn.deleteReview(F.req(a, { reviewId: '../coupons/x', reason: 'xxx', expected: {} })), 'invalid-argument');
  const r = await submit(u, 'u1', 'capital');
  await rejectsWith(fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: '', expected: expectedOf(r.reviewId) })), 'invalid-argument');
  await rejectsWith(fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'xxx' })), 'invalid-argument');
  // El administrador veía la reseña pendiente, pero entretanto se aprobó → no se elimina
  const stale = expectedOf(r.reviewId);
  await approve(a, r.reviewId);
  await rejectsWith(fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'xxx', expected: stale })), 'failed-precondition');
  assert.ok(F.state.docs.has('reviews/' + r.reviewId));
  // Doble pulsación / dos administradores a la vez: solo una eliminación
  const exp = expectedOf(r.reviewId);
  const res = await Promise.allSettled([
    fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'uno', expected: exp })),
    fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'dos', expected: exp }))
  ]);
  assert.equal(res.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(res.find(x => x.status === 'rejected').reason.code, 'not-found');
  assert.equal(logsOf('review.delete').length, 1);
  await rejectsWith(del(a, r.reviewId), 'not-found');
});

test('eliminar: la operación queda registrada en adminLogs (admin, reseña, fecha y motivo)', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true, email: 'jefe@test.com' });
  const r = await submit(u, 'u1', 'capital');
  await fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'Contenido inadecuado', expected: expectedOf(r.reviewId) }));
  const [log] = logsOf('review.delete');
  assert.equal(log.adminUid, 'boss');
  assert.equal(log.adminEmail, 'jefe@test.com');
  assert.equal(log.target, r.reviewId);
  assert.ok(log.at && log.at.toMillis() > 0);
  assert.equal(log.details.reason, 'Contenido inadecuado');
  assert.equal(log.details.previousStatus, 'pending');
  const tomb = F.state.docs.get('deletedReviews/' + r.reviewId);
  assert.equal(tomb.deletedBy, 'boss');
  assert.equal(tomb.reason, 'Contenido inadecuado');
});

test('eliminar: no se genera ningún cupón nuevo aunque queden reseñas guardadas', async () => {
  const a = F.addUser('boss', { admin: true });
  const { tok, ids, code } = await userWithCoupon(a, 'u1');
  // Con el cupón activo, 3 reseñas más quedan guardadas para la siguiente recompensa
  resetRate('u1');
  for (const s of ['capital', 'murallas', 'items']) {
    const res = await approve(a, (await submit(tok, 'u1', s)).reviewId);
    assert.equal(res.couponCode, null);
  }
  await fn.invalidateCoupon(F.req(a, { code, reason: 'Cupón de prueba' }));
  const nBefore = coupons().length;
  for (const id of ids) await del(a, id);
  assert.equal(coupons().length, nBefore, 'eliminar no emite cupones');
  assert.equal([...F.state.docs.values()].filter(d => d.type === 'created').length, 1);
});

test('eliminar mientras otro admin aprueba la misma reseña: sin publicación ni imagen huérfana', async () => {
  for (let i = 0; i < 4; i++) {
    F.reset();
    const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
    const r = await submit(u, 'u1', 'capital');
    const exp = expectedOf(r.reviewId);
    const calls = [approve(a, r.reviewId), fn.deleteReview(F.req(a, { reviewId: r.reviewId, reason: 'xxx', expected: exp }))];
    if (i % 2) calls.reverse();
    await Promise.allSettled(calls);
    if (!F.state.docs.has('reviews/' + r.reviewId)) {
      assert.equal(F.state.docs.has('publicReviews/' + r.reviewId), false);
      assert.equal([...F.state.files.keys()].filter(k => k.includes(r.reviewId)).length, 0);
    }
  }
});

/* ══════════════ deleteReview: errores del servidor y de Storage ══════════════ */
const fbLogger = require('firebase-functions/logger');   // el registrador del simulador
function captureErrors() {
  const orig = fbLogger.error; const lines = [];
  fbLogger.error = (...a) => lines.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  return { lines, restore: () => { fbLogger.error = orig; } };
}
const allState = () => JSON.stringify([[...F.state.docs.entries()].sort(), [...F.state.files.keys()].sort()]);

test('deleteReview: un error inesperado ANTES de confirmar no se convierte en un «internal» opaco y no modifica nada', async () => {
  const a = F.addUser('boss', { admin: true });
  const { ids, code } = await userWithCoupon(a, 'prueba');
  await fn.invalidateCoupon(F.req(a, { code, reason: 'Cupón de prueba' }));
  const L = require('../src/logic');
  const orig = L.hasActiveCoupon;
  L.hasActiveCoupon = () => { throw new TypeError('fallo interno simulado: dato inesperado'); };
  const log = captureErrors();
  const before = allState();
  try {
    await assert.rejects(del(a, ids[0]), e => {
      assert.equal(e.code, 'internal');
      assert.match(e.message, /No se ha modificado nada/);
      assert.ok(!/simulado|TypeError|stack/.test(e.message), 'sin detalles técnicos para el usuario');
      return true;
    });
  } finally { L.hasActiveCoupon = orig; log.restore(); }
  assert.equal(allState(), before, 'ni Firestore ni Storage cambian');
  assert.ok(log.lines.some(l => l.includes('deleteReview') && l.includes('fallo interno simulado') && l.includes(ids[0])), 'el detalle queda en los logs del servidor');
});

test('deleteReview: si Storage falla DESPUÉS de confirmar, la eliminación se completa, el historial se conserva y queda anotado', async () => {
  const a = F.addUser('boss', { admin: true });
  const { ids, code } = await userWithCoupon(a, 'prueba');
  await fn.invalidateCoupon(F.req(a, { code, reason: 'Cupón de prueba' }));
  const couponBefore = JSON.stringify(F.state.docs.get('coupons/' + code));
  const eventsBefore = docsUnder('couponEvents/');
  const proof = F.state.docs.get('reviews/' + ids[0]).imagePath;
  const pubImg = F.state.docs.get('publicReviews/' + ids[0]).imagePath;
  F.state.failStorage.delete.add(proof);                    // p. ej. falta permiso de borrado en ese archivo
  const log = captureErrors();
  let res;
  try { res = await del(a, ids[0]); } finally { log.restore(); }
  assert.equal(res.ok, true);
  assert.equal(res.filesFailed, 1);
  assert.equal(F.state.docs.has('reviews/' + ids[0]), false);
  assert.equal(F.state.docs.has('publicReviews/' + ids[0]), false, 'la publicación no queda visible');
  assert.equal(F.state.files.has(pubImg), false, 'la copia pública sí se borró');
  const tomb = F.state.docs.get('deletedReviews/' + ids[0]);
  assert.equal(tomb.storageCleanup, 'partial');
  assert.deepEqual(tomb.filesFailed, [proof], 'queda anotado qué archivo falta por borrar');
  assert.equal(tomb.couponStatusAtDeletion, 'invalidated');
  assert.equal(JSON.stringify(F.state.docs.get('coupons/' + code)), couponBefore, 'el cupón invalidado no cambia');
  for (const [k, v] of Object.entries(eventsBefore)) assert.equal(JSON.stringify(F.state.docs.get(k)), v, 'historial intacto');
  assert.equal(logsOf('review.delete').length, 1);
  assert.ok(log.lines.some(l => l.includes(proof)), 'el fallo de Storage queda en los logs');
  assert.equal(coupons().length, 1, 'ningún cupón nuevo');
});

test('deleteReview: Storage totalmente inaccesible tras confirmar → la operación termina sin «internal» y todo queda anotado', async () => {
  const u = F.addUser('u1'); const a = F.addUser('boss', { admin: true });
  const r = await submit(u, 'u1', 'capital'); await approve(a, r.reviewId);
  F.state.failStorage.all = true;
  const log = captureErrors();
  let res;
  try { res = await del(a, r.reviewId); } finally { log.restore(); F.state.failStorage.all = false; }
  assert.equal(res.ok, true);
  assert.ok(res.filesFailed >= 2);
  const tomb = F.state.docs.get('deletedReviews/' + r.reviewId);
  assert.equal(tomb.storageCleanup, 'partial');
  assert.equal(F.state.docs.has('reviews/' + r.reviewId), false);
  assert.equal(F.state.docs.has('publicReviews/' + r.reviewId), false);
});

test('deleteReview: imágenes inexistentes y rutas antiguas o ajenas no provocan errores ni borran otros archivos', async () => {
  const a = F.addUser('boss', { admin: true });
  F.putImage('reviews_images/otra.png'); F.putImage('reviewProofs/u2/ajena.png'); F.putImage('img/logo.png');
  const filesBefore = [...F.state.files.keys()].sort();
  const cases = {
    // reseña nueva cuya imagen ya no existe en Storage
    NOIMG: { uid: 'u1', status: 'pending', couponId: null, imagePath: 'reviewProofs/u1/NOIMG.png', imageHash: 'h1', opinionHash: 'o1', authorName: 'A', serviceId: 'capital', serviceName: 'Capital', opinion: 'x' },
    // reseña aprobada sin publicación ni imágenes
    APPNOPUB: { uid: 'u1', status: 'approved', couponId: null, rewardEligible: true, imagePath: null, imageHash: 'h2', authorName: 'B', serviceId: 'capital', opinion: 'y' },
    // antiguas: imagen original inexistente, de otro bucket, de otro dominio, URL mal formada, ruta fuera de reviews_images/
    L1: { name: 'C', service: 'Capital', comment: 'z', imageUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/reviews_images%2Fborrada.png?alt=media', ts: 1 },
    L2: { name: 'D', service: 'Capital', comment: 'z', imageUrl: 'https://firebasestorage.googleapis.com/v0/b/otro-proyecto/o/reviews_images%2Fotra.png?alt=media', ts: 2 },
    L3: { name: 'E', service: 'Capital', comment: 'z', imageUrl: 'https://ejemplo.com/reviews_images/otra.png', ts: 3 },
    L4: { name: 'F', service: 'Capital', comment: 'z', imageUrl: 'no es una url %%%', ts: 4 },
    L5: { name: 'G', service: 'Capital', comment: 'z', imageUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/img%2Flogo.png?alt=media', ts: 5 },
    L6: { name: 'H', service: 'Capital', comment: 'z', imageUrl: 'https://firebasestorage.googleapis.com/v0/b/demo/o/reviews_images%2F..%2FreviewProofs%2Fu2%2Fajena.png?alt=media', ts: 6 },
    L7: { name: 'I', service: 'Capital', comment: 'z', imageUrl: 42, ts: 7 }
  };
  for (const [id, d] of Object.entries(cases)) F.state.docs.set('reviews/' + id, d);
  for (const id of Object.keys(cases)) {
    const res = await del(a, id);
    assert.equal(res.ok, true, id);
    assert.equal(res.filesFailed, 0, id);
    assert.equal(F.state.docs.get('deletedReviews/' + id).storageCleanup, 'done', id);
    assert.equal(F.state.docs.has('reviews/' + id), false, id);
  }
  assert.deepEqual([...F.state.files.keys()].sort(), filesBefore, 'no se borró ningún archivo ajeno');
});
