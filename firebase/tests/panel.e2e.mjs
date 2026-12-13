/**
 * PRUEBA DE EXTREMO A EXTREMO del panel de administración (navegador real + emuladores).
 *
 * Abre la web REAL del repositorio (index.html + js/ + css/) en Chromium, conectada a los
 * emuladores de Firebase (proyecto de prueba demo-clash: nunca toca producción), con la
 * caché HTTP del navegador ACTIVA y las mismas cabeceras que sirve el dominio de producción
 * (JS/CSS con max-age=14400). Comprueba el botón «Eliminar reseña» y la caché de versiones.
 *
 * Requisitos: Java 11+, Chromium de Playwright, `npm install` en firebase/functions y en firebase/tests.
 * Ejecución (desde la carpeta firebase/):
 *   npx --prefix tests firebase emulators:exec --only auth,firestore,functions,storage \
 *     --project demo-clash "node --test tests/panel.e2e.mjs"
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { computeVersion, stamp } from '../../tools/version-assets.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SITE = join(HERE, '..', '..');
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const FB_WEB = dirname(require.resolve('firebase-web/package.json'));          // SDK web 10.12.2 (el mismo que carga la web)
const adminRequire = createRequire(join(HERE, '..', 'functions', 'index.js'));  // firebase-admin de las Cloud Functions

process.env.FIRESTORE_EMULATOR_HOST ||= '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST ||= '127.0.0.1:9099';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= '127.0.0.1:9199';
const { initializeApp } = adminRequire('firebase-admin/app');
const { getFirestore, Timestamp } = adminRequire('firebase-admin/firestore');
const { getAuth } = adminRequire('firebase-admin/auth');
const { getStorage } = adminRequire('firebase-admin/storage');
initializeApp({ projectId: 'demo-clash', storageBucket: 'demo-clash.appspot.com' });
const db = getFirestore(), auth = getAuth(), bucket = getStorage().bucket();

const PASS = 'clave-prueba-123';
const CODE = 'CS-ABCD-EFGH-JKMN';
const GS = 'https://www.gstatic.com/firebasejs/10.12.2/';

/* ── Servidor estático con cabeceras como las de producción ── */
function startServer(initialRoot) {
  const state = { root: initialRoot, adminRequests: [] };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
  const server = http.createServer((req, rsp) => {
    const url = new URL(req.url, 'http://x');
    let p = decodeURIComponent(url.pathname); if (p.endsWith('/')) p += 'index.html';
    const f = p.startsWith('/__fb/') ? join(FB_WEB, basename(p)) : join(state.root, p);
    if (!f.startsWith(state.root) && !f.startsWith(FB_WEB) || !existsSync(f)) { rsp.writeHead(404); return rsp.end(); }
    if (p === '/js/admin.js') state.adminRequests.push(req.url);
    let body = readFileSync(f);
    if (extname(f) === '.js') {
      let s = body.toString('utf8');
      if (p === '/js/firebase.js') s = toEmulators(s);       // solo en la prueba: el archivo del repositorio no cambia
      body = s.split(GS).join('/__fb/');                      // SDK servido localmente (mismos archivos que el CDN)
    }
    const ext = extname(f);
    const cc = ext === '.html' ? 'public, max-age=0, must-revalidate' : 'public, max-age=14400, must-revalidate';
    rsp.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': cc });
    rsp.end(body);
  });
  return new Promise(res => server.listen(0, '127.0.0.1', () => res({ server, state, base: `http://127.0.0.1:${server.address().port}` })));
}
function toEmulators(src) {
  const vMatch = /firebase-app\.js/.test(src);
  assert.ok(vMatch, 'firebase.js debe importar el SDK');
  return src
    .replace('projectId: "pangea-clasharch"', 'projectId: "demo-clash"')
    .replace('storageBucket: "pangea-clasharch.firebasestorage.app"', 'storageBucket: "demo-clash.appspot.com"') + `
import { connectAuthEmulator as __cA } from "${GS}firebase-auth.js";
import { connectFirestoreEmulator as __cF } from "${GS}firebase-firestore.js";
import { connectStorageEmulator as __cS } from "${GS}firebase-storage.js";
import { connectFunctionsEmulator as __cFn } from "${GS}firebase-functions.js";
__cA(auth, "http://127.0.0.1:9099", { disableWarnings: true }); __cF(db, "127.0.0.1", 8080); __cS(storage, "127.0.0.1", 9199); __cFn(functions, "127.0.0.1", 5001);`;
}

/* ── Datos de prueba (en el emulador) ── */
const PNG = Buffer.alloc(2048, 7); PNG.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const T = (d) => Timestamp.fromMillis(Date.UTC(2026, 11, d, 12));
async function seed() {
  const mk = async (uid, admin) => {
    await auth.createUser({ uid, email: uid + '@test.com', password: PASS, displayName: uid });
    if (admin) await auth.setCustomUserClaims(uid, { admin: true });
    await db.doc('users/' + uid).set({ displayName: uid, createdAt: T(1), updatedAt: T(1) });
  };
  await mk('boss', true); await mk('prueba'); await mk('cliente');
  const review = async (id, uid, status, extra = {}) => {
    const imagePath = `reviewProofs/${uid}/${id}.png`;
    await bucket.file(imagePath).save(PNG, { contentType: 'image/png' });
    await db.doc('reviews/' + id).set({ uid, userEmail: uid + '@test.com', authorName: 'Autor ' + id, serviceId: 'capital', serviceName: 'Capital', serviceDescription: 'Mejora de capital', opinion: `Opinión de ${id}`, imagePath, imageHash: 'h-' + id, opinionHash: 'o-' + id, imageContentType: 'image/png', status, flags: {}, flagged: false, rewardEligible: status === 'approved', couponId: null, legacy: false, createdAt: T(2), updatedAt: T(3), ...extra });
    if (status === 'approved') {
      await bucket.file(`publicReviews/${id}.png`).save(PNG, { contentType: 'image/png' });
      await db.doc('publicReviews/' + id).set({ authorName: 'Autor ' + id, avatarUrl: null, serviceId: 'capital', serviceName: 'Capital', serviceDescription: '', opinion: `Opinión de ${id}`, imagePath: `publicReviews/${id}.png`, imageUrl: null, legacy: false, createdAt: T(2), approvedAt: T(3) });
    }
  };
  // Cuenta de prueba: 3 reseñas aprobadas que generaron un cupón YA INVALIDADO
  for (const id of ['P1', 'P2', 'P3']) await review(id, 'prueba', 'approved', { couponId: CODE, rewardedAt: T(3) });
  await db.doc('coupons/' + CODE).set({ code: CODE, uid: 'prueba', ownerName: 'prueba', ownerEmail: 'prueba@test.com', discountPercent: 10, validityDays: 30, appliesTo: 'next_purchase', singleUse: true, status: 'invalidated', issuer: 'system:approveReview', signatureVersion: 1, signature: 'x', sourceReviewIds: ['P1', 'P2', 'P3'], sourceServiceIds: ['capital', 'capital', 'capital'], createdAt: T(3), expiresAt: T(33), usedAt: null, usedBy: null, usedByEmail: null, usedNote: null, invalidatedAt: T(4), invalidatedBy: 'boss', invalidatedByEmail: 'boss@test.com', invalidationReason: 'Cupón de prueba' });
  await db.doc('couponEvents/E1').set({ code: CODE, type: 'created', details: {}, byUid: 'system', byEmail: null, at: T(3) });
  await db.doc('couponEvents/E2').set({ code: CODE, type: 'invalidated', details: { reason: 'Cupón de prueba' }, byUid: 'boss', byEmail: 'boss@test.com', at: T(4) });
  // Otro cliente: publicada, pendiente y rechazada; y una reseña antigua sin estado
  await review('C1', 'cliente', 'approved');
  await review('C2', 'cliente', 'pending');
  await review('C3', 'cliente', 'rejected', { rejectionReason: 'Imagen no válida', rewardEligible: false });
  await db.doc('reviews/OLD1').set({ name: 'Eva', service: 'Capital', comment: 'Reseña antigua', ts: T(1) });
}
const snapshotDocs = async (col) => Object.fromEntries((await db.collection(col).get()).docs.map(d => [d.id, JSON.stringify(d.data())]));
const fileExists = async (p) => (await bucket.file(p).exists())[0];

/* ── Navegador ── */
let browser, srv;
async function openAs(uid, ctxOpts = { viewport: { width: 1280, height: 900 } }) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  await page.goto(srv.base + '/');
  await login(page, uid);
  return { ctx, page };
}
async function login(page, uid) {
  await page.fill('#login-email', uid + '@test.com');
  await page.fill('#login-pass', PASS);
  await page.click('#login-submit-btn');
  await page.waitForFunction(() => document.getElementById('login-overlay').classList.contains('hidden'), null, { timeout: 20000 });
}
async function openAdminFilter(page, filter) {
  if (!(await page.isVisible('#admin-root .admin-tabs'))) {
    await page.waitForSelector('#nb-admin.show', { timeout: 15000 });
    await page.click('#nb-admin');
  }
  await page.waitForSelector(`[data-act="rf"][data-v="${filter}"]`, { timeout: 15000 });
  await page.click(`[data-act="rf"][data-v="${filter}"]`);
  await page.waitForFunction(() => !document.querySelector('#adm-review-list .skeleton'), null, { timeout: 15000 });
  await page.waitForTimeout(400);
}
const card = (page, id) => page.locator('.adm-card', { has: page.locator(`[data-act="delete-review"][data-id="${id}"]`) });

test.before(async () => {
  await seed();
  srv = await startServer(SITE);
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); srv?.server.close(); });

test('el botón «Eliminar reseña» aparece y es visible en las reseñas pendientes, publicadas, rechazadas y antiguas', async () => {
  const { ctx, page } = await openAs('boss');
  const expected = { pending: ['C2'], approved: ['C1', 'P1', 'P2', 'P3'], rejected: ['C3'], legacy: ['OLD1'] };
  for (const [filter, ids] of Object.entries(expected)) {
    await openAdminFilter(page, filter);
    const cards = await page.$$eval('#adm-review-list .adm-card', els => els.map(e => {
      const b = e.querySelectorAll('[data-act="delete-review"]');
      const r = b[0] && b[0].getBoundingClientRect();
      return { id: b[0] && b[0].dataset.id, n: b.length, text: b[0] && b[0].textContent.trim(), visible: !!r && r.width > 0 && r.height > 0 && getComputedStyle(b[0]).visibility === 'visible' && !b[0].disabled };
    }));
    assert.deepEqual(cards.map(c => c.id).sort(), [...ids].sort(), `tarjetas de «${filter}»`);
    for (const c of cards) {
      assert.equal(c.n, 1, `un botón por tarjeta (${c.id})`);
      assert.equal(c.text, '🗑️ Eliminar reseña');
      assert.ok(c.visible, `botón visible y activo (${c.id})`);
    }
  }
  assert.deepEqual(page.errors, [], 'sin errores de JavaScript');
  await ctx.close();
});

test('el panel carga la versión actual de admin.js (URL versionada) y la muestra', async () => {
  const { ctx, page } = await openAs('boss');
  await openAdminFilter(page, 'pending');
  const v = computeVersion(SITE);
  assert.equal(await page.textContent('#adm-version .mono'), v);
  assert.ok(srv.state.adminRequests.every(u => u === '/js/admin.js?v=' + v), srv.state.adminRequests.join(', '));
  await ctx.close();
});

test('confirmación con los datos de la reseña, motivo obligatorio y Cancelar no elimina nada', async () => {
  const { ctx, page } = await openAs('boss');
  await openAdminFilter(page, 'pending');
  await card(page, 'C2').locator('[data-act="delete-review"]').click();
  const dlg = page.locator('#dialog .cs-dialog');
  await dlg.waitFor();
  const msg = await dlg.textContent();
  for (const s of ['Eliminar reseña', 'Autor C2', 'Capital', 'pendiente', 'ID C2', 'no se puede deshacer']) assert.ok(msg.includes(s), `el diálogo muestra «${s}»`);
  // Motivo vacío → no se envía
  await dlg.locator('[data-act="ok"]').click();
  assert.match(await page.textContent('#dlg-error'), /motivo/i);
  assert.ok(await dlg.isVisible(), 'el diálogo sigue abierto');
  await dlg.locator('#dlg-input').fill('ab');
  await dlg.locator('[data-act="ok"]').click();
  assert.ok(await dlg.isVisible(), 'un motivo de menos de 3 caracteres no se acepta');
  await dlg.locator('[data-act="cancel"]').click();
  await page.waitForTimeout(800);
  assert.ok((await db.doc('reviews/C2').get()).exists, 'Cancelar no elimina');
  assert.equal((await db.collection('adminLogs').where('action', '==', 'review.delete').get()).size, 0);
  await ctx.close();
});

test('un usuario normal no ve el panel y la función le deniega la eliminación', async () => {
  const { ctx, page } = await openAs('cliente');
  assert.equal(await page.isVisible('#nb-admin'), false, 'sin botón Admin');
  const v = computeVersion(SITE);
  const res = await page.evaluate(async (url) => {
    const m = await import(url);   // el mismo módulo (misma URL) que usa la web: comparte la sesión
    try { await m.callFn('deleteReview', { reviewId: 'C2', reason: 'intento', expected: { uid: 'cliente', status: 'pending', couponId: null } }); return 'ok'; }
    catch (e) { return String(e.code); }
  }, `${srv.base}/js/firebase.js?v=${v}`);
  assert.match(res, /permission-denied/);
  assert.ok((await db.doc('reviews/C2').get()).exists, 'la reseña sigue intacta');
  await ctx.close();
});

test('el admin elimina una reseña del cupón invalidado: aviso, la lista se actualiza sola y no cambia nada más', async () => {
  const couponBefore = JSON.stringify((await db.doc('coupons/' + CODE).get()).data());
  const eventsBefore = await snapshotDocs('couponEvents');
  const couponsBefore = await snapshotDocs('coupons');
  const reviewsBefore = await snapshotDocs('reviews');
  const publicBefore = await snapshotDocs('publicReviews');
  const usersBefore = (await auth.listUsers()).users.map(u => u.uid).sort();

  const { ctx, page } = await openAs('boss');
  await openAdminFilter(page, 'approved');
  let calls = 0;
  page.on('request', r => { if (r.url().includes('/deleteReview')) calls++; });
  const btn = card(page, 'P1').locator('[data-act="delete-review"]');
  await btn.click();
  const dlg = page.locator('#dialog .cs-dialog');
  await dlg.waitFor();
  assert.ok((await dlg.textContent()).includes(CODE), 'avisa del cupón asociado');
  await dlg.locator('#dlg-input').fill('Reseña de la cuenta de prueba');
  await dlg.locator('[data-act="ok"]').click();
  await btn.click({ force: true, timeout: 2000 }).catch(() => {});   // doble pulsación
  await page.waitForSelector('.toast.ok', { timeout: 20000 });
  const toastText = await page.textContent('.toast.ok');
  assert.match(toastText, /Reseña eliminada/);
  assert.ok(toastText.includes(CODE), 'el aviso indica que el cupón se conserva');
  await page.waitForFunction(() => !document.querySelector('[data-act="delete-review"][data-id="P1"]'), null, { timeout: 15000 });
  assert.equal(calls, 1, 'una sola llamada a deleteReview');

  // La reseña seleccionada desaparece con su publicación e imágenes
  assert.equal((await db.doc('reviews/P1').get()).exists, false);
  assert.equal((await db.doc('publicReviews/P1').get()).exists, false);
  assert.equal(await fileExists('reviewProofs/prueba/P1.png'), false);
  assert.equal(await fileExists('publicReviews/P1.png'), false);
  const tomb = (await db.doc('deletedReviews/P1').get()).data();
  assert.equal(tomb.couponId, CODE);
  assert.equal(tomb.couponStatusAtDeletion, 'invalidated');
  assert.equal(tomb.reason, 'Reseña de la cuenta de prueba');
  // El cupón invalidado y su historial se conservan; no hay cupón nuevo
  assert.equal(JSON.stringify((await db.doc('coupons/' + CODE).get()).data()), couponBefore);
  assert.deepEqual(await snapshotDocs('coupons'), couponsBefore, 'ningún cupón creado, borrado ni modificado');
  const eventsAfter = await snapshotDocs('couponEvents');
  for (const [k, v] of Object.entries(eventsBefore)) assert.equal(eventsAfter[k], v, 'historial anterior intacto');
  const newEvents = Object.keys(eventsAfter).filter(k => !(k in eventsBefore)).map(k => JSON.parse(eventsAfter[k]));
  assert.deepEqual(newEvents.map(e => e.type), ['source_review_deleted']);
  // Nada ajeno a la reseña seleccionada cambia
  const reviewsAfter = await snapshotDocs('reviews');
  for (const [k, v] of Object.entries(reviewsBefore)) if (k !== 'P1') assert.equal(reviewsAfter[k], v, 'reseña ' + k + ' intacta');
  const publicAfter = await snapshotDocs('publicReviews');
  for (const [k, v] of Object.entries(publicBefore)) if (k !== 'P1') assert.equal(publicAfter[k], v, 'publicación ' + k + ' intacta');
  for (const p of ['reviewProofs/prueba/P2.png', 'publicReviews/P2.png', 'reviewProofs/cliente/C1.png', 'publicReviews/C1.png']) assert.ok(await fileExists(p), p);
  assert.deepEqual((await auth.listUsers()).users.map(u => u.uid).sort(), usersBefore, 'no se elimina ninguna cuenta');
  const logs = (await db.collection('adminLogs').where('action', '==', 'review.delete').get()).docs.map(d => d.data());
  assert.equal(logs.length, 1);
  assert.equal(logs[0].target, 'P1');
  assert.equal(logs[0].adminUid, 'boss');
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('tras publicar una versión nueva, el navegador ejecuta el admin.js nuevo sin esperar a la caché de 4 horas', async () => {
  // Copia de la web con un cambio en admin.js, versionada con la herramienta (lo que se haría al publicar)
  const next = mkdtempSync(join(tmpdir(), 'pangea-next-'));
  try {
    for (const d of ['js', 'css', 'img']) if (existsSync(join(SITE, d))) cpSync(join(SITE, d), join(next, d), { recursive: true });
    for (const f of ['index.html', 'site.json']) if (existsSync(join(SITE, f))) cpSync(join(SITE, f), join(next, f));
    writeFileSync(join(next, 'js/admin.js'), readFileSync(join(next, 'js/admin.js'), 'utf8') + '\n// versión siguiente de prueba\n');
    const v2 = computeVersion(next);
    for (const f of ['index.html', ...readdirSync(join(next, 'js')).map(f => 'js/' + f)]) {
      writeFileSync(join(next, f), stamp(f, readFileSync(join(next, f), 'utf8'), v2));
    }
    const v1 = computeVersion(SITE);
    assert.notEqual(v1, v2);

    const { ctx, page } = await openAs('boss');
    await openAdminFilter(page, 'pending');
    assert.equal(await page.textContent('#adm-version .mono'), v1);
    srv.state.root = next;                                      // «Cloudflare publica» la versión nueva
    await page.reload();                                        // recarga normal (sin forzar)
    await page.waitForFunction(() => document.getElementById('login-overlay').classList.contains('hidden'), null, { timeout: 20000 });
    await openAdminFilter(page, 'pending');
    assert.equal(await page.textContent('#adm-version .mono'), v2, 'se ejecuta el admin.js nuevo');
    assert.equal(await card(page, 'C2').locator('[data-act="delete-review"]').count(), 1);
    await ctx.close();
  } finally {
    srv.state.root = SITE;
    rmSync(next, { recursive: true, force: true });
  }
});

/* ══════════════ Pie de página: contactos oficiales ══════════════ */
for (const [label, opts] of [['computadora', { viewport: { width: 1280, height: 900 } }], ['móvil', devices['iPhone 13']]]) {
  test(`pie de página (${label}): «CONTACTOS OFICIALES» y cada botón abre el WhatsApp correcto`, async () => {
    const { ctx, page } = await openAs('cliente', opts);
    const opened = [];
    await ctx.route('https://wa.me/**', r => { opened.push(r.request().url()); return r.fulfill({ status: 200, contentType: 'text/html', body: '<p>wa</p>' }); });
    await page.locator('.footer-contacts').scrollIntoViewIfNeeded();
    assert.equal((await page.textContent('.footer-contacts-title')).trim(), 'CONTACTOS OFICIALES');
    const items = await page.$$eval('.footer-contact', els => els.map(a => {
      const r = a.getBoundingClientRect();
      return { href: a.href, text: a.innerText.replace(/\s+/g, ' ').trim(), w: r.width, right: r.right };
    }));
    assert.equal(items.length, 2);
    assert.equal(items[0].href, 'https://wa.me/18295395068');
    assert.equal(items[1].href, 'https://wa.me/18099671463');
    assert.match(items[0].text, /WhatsApp oficial \+1 829-539-5068/i);
    assert.match(items[1].text, /WhatsApp oficial \+1 809-967-1463/i);
    const vw = page.viewportSize().width;
    for (const it of items) assert.ok(it.w > 150 && it.right <= vw + 1, `cabe en pantalla (${JSON.stringify(it)})`);
    for (const [i, num] of [[0, '18295395068'], [1, '18099671463']]) {
      const [popup] = await Promise.all([ctx.waitForEvent('page'), page.locator('.footer-contact').nth(i).click()]);
      await popup.waitForLoadState();
      assert.equal(popup.url(), 'https://wa.me/' + num);
      await popup.close();
    }
    assert.deepEqual(opened, ['https://wa.me/18295395068', 'https://wa.me/18099671463']);
    if (process.env.SHOTS) await page.locator('.site-footer').screenshot({ path: join(process.env.SHOTS, `footer-${label}.png`) });
    await ctx.close();
  });
}

/* ══════════════ Perfil personalizable ══════════════ */
// Imagen NO cuadrada (comprueba que el marco no la deforma). La URL tiene el formato que exigen las reglas
// (Firebase Storage); el navegador de la prueba la recibe del archivo local img/th18_comp.jpg.
const PHOTO_URL = () => 'https://firebasestorage.googleapis.com/v0/b/demo-clash.appspot.com/o/profilePhotos%2Fcliente%2Favatar?alt=media';
const servePhoto = (ctx) => ctx.route('https://firebasestorage.googleapis.com/**', r => r.fulfill({ status: 200, contentType: 'image/jpeg', body: readFileSync(join(SITE, 'img', 'th18_comp.jpg')) }));
async function openProfile(page) {
  await page.click('#sb-avatar');
  await page.waitForSelector('#pf-card .pc-frame[data-frame]', { timeout: 15000 });
}
const cardLook = (page) => page.evaluate(() => {
  const c = document.getElementById('pf-card');
  return { theme: c.dataset.pfTheme, frame: c.querySelector('.pc-frame').dataset.frame, banner: c.querySelector('.pc-banner').dataset.banner,
           title: (c.querySelector('.pc-title') || { textContent: '' }).textContent.trim(), root: document.getElementById('profile-root').dataset.pfTheme };
});
async function pick(page, kind, id) {
  await page.click(`[data-ws-kind="${kind}"]`);
  await page.click(`#ws-grid [data-ws-opt="${id}"]`);
}
const DEFAULT_LOOK = { theme: 'aldea', frame: 'dorado', banner: 'aldea', title: '', root: 'aldea' };

test('perfil: vista previa sin guardar, guardar, se mantiene al cerrar sesión y restaurar predeterminada', async () => {
  await db.doc('users/cliente').set({ photoURL: PHOTO_URL() }, { merge: true });
  const { ctx, page } = await openAs('cliente');
  await servePhoto(ctx);
  await openProfile(page);
  await page.waitForFunction(() => { const i = document.querySelector('#pf-photo img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 });
  assert.deepEqual(await cardLook(page), DEFAULT_LOOK, 'sin personalizar se ve el estilo de siempre');

  // La foto no se deforma con ningún marco
  const img = await page.$eval('#pf-photo img', i => { const r = i.getBoundingClientRect(); return { w: r.width, h: r.height, fit: getComputedStyle(i).objectFit, nat: i.naturalWidth / i.naturalHeight }; });
  assert.ok(Math.abs(img.w - img.h) < 1 && img.fit === 'cover' && Math.abs(img.nat - 1) > 0.1, JSON.stringify(img));

  await page.click('#pf-customize');
  assert.ok(await page.isVisible('#pf-workshop'));
  assert.match(await page.textContent('#ws-state'), /Guardado/);
  assert.ok(await page.isDisabled('#ws-save'), 'nada que guardar todavía');
  await pick(page, 'theme', 'guarida');
  await pick(page, 'frame', 'legendario');
  await pick(page, 'banner', 'castillo');
  await pick(page, 'title', 'estratega');
  const look = { theme: 'guarida', frame: 'legendario', banner: 'castillo', title: '🧠Estratega', root: 'guarida' };
  assert.deepEqual(await cardLook(page), look, 'la ficha muestra la vista previa al momento');
  const mini = await page.$eval('#ws-mini', c => [c.dataset.pfTheme, c.querySelector('.pc-frame').dataset.frame, c.querySelector('.pc-banner').dataset.banner, c.querySelector('.pc-title').textContent.trim()]);
  assert.deepEqual(mini, ['guarida', 'legendario', 'castillo', '🧠Estratega']);
  assert.match(await page.textContent('#ws-state'), /sin guardar/);
  assert.match(await page.getAttribute('#pf-card .pc-title', 'title'), /decorativo/, 'el título se presenta como decorativo');
  assert.match(await page.textContent('#ws-note'), /decorativos/);
  assert.equal((await db.doc('users/cliente').get()).data().appearance, undefined, 'la vista previa no guarda nada');

  // Descartar vuelve a lo guardado
  await page.click('#ws-discard');
  assert.deepEqual(await cardLook(page), DEFAULT_LOOK);
  for (const [k, v] of Object.entries({ theme: 'guarida', frame: 'legendario', banner: 'castillo', title: 'estratega' })) await pick(page, k, v);
  await page.click('#ws-save');
  await page.waitForFunction(() => /Guardado/.test(document.getElementById('ws-state').textContent) && document.getElementById('ws-save').disabled, null, { timeout: 15000 });
  assert.deepEqual((await db.doc('users/cliente').get()).data().appearance, { theme: 'guarida', frame: 'legendario', banner: 'castillo', title: 'estratega' });

  // Cerrar sesión y volver a entrar: se mantiene
  await page.click('#nb-logout');
  await page.waitForFunction(() => !document.getElementById('login-overlay').classList.contains('hidden'), null, { timeout: 15000 });
  await login(page, 'cliente');
  await openProfile(page);
  assert.deepEqual(await cardLook(page), look, 'la personalización se mantiene tras cerrar sesión');
  // Y en otra sesión del navegador (otro dispositivo)
  const other = await openAs('cliente');
  await servePhoto(other.ctx);
  await openProfile(other.page);
  assert.deepEqual(await cardLook(other.page), look);
  await other.ctx.close();

  // Restaurar la apariencia predeterminada
  await page.click('#pf-customize');
  await page.click('#ws-reset');
  assert.deepEqual(await cardLook(page), DEFAULT_LOOK);
  assert.ok(await page.isDisabled('#ws-reset'));
  await page.click('#ws-save');
  await page.waitForFunction(() => document.getElementById('ws-save').disabled && /Guardado/.test(document.getElementById('ws-state').textContent), null, { timeout: 15000 });
  assert.deepEqual((await db.doc('users/cliente').get()).data().appearance, { theme: 'aldea', frame: 'dorado', banner: 'aldea', title: 'ninguno' });
  assert.deepEqual(page.errors, [], 'sin errores de JavaScript');
  await ctx.close();
});

test('perfil: un usuario no puede cambiar la personalización de otro (ni desde la consola del navegador)', async () => {
  await db.doc('users/prueba').set({ appearance: { theme: 'dorado', frame: 'piedra', banner: 'oro', title: 'leyenda' } }, { merge: true });
  const before = JSON.stringify((await db.doc('users/prueba').get()).data());
  const { ctx, page } = await openAs('cliente');
  const v = computeVersion(SITE);
  const result = await page.evaluate(async ([v, base]) => {
    const { db } = await import(`/js/firebase.js?v=${v}`);
    const fs = await import(`${base}firebase-firestore.js`);
    const out = {};
    for (const [k, fn] of Object.entries({
      update: () => fs.updateDoc(fs.doc(db, 'users', 'prueba'), { appearance: { theme: 'guarida', frame: 'madera', banner: 'elixir', title: 'guerrero' }, updatedAt: fs.serverTimestamp() }),
      merge: () => fs.setDoc(fs.doc(db, 'users', 'prueba'), { appearance: { theme: 'guarida', frame: 'madera', banner: 'elixir', title: 'guerrero' } }, { merge: true }),
      read: () => fs.getDoc(fs.doc(db, 'users', 'prueba')),
      unlock: () => fs.setDoc(fs.doc(db, 'userUnlocks', 'cliente'), { items: ['frame:lo-que-sea'] })
    })) { try { await fn(); out[k] = 'ok'; } catch (e) { out[k] = e.code; } }
    return out;
  }, [v, '/__fb/']);
  assert.deepEqual(result, { update: 'permission-denied', merge: 'permission-denied', read: 'permission-denied', unlock: 'permission-denied' });
  assert.equal(JSON.stringify((await db.doc('users/prueba').get()).data()), before, 'la apariencia de otro usuario no cambió');
  await ctx.close();
});

test('perfil en móvil: ficha, taller y vista previa caben en pantalla y se pueden usar', async () => {
  const { ctx, page } = await openAs('prueba', devices['iPhone 13']);
  await openProfile(page);
  assert.equal(await cardLook(page).then(l => l.theme), 'dorado', 'carga la apariencia guardada');
  await page.click('#pf-customize');
  await pick(page, 'frame', 'cristal');
  await pick(page, 'banner', 'elixir');
  const m = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const over = [...document.querySelectorAll('#profile-root *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > vw + 1 && !e.closest('.ws-tabs'); }).map(e => e.className || e.tagName).slice(0, 5);
    const ph = document.querySelector('#pf-photo').getBoundingClientRect();
    const opt = document.querySelector('#ws-grid .ws-opt').getBoundingClientRect();
    return { scrollW: document.documentElement.scrollWidth, vw, over, photo: [ph.width, ph.height], opt: [opt.width, opt.height] };
  });
  assert.ok(m.scrollW <= m.vw, `sin desplazamiento horizontal (${m.scrollW} > ${m.vw})`);
  assert.deepEqual(m.over, [], 'ningún elemento se sale por la derecha');
  assert.equal(m.photo[0], m.photo[1], 'la foto sigue siendo circular');
  assert.ok(m.opt[0] >= 120 && m.opt[1] >= 44, 'las opciones tienen tamaño táctil');
  assert.deepEqual(await cardLook(page).then(l => [l.frame, l.banner]), ['cristal', 'elixir']);
  if (process.env.SHOTS) {
    await page.screenshot({ path: join(process.env.SHOTS, 'perfil-movil.png'), fullPage: false });
    await page.locator('#pf-workshop').screenshot({ path: join(process.env.SHOTS, 'taller-movil.png') });
  }
  assert.deepEqual(page.errors, []);
  await ctx.close();
});

test('perfil en computadora: captura de cada tema (solo si se piden capturas)', { skip: !process.env.SHOTS }, async () => {
  const { ctx, page } = await openAs('cliente', { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  await servePhoto(ctx);
  await openProfile(page);
  await page.click('#pf-customize');
  const combos = [['aldea', 'dorado', 'aldea', 'ninguno'], ['dorado', 'dorado', 'oro', 'leyenda'], ['constructor', 'piedra', 'murallas', 'constructor'],
    ['guarida', 'madera', 'batalla', 'guerrero'], ['legendario', 'legendario', 'castillo', 'maestro'], ['arcano', 'cristal', 'elixir', 'alquimista']];
  for (const [t, f, b, ti] of combos) {
    await pick(page, 'theme', t); await pick(page, 'frame', f); await pick(page, 'banner', b); await pick(page, 'title', ti);
    await page.locator('#pf-card').screenshot({ path: join(process.env.SHOTS, `ficha-${t}.png`) });
  }
  await page.locator('#pf-workshop').screenshot({ path: join(process.env.SHOTS, 'taller-pc.png') });
  await page.screenshot({ path: join(process.env.SHOTS, 'perfil-pc.png'), fullPage: true });
  await ctx.close();
});

test('si la función no responde de forma válida (p. ej. 403 sin CORS), el panel lo explica y no se modifica nada', async () => {
  const { ctx, page } = await openAs('boss');
  // Reproduce lo que ve el navegador cuando Cloud Run rechaza la llamada sin cabeceras CORS:
  // la petición falla a nivel de red y el SDK lo convierte en el error «internal».
  await page.route('**/us-central1/deleteReview', route => route.abort('failed'));
  const before = JSON.stringify([await snapshotDocs('reviews'), await snapshotDocs('publicReviews'), await snapshotDocs('deletedReviews'), await snapshotDocs('coupons'), await snapshotDocs('couponEvents')]);
  await openAdminFilter(page, 'approved');
  const btn = card(page, 'P2').locator('[data-act="delete-review"]');
  await btn.click();
  const dlg = page.locator('#dialog .cs-dialog');
  await dlg.waitFor();
  await dlg.locator('#dlg-input').fill('Prueba de error de red');
  await dlg.locator('[data-act="ok"]').click();
  await page.waitForSelector('.toast.err', { timeout: 20000 });
  const msg = await page.textContent('.toast.err');
  assert.match(msg, /No se pudo eliminar: No se recibió una respuesta válida del servidor/);
  assert.notEqual(msg.trim(), 'No se pudo eliminar: internal', 'ya no aparece el «internal» opaco');
  assert.ok(await btn.isEnabled(), 'el botón vuelve a estar disponible');
  const after = JSON.stringify([await snapshotDocs('reviews'), await snapshotDocs('publicReviews'), await snapshotDocs('deletedReviews'), await snapshotDocs('coupons'), await snapshotDocs('couponEvents')]);
  assert.equal(after, before, 'no se modificó nada');
  await ctx.close();
});
