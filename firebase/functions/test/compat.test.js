'use strict';
/**
 * Compatibilidad web ↔ Cloud Functions ↔ reglas ↔ índices (análisis estático).
 * Lee los archivos reales del repositorio; no necesita red ni emulador.
 *   cd firebase/functions && node --test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../src/logic');
const { SERVICES } = require('../src/services');

const ROOT = path.resolve(__dirname, '../../..');           // raíz del repositorio (Pangea/)
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));
const webFiles = fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'));
const web = Object.fromEntries(webFiles.map(f => [f, read('js/' + f)]));
const allWeb = Object.values(web).join('\n');
const functionsSrc = read('firebase/functions/index.js');
const firestoreRules = read('firebase/firestore.rules');
const storageRules = read('firebase/storage.rules');
const indexes = JSON.parse(read('firebase/firestore.indexes.json')).indexes;

/** Convierte un literal de regex de las reglas ('...' con \\ escapado) a RegExp de JS con coincidencia completa (como RE2 en matches()). */
function rulesRegex(src, around) {
  const m = new RegExp(around + "\\s*\\.matches\\('((?:[^'\\\\]|\\\\.)*)'\\)").exec(src);
  assert.ok(m, 'no se encontró matches() para ' + around);
  const body = m[1].replace(/\\\\/g, '\\');
  return new RegExp('^(?:' + body + ')$');
}

test('ids de servicio: la web y el backend usan exactamente los mismos', () => {
  const ids = [...web['services.js'].matchAll(/^\s+id: '([a-z_]+)'/gm)].map(m => m[1]);
  const extra = [...web['services.js'].matchAll(/REVIEWABLE_EXTRA = \[\{ id: '([a-z_]+)'/g)].map(m => m[1]);
  assert.deepEqual([...ids, ...extra].sort(), Object.keys(SERVICES).sort());
});

test('cada función que llama la web existe en el backend', () => {
  const exported = new Set([...functionsSrc.matchAll(/^exports\.(\w+)/gm)].map(m => m[1]));
  const called = new Set([...allWeb.matchAll(/callFn\('(\w+)'/g)].map(m => m[1]));
  assert.ok(called.size >= 8);
  for (const c of called) assert.ok(exported.has(c), 'falta la función ' + c);
});

test('los datos que envía la web a submitReview son los que valida el backend', () => {
  const sent = /callFn\('submitReview', \{ \.\.\.data, uploadPath: path \}\)/.test(web['reviews.js']);
  assert.ok(sent);
  for (const k of ['authorName', 'serviceId', 'serviceDescription', 'opinion']) assert.ok(web['reviews.js'].includes(k + ':'), k);
});

test('nombre de imagen que genera la web ↔ regla de Storage ↔ validación del backend', () => {
  const re = rulesRegex(storageRules, 'fileName');
  const exts = [...web['reviews.js'].matchAll(/'image\/\w+': '(\w+)'/g)].map(m => m[1]);
  assert.deepEqual(exts.sort(), ['gif', 'jpg', 'png', 'webp']);
  for (let i = 0; i < 300; i++) {
    const id = require('node:crypto').randomBytes(16).toString('hex');   // igual que randomId() de la web: 32 hex
    for (const ext of exts) {
      const name = `${id}.${ext}`;
      assert.ok(re.test(name), 'Storage rechazaría ' + name);
      assert.equal(L.validateReviewInput({ authorName: 'Ana', serviceId: 'capital', serviceDescription: 'xxxxxxxxxxxx', opinion: 'yyyyyyyyyyyy', uploadPath: `reviewUploads/uid1/${name}` }, 'uid1').ok, true);
    }
  }
  for (const bad of ['../x.png', 'a.png', 'abcdefgh.png.html', 'abcdefgh.svg', 'abcdefgh.PNG', 'abc defgh.png', 'abcdefgh', '.png', 'abcdefgh.png/x'])
    assert.equal(re.test(bad), false, 'Storage aceptaría ' + bad);
});

test('rutas de Storage: la web y el backend usan las carpetas que protegen las reglas', () => {
  assert.ok(web['reviews.js'].includes('`reviewUploads/${session.user.uid}/'));
  assert.ok(web['profile.js'].includes('`profilePhotos/${session.user.uid}/avatar`'));
  assert.ok(functionsSrc.includes('`reviewProofs/${caller.uid}/'));
  assert.ok(functionsSrc.includes('`publicReviews/${reviewId}.'));
  for (const folder of ['reviewUploads/{uid}/{fileName}', 'reviewProofs/{uid}/{fileName}', 'publicReviews/{fileName}', 'profilePhotos/{uid}/{fileName}', 'reviews_images/{fileName}'])
    assert.ok(storageRules.includes('match /' + folder), 'sin regla para ' + folder);
  assert.match(storageRules, /match \/\{allPaths=\*\*\} \{\s*allow read, write: if false;/);
});

test('límites de tamaño: la web no deja pasar archivos que Storage o el backend rechazan', () => {
  // Storage: 1024 < tamaño < límite ; backend: 1 KB – 5 MB
  assert.match(storageRules, /request\.resource\.size > 1024/);
  assert.match(storageRules, /isImageUnder\(5 \* 1024 \* 1024\)/);
  assert.match(storageRules, /isImageUnder\(2 \* 1024 \* 1024\)/);
  assert.match(web['reviews.js'], /file\.size >= MAX_BYTES/);
  assert.match(web['reviews.js'], /file\.size <= MIN_BYTES/);
  assert.match(web['profile.js'], /file\.size >= 2 \* 1024 \* 1024/);
  assert.match(web['profile.js'], /file\.size <= 1024/);
  assert.equal(L.LIMITS.MAX_IMAGE_BYTES, 5 * 1024 * 1024);
});

test('cada colección que usa la web tiene regla en Firestore', () => {
  const cols = new Set([...allWeb.matchAll(/(?:collection|doc)\(db, '(\w+)'/g)].map(m => m[1]));
  for (const c of cols) assert.ok(firestoreRules.includes(`match /${c}/`), 'sin regla: ' + c);
  assert.match(firestoreRules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
});

test('el navegador no puede escribir reseñas, cupones ni registros (solo Cloud Functions)', () => {
  for (const c of ['reviews/{reviewId}', 'publicReviews/{reviewId}', 'coupons/{code}', 'couponEvents/{id}', 'adminLogs/{id}', 'securityEvents/{id}', 'rateLimits/{id}']) {
    const block = firestoreRules.slice(firestoreRules.indexOf('match /' + c));
    assert.match(block.slice(0, 400), /allow (write|read, write): if false/, c);
  }
  assert.ok(!/(setDoc|addDoc|updateDoc|deleteDoc)\(\s*(collection|doc)\(db, '(reviews|publicReviews|coupons)'/.test(allWeb), 'la web escribe en una colección protegida');
});

test('los índices compuestos cubren las consultas con orderBy de la web', () => {
  const has = (col, fields) => indexes.some(ix => ix.collectionGroup === col &&
    JSON.stringify(ix.fields.map(f => f.fieldPath)) === JSON.stringify(fields));
  const queries = [...allWeb.matchAll(/query\(collection\(db, '(\w+)'\),\s*((?:where\('\w+', '==', [^)]+\),\s*)+)orderBy\('(\w+)'/g)];
  assert.ok(queries.length >= 4);
  for (const q of queries) {
    const eq = [...q[2].matchAll(/where\('(\w+)'/g)].map(m => m[1]);
    assert.ok(has(q[1], [...eq, q[3]]), `falta índice ${q[1]} (${[...eq, q[3]].join(', ')})`);
  }
  assert.ok(has('coupons', ['status', 'expiresAt']), 'índice de la tarea de caducidad');
});

test('región y proyecto coherentes', () => {
  assert.ok(web['firebase.js'].includes("getFunctions(fbApp, 'us-central1')"));
  assert.ok(functionsSrc.includes("region: 'us-central1'"));
  assert.ok(web['firebase.js'].includes('projectId: "pangea-clasharch"'));
  assert.ok(read('firebase/scripts/set-admin.js').includes("projectId: 'pangea-clasharch'"));
  assert.ok(read('firebase/scripts/audit-legacy-reviews.js').includes("'pangea-clasharch'"));
});

test('las operaciones administrativas exigen el claim admin en el servidor', () => {
  for (const fn of ['approveReview', 'rejectReview', 'deleteReview', 'verifyCoupon', 'redeemCoupon', 'invalidateCoupon', 'getUserInfo', 'setUserDisabled']) {
    let body = functionsSrc.slice(functionsSrc.indexOf('exports.' + fn));
    // deleteReview delega en deleteReviewImpl (que empieza verificando el claim)
    const impl = new RegExp('^exports\\.' + fn + ' = onCall\\([^]*?return await (\\w+)\\(req\\)').exec(body.slice(0, 300));
    if (impl) body = functionsSrc.slice(functionsSrc.indexOf('async function ' + impl[1] + '(req)'));
    assert.match(body.slice(0, 400), /verifyCaller\(req, \{ admin: true/, fn);
  }
  assert.match(functionsSrc, /verifyIdToken\(idToken, true\)/, 'comprueba tokens revocados');
});

test('no hay referencias a archivos inexistentes ni archivos vacíos', () => {
  for (const h of ['index.html', 'gracias.html', 'editor-visual.html']) {
    for (const m of read(h).matchAll(/(?:href|src)="([^"#?:]+\.(?:css|js|html))/g)) assert.ok(exists(m[1]), `${h} → ${m[1]}`);
  }
  for (const [f, s] of Object.entries(web)) {
    for (const m of s.matchAll(/(?:from|import\()\s*'(\.\/[^'?]+)(?:\?[^']*)?'/g)) assert.ok(exists('js/' + m[1].slice(2)), `js/${f} → ${m[1]}`);
  }
  const fj = JSON.parse(read('firebase/firebase.json'));
  for (const p of [fj.firestore.rules, fj.firestore.indexes, fj.storage.rules]) assert.ok(exists('firebase/' + p));
  assert.equal(fj.functions[0].source, 'functions');
});

test('JS y CSS versionados: todas las referencias locales usan la versión actual (evita ejecutar código antiguo en caché)', () => {
  const { execFileSync } = require('node:child_process');
  // Falla si se cambió algún archivo de js/ o css/ sin ejecutar: node tools/version-assets.mjs
  execFileSync(process.execPath, [path.join(ROOT, 'tools/version-assets.mjs'), '--check'], { stdio: 'pipe' });
  const versions = new Set();
  const html = read('index.html');
  for (const m of html.matchAll(/(?:src|href)="((?:js|css)\/[^"]+)"/g)) {
    assert.match(m[1], /\?v=[0-9a-f]{10}$/, 'index.html sin versión: ' + m[1]);
    versions.add(m[1].split('?v=')[1]);
  }
  for (const [f, s] of Object.entries(web)) {
    for (const m of s.matchAll(/(?:from|import\()\s*'(\.\/[^']+)'/g)) {
      assert.match(m[1], /\?v=[0-9a-f]{10}$/, `js/${f} importa sin versión: ${m[1]}`);
      versions.add(m[1].split('?v=')[1]);
    }
  }
  assert.match(web['editor.js'], /css\/editor\.css\?v=[0-9a-f]{10}/);
  // Una sola versión: si un módulo se importara con dos URLs distintas, se cargaría dos veces.
  assert.equal(versions.size, 1, 'versiones distintas: ' + [...versions].join(', '));
});

test('el panel admin muestra el botón Eliminar en cada tarjeta, sin condiciones de estado', () => {
  const card = web['admin.js'].slice(web['admin.js'].indexOf('function adminReviewCard'), web['admin.js'].indexOf('async function approve('));
  const line = card.split('\n').find(l => l.includes('data-act="delete-review"'));
  assert.ok(line, 'la tarjeta genera el botón');
  assert.ok(!/\$\{\s*r\.(status|couponId|legacy|unreviewed)/.test(line), 'el botón no depende del estado de la reseña');
  assert.match(web['admin.js'], /case 'delete-review': deleteReview\(id, a\)/);
  assert.match(web['admin.js'], /callFn\('deleteReview', \{/);
  assert.match(functionsSrc, /exports\.deleteReview = onCall\(/);
});
