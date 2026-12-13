'use strict';
/* Pruebas de la lógica de cupones y reseñas.  Ejecutar:  cd firebase/functions && node --test test/ */
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../src/logic');

const SECRET = 'test-secret-que-tiene-mas-de-32-caracteres-xx';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function makeCoupon(overrides = {}) {
  const createdAtMs = overrides.createdAtMs ?? NOW;
  const expiresAtMs = overrides.expiresAtMs ?? createdAtMs + L.COUPON.VALIDITY_MS;
  const base = {
    code: 'CS-7KQ4-ZP9M-2HXT', uid: 'user1', discountPercent: 10,
    createdAt: createdAtMs, expiresAt: expiresAtMs,
    status: 'available', issuer: 'system:approveReview',
    sourceReviewIds: ['a', 'b', 'c']
  };
  const c = { ...base, ...overrides };
  c.signature = overrides.signature ?? L.signCoupon(SECRET, {
    code: base.code, uid: base.uid, discountPercent: 10, createdAtMs, expiresAtMs
  });
  delete c.createdAtMs; delete c.expiresAtMs;
  return c;
}

const rev = (id, serviceId, t, extra = {}) => ({
  id, uid: 'user1', serviceId, status: 'approved', rewardEligible: true, couponId: null, moderatedAt: t, ...extra
});

/* ── Generación de códigos ── */
test('el código tiene formato CS-XXXX-XXXX-XXXX y alfabeto sin ambiguos', () => {
  for (let i = 0; i < 2000; i++) {
    const c = L.generateCouponCode();
    assert.match(c, /^CS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
  }
});

test('50.000 códigos generados no se repiten', () => {
  const s = new Set();
  for (let i = 0; i < 50000; i++) s.add(L.generateCouponCode());
  assert.equal(s.size, 50000);
});

test('normaliza lo que escribe el admin y rechaza basura', () => {
  assert.equal(L.normalizeCouponCode(' cs-7kq4-zp9m-2hxt '), 'CS-7KQ4-ZP9M-2HXT');
  assert.equal(L.normalizeCouponCode('CS7KQ4ZP9M2HXT'), 'CS-7KQ4-ZP9M-2HXT');
  assert.equal(L.normalizeCouponCode('CS-0000-1111-IIII'), null); // caracteres no permitidos
  assert.equal(L.normalizeCouponCode('DESCUENTO10'), null);
  assert.equal(L.normalizeCouponCode('../coupons/x'), null);
  assert.equal(L.normalizeCouponCode(null), null);
});

/* ── Verificación de cupones ── */
test('cupón válido y disponible', () => {
  const ev = L.evaluateCoupon(makeCoupon(), NOW + DAY, SECRET);
  assert.equal(ev.state, 'valid');
  assert.equal(ev.canRedeem, true);
  assert.equal(ev.official, true);
});

test('código inexistente → not_found', () => {
  const ev = L.evaluateCoupon(null, NOW, SECRET);
  assert.equal(ev.state, 'not_found');
  assert.equal(ev.canRedeem, false);
});

test('cupón caducado se rechaza aunque su estado siga "available" (sin tarea de limpieza)', () => {
  const c = makeCoupon();
  const ev = L.evaluateCoupon(c, NOW + 30 * DAY, SECRET); // justo en el vencimiento
  assert.equal(ev.state, 'expired');
  assert.equal(ev.canRedeem, false);
  assert.equal(L.evaluateCoupon(c, NOW + 30 * DAY - 1, SECRET).state, 'valid');
});

test('cupón utilizado / invalidado / expirado no se puede canjear', () => {
  for (const [status, state] of [['used', 'used'], ['invalidated', 'invalidated'], ['expired', 'expired']]) {
    const ev = L.evaluateCoupon(makeCoupon({ status }), NOW + DAY, SECRET);
    assert.equal(ev.state, state);
    assert.equal(ev.canRedeem, false);
  }
});

test('cambiar el descuento al 50% invalida la firma → tampered', () => {
  const c = makeCoupon();
  c.discountPercent = 50;
  assert.equal(L.evaluateCoupon(c, NOW + DAY, SECRET).state, 'tampered');
});

test('alargar la caducidad (aunque sea 1 día) se detecta → tampered', () => {
  const c = makeCoupon();
  c.expiresAt = c.expiresAt + DAY;
  assert.equal(L.evaluateCoupon(c, NOW + DAY, SECRET).state, 'tampered');
});

test('un cupón firmado con duración > 30 días se rechaza aunque la firma sea correcta', () => {
  const c = makeCoupon({ expiresAtMs: NOW + 31 * DAY });
  const ev = L.evaluateCoupon(c, NOW + DAY, SECRET);
  assert.equal(ev.checks.signatureValid, true);
  assert.equal(ev.state, 'tampered');
});

test('cambiar el dueño del cupón se detecta', () => {
  const c = makeCoupon();
  c.uid = 'atacante';
  assert.equal(L.evaluateCoupon(c, NOW + DAY, SECRET).state, 'tampered');
});

test('documento creado a mano (sin firma del servidor) → tampered', () => {
  const c = makeCoupon({ signature: 'a'.repeat(64) });
  assert.equal(L.evaluateCoupon(c, NOW + DAY, SECRET).state, 'tampered');
  const c2 = makeCoupon(); delete c2.signature;
  assert.equal(L.evaluateCoupon(c2, NOW + DAY, SECRET).state, 'tampered');
});

test('firma con otro secreto → tampered', () => {
  const c = makeCoupon();
  assert.equal(L.evaluateCoupon(c, NOW + DAY, 'otro-secreto-distinto-con-mas-de-32-chars').state, 'tampered');
});

test('signCoupon exige un secreto configurado', () => {
  assert.throws(() => L.signCoupon('', { code: 'x', uid: 'y', discountPercent: 10, createdAtMs: 1, expiresAtMs: 2 }));
  assert.throws(() => L.signCoupon('corto', { code: 'x', uid: 'y', discountPercent: 10, createdAtMs: 1, expiresAtMs: 2 }));
});

/* ── Selección de reseñas para la recompensa ── */
test('3 reseñas aprobadas de 3 servicios diferentes → cupón', () => {
  const sel = L.selectRewardReviews([rev('a', 'capital', 1), rev('b', 'murallas', 2), rev('c', 'items', 3)]);
  assert.deepEqual(sel.map(r => r.id), ['a', 'b', 'c']);
});

test('2 reseñas → sin cupón', () => {
  assert.equal(L.selectRewardReviews([rev('a', 'capital', 1), rev('b', 'murallas', 2)]), null);
});

test('3 reseñas del mismo servicio → se seleccionan las tres para el cupón', () => {
  const sel = L.selectRewardReviews([rev('a', 'capital', 1), rev('b', 'capital', 2), rev('c', 'capital', 3)]);
  assert.ok(sel, 'tres reseñas aprobadas del mismo servicio son suficientes');
  assert.deepEqual(sel.map(r => r.id), ['a', 'b', 'c']);
  assert.ok(sel.every(r => r.serviceId === 'capital'));
});

test('2 de capital + 1 de murallas ya son suficientes; se usan las 3 más antiguas', () => {
  const list = [rev('a', 'capital', 1), rev('b', 'capital', 2), rev('c', 'murallas', 3)];
  assert.deepEqual(L.selectRewardReviews(list).map(r => r.id), ['a', 'b', 'c']);
  // Una 4.ª reseña más reciente no cambia la selección: se usan las 3 más antiguas
  assert.deepEqual(L.selectRewardReviews([...list, rev('d', 'items', 4)]).map(r => r.id), ['a', 'b', 'c']);
});

test('pendientes, rechazadas, ya usadas, no elegibles y legacy no cuentan', () => {
  const list = [
    rev('a', 'capital', 1),
    rev('b', 'murallas', 2, { status: 'pending' }),
    rev('c', 'items', 3, { status: 'rejected' }),
    rev('d', 'clanes', 4, { couponId: 'CS-AAAA-BBBB-CCCC' }),
    rev('e', 'cuentas', 5, { rewardEligible: false }),
    rev('f', 'bases_th', 6, { legacy: true }),
    rev('g', 'servicio_inventado', 7)
  ];
  assert.equal(L.selectRewardReviews(list), null);
});

test('la misma reseña repetida (mismo id) solo cuenta una vez', () => {
  assert.equal(L.selectRewardReviews([rev('a', 'capital', 1), rev('a', 'murallas', 2), rev('a', 'items', 3)]), null);
});

test('reseñas de usuarios distintos no se mezclan', () => {
  assert.throws(() => L.selectRewardReviews([rev('a', 'capital', 1), rev('b', 'murallas', 2, { uid: 'otro' }), rev('c', 'items', 3)]));
});

/* ── Validación de reseñas ── */
const goodReview = {
  authorName: 'ClasherPro', serviceId: 'murallas',
  serviceDescription: 'Subieron 50 muros a nivel máximo.',
  opinion: 'Rápido y muy profesional, recomendado.',
  uploadPath: 'reviewUploads/uid123/abcdef1234567890.jpg'
};

test('reseña completa es válida', () => {
  const r = L.validateReviewInput(goodReview, 'uid123');
  assert.equal(r.ok, true, r.errors.join());
});

test('reseña sin imagen → error', () => {
  const r = L.validateReviewInput({ ...goodReview, uploadPath: '' }, 'uid123');
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /imagen/i.test(e)));
});

test('reseña con campos vacíos → error por cada campo', () => {
  const r = L.validateReviewInput({ uploadPath: goodReview.uploadPath }, 'uid123');
  assert.equal(r.ok, false);
  assert.ok(r.errors.length >= 4);
});

test('no se puede usar la imagen subida por otro usuario', () => {
  const r = L.validateReviewInput(goodReview, 'otroUid');
  assert.equal(r.ok, false);
});

test('ruta de imagen con traversal se rechaza', () => {
  const r = L.validateReviewInput({ ...goodReview, uploadPath: 'reviewUploads/uid123/../x/abcdefgh.jpg' }, 'uid123');
  assert.equal(r.ok, false);
});

test('servicio inexistente se rechaza', () => {
  assert.equal(L.validateReviewInput({ ...goodReview, serviceId: 'gemas_gratis' }, 'uid123').ok, false);
});

/* ── Detección real del tipo de imagen ── */
test('detecta imágenes por sus bytes, no por la extensión', () => {
  assert.equal(L.detectImageType(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0])).ext, 'jpg');
  assert.equal(L.detectImageType(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0])).ext, 'png');
  assert.equal(L.detectImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'binary')).ext, 'webp');
  assert.equal(L.detectImageType(Buffer.from('GIF89a......', 'ascii')).ext, 'gif');
  assert.equal(L.detectImageType(Buffer.from('<html><script>alert(1)</script>')), null);
});

test('la huella de texto detecta opiniones copiadas con pequeños cambios', () => {
  assert.equal(L.textFingerprint('¡Excelente servicio!'), L.textFingerprint('excelente   SERVICIO'));
  assert.notEqual(L.textFingerprint('Excelente servicio'), L.textFingerprint('Servicio malo'));
});
