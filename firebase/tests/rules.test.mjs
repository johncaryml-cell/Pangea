/**
 * Pruebas de las reglas de Firestore y Storage con el emulador oficial.
 *   cd firebase/tests && npm install && npm test
 * (Necesita firebase-tools y Java instalados.)
 */
import test, { before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  initializeTestEnvironment, assertSucceeds, assertFails
} from '@firebase/rules-unit-testing';
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs, query, where, serverTimestamp, addDoc
} from 'firebase/firestore';
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';

let env;
const PNG = new Uint8Array(2048); PNG.set([0x89, 0x50, 0x4E, 0x47]);

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-clash',
    firestore: { rules: readFileSync('../firestore.rules', 'utf8'), host: '127.0.0.1', port: 8080 },
    storage: { rules: readFileSync('../storage.rules', 'utf8'), host: '127.0.0.1', port: 9199 }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'coupons/CS-AAAA-BBBB-CCCC'), { code: 'CS-AAAA-BBBB-CCCC', uid: 'alice', discountPercent: 10, status: 'available' });
    await setDoc(doc(db, 'reviews/r1'), { uid: 'alice', status: 'pending', opinion: 'x' });
    await setDoc(doc(db, 'publicReviews/r0'), { authorName: 'Ana', opinion: 'ok' });
    await setDoc(doc(db, 'users/bob'), { displayName: 'Bob', photoURL: '', bio: '' });
    await setDoc(doc(db, 'adminLogs/l1'), { action: 'x' });
  });
});

const alice = () => env.authenticatedContext('alice').firestore();
const bob = () => env.authenticatedContext('bob').firestore();
const admin = () => env.authenticatedContext('boss', { admin: true }).firestore();
const anon = () => env.unauthenticatedContext().firestore();

/* ── Perfiles ── */
test('un usuario crea su perfil con campos permitidos', async () => {
  await assertSucceeds(setDoc(doc(alice(), 'users/alice'), { displayName: 'Alice', photoURL: '', bio: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
});
test('no puede añadirse campos protegidos (admin, role…)', async () => {
  await assertFails(setDoc(doc(alice(), 'users/alice'), { displayName: 'Alice', admin: true, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
});
test('no puede leer ni escribir el perfil de otro', async () => {
  await assertFails(getDoc(doc(alice(), 'users/bob')));
  await assertFails(updateDoc(doc(alice(), 'users/bob'), { displayName: 'Hackeado', updatedAt: serverTimestamp() }));
});
test('el admin puede leer perfiles', async () => {
  await assertSucceeds(getDoc(doc(admin(), 'users/bob')));
});

/* ── Reseñas ── */
test('el usuario no puede crear reseñas directamente (solo vía Cloud Function)', async () => {
  await assertFails(addDoc(collection(alice(), 'reviews'), { uid: 'alice', status: 'approved' }));
});
test('el usuario no puede aprobar su reseña', async () => {
  await assertFails(updateDoc(doc(alice(), 'reviews/r1'), { status: 'approved' }));
});
test('el usuario lee sus reseñas, no las de otros', async () => {
  await assertSucceeds(getDocs(query(collection(alice(), 'reviews'), where('uid', '==', 'alice'))));
  await assertFails(getDocs(query(collection(bob(), 'reviews'), where('uid', '==', 'alice'))));
  await assertFails(getDocs(collection(bob(), 'reviews')));
});
test('reseñas públicas: lectura libre, escritura prohibida', async () => {
  await assertSucceeds(getDocs(collection(anon(), 'publicReviews')));
  await assertFails(setDoc(doc(alice(), 'publicReviews/fake'), { authorName: 'Falsa', opinion: '10/10' }));
});

/* ── Cupones ── */
test('un usuario no puede crear cupones', async () => {
  await assertFails(setDoc(doc(alice(), 'coupons/CS-ZZZZ-ZZZZ-ZZZZ'), { uid: 'alice', discountPercent: 90, status: 'available' }));
});
test('un usuario no puede cambiar su descuento, caducidad ni estado', async () => {
  await assertFails(updateDoc(doc(alice(), 'coupons/CS-AAAA-BBBB-CCCC'), { discountPercent: 50 }));
  await assertFails(updateDoc(doc(alice(), 'coupons/CS-AAAA-BBBB-CCCC'), { expiresAt: new Date(2099, 1, 1) }));
  await assertFails(updateDoc(doc(alice(), 'coupons/CS-AAAA-BBBB-CCCC'), { status: 'available' }));
});
test('ni siquiera un admin escribe cupones desde el navegador', async () => {
  await assertFails(updateDoc(doc(admin(), 'coupons/CS-AAAA-BBBB-CCCC'), { status: 'used' }));
});
test('un usuario ve sus cupones pero no los de otro', async () => {
  await assertSucceeds(getDoc(doc(alice(), 'coupons/CS-AAAA-BBBB-CCCC')));
  await assertFails(getDoc(doc(bob(), 'coupons/CS-AAAA-BBBB-CCCC')));
  await assertFails(getDocs(collection(bob(), 'coupons')));
});

/* ── Registros ── */
test('solo el admin lee los registros', async () => {
  await assertFails(getDocs(collection(alice(), 'adminLogs')));
  await assertSucceeds(getDocs(collection(admin(), 'adminLogs')));
  await assertFails(addDoc(collection(admin(), 'adminLogs'), { action: 'fake' }));
});

/* ── Storage ── */
test('un usuario sube su prueba a su carpeta, no a la de otro', async () => {
  const s = env.authenticatedContext('alice').storage();
  await assertSucceeds(uploadBytes(ref(s, 'reviewUploads/alice/abcdef123456.png'), PNG, { contentType: 'image/png' }));
  await assertFails(uploadBytes(ref(s, 'reviewUploads/bob/abcdef123456.png'), PNG, { contentType: 'image/png' }));
  await assertFails(uploadBytes(ref(s, 'reviewProofs/alice/r1.png'), PNG, { contentType: 'image/png' }));
});
test('no se aceptan archivos que no sean imagen', async () => {
  const s = env.authenticatedContext('alice').storage();
  await assertFails(uploadBytes(ref(s, 'reviewUploads/alice/abcdef123456.png'), PNG, { contentType: 'text/html' }));
});
test('nadie lee la prueba privada de otro usuario', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await uploadBytes(ref(ctx.storage(), 'reviewProofs/alice/r1.png'), PNG, { contentType: 'image/png' });
  });
  await assertFails(getBytes(ref(env.authenticatedContext('bob').storage(), 'reviewProofs/alice/r1.png')));
  await assertSucceeds(getBytes(ref(env.authenticatedContext('boss', { admin: true }).storage(), 'reviewProofs/alice/r1.png')));
});
test('solo el dueño cambia su foto de perfil', async () => {
  await assertSucceeds(uploadBytes(ref(env.authenticatedContext('alice').storage(), 'profilePhotos/alice/avatar'), PNG, { contentType: 'image/png' }));
  await assertFails(uploadBytes(ref(env.authenticatedContext('bob').storage(), 'profilePhotos/alice/avatar'), PNG, { contentType: 'image/png' }));
});

/* ── Auditoría: nombres y tamaños de imagen que genera la web ── */
const bytes = (n) => { const b = new Uint8Array(n); b.set([0x89, 0x50, 0x4E, 0x47]); return b; };
test('Storage acepta el nombre que genera la web (32 hex + extensión)', async () => {
  const s = env.authenticatedContext('alice').storage();
  for (const ext of ['jpg', 'png', 'webp', 'gif']) {
    await assertSucceeds(uploadBytes(ref(s, `reviewUploads/alice/0123456789abcdef0123456789abcdef.${ext}`), bytes(2048), { contentType: 'image/png' }));
  }
});
test('Storage rechaza nombres no permitidos', async () => {
  const s = env.authenticatedContext('alice').storage();
  for (const name of ['corto.png', 'abcdefgh.svg', 'abcdefgh.png.html', 'abcdefgh.PNG']) {
    await assertFails(uploadBytes(ref(s, `reviewUploads/alice/${name}`), bytes(2048), { contentType: 'image/png' }));
  }
});
test('Storage aplica los mismos límites de tamaño que la web (1 KB < tamaño < 5 MB)', async () => {
  const s = env.authenticatedContext('alice').storage();
  await assertFails(uploadBytes(ref(s, 'reviewUploads/alice/aaaaaaaaaaaa1.png'), bytes(1024), { contentType: 'image/png' }));
  await assertSucceeds(uploadBytes(ref(s, 'reviewUploads/alice/aaaaaaaaaaaa2.png'), bytes(1025), { contentType: 'image/png' }));
  await assertFails(uploadBytes(ref(s, 'reviewUploads/alice/aaaaaaaaaaaa3.png'), bytes(5 * 1024 * 1024), { contentType: 'image/png' }));
});
test('una subida no puede sobrescribirse (solo crear)', async () => {
  const s = env.authenticatedContext('alice').storage();
  await assertSucceeds(uploadBytes(ref(s, 'reviewUploads/alice/aaaaaaaaaaaa4.png'), bytes(2048), { contentType: 'image/png' }));
  await assertFails(uploadBytes(ref(s, 'reviewUploads/alice/aaaaaaaaaaaa4.png'), bytes(3000), { contentType: 'image/png' }));
});
test('las imágenes de reseñas antiguas siguen legibles y nadie puede borrarlas', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await uploadBytes(ref(ctx.storage(), 'reviews_images/123_old.jpg'), bytes(2048), { contentType: 'image/jpeg' });
  });
  await assertSucceeds(getBytes(ref(env.unauthenticatedContext().storage(), 'reviews_images/123_old.jpg')));
  await assertFails(uploadBytes(ref(env.authenticatedContext('alice').storage(), 'reviews_images/123_old.jpg'), bytes(2048), { contentType: 'image/jpeg' }));
});
test('el admin puede listar reseñas antiguas sin estado; un usuario no', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'reviews/OLD1'), { name: 'Ana', service: 'Capital', comment: 'Bien', ts: new Date() });
  });
  await assertSucceeds(getDocs(collection(admin(), 'reviews')));
  await assertFails(getDoc(doc(alice(), 'reviews/OLD1')));
});

/* ── Auditoría final: protección de reseñas antiguas y del claim admin ── */
test('reseñas antiguas: nadie (ni admin) puede modificarlas ni borrarlas desde el navegador', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'reviews/old1'), { name: 'Eva', service: 'Capital', comment: 'Bien', ts: 1 });
  });
  for (const db of [alice(), admin(), anon()]) {
    await assertFails(updateDoc(doc(db, 'reviews/old1'), { status: 'approved' }));
    await assertFails(deleteDoc(doc(db, 'reviews/old1')));
  }
  await assertFails(getDoc(doc(anon(), 'reviews/old1')));
  await assertFails(getDoc(doc(alice(), 'reviews/old1')));
  await assertSucceeds(getDoc(doc(admin(), 'reviews/old1')));
});
test('nadie borra reseñas publicadas ni cupones desde el navegador', async () => {
  for (const db of [alice(), admin()]) {
    await assertFails(deleteDoc(doc(db, 'publicReviews/r0')));
    await assertFails(deleteDoc(doc(db, 'coupons/CS-AAAA-BBBB-CCCC')));
  }
});
test('claim admin con valor distinto de true (p. ej. "true") no da permisos', async () => {
  const fake = env.authenticatedContext('mallory', { admin: 'true' }).firestore();
  await assertFails(getDoc(doc(fake, 'adminLogs/l1')));
  await assertFails(getDoc(doc(fake, 'users/bob')));
});
test('una prueba privada no se puede borrar ni sustituir (ni por su dueño)', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await uploadBytes(ref(ctx.storage(), 'reviewProofs/alice/r1.png'), PNG, { contentType: 'image/png' });
  });
  const s = env.authenticatedContext('alice').storage();
  await assertFails(uploadBytes(ref(s, 'reviewProofs/alice/r1.png'), PNG, { contentType: 'image/png' }));
  await assertFails(deleteObject(ref(s, 'reviewProofs/alice/r1.png')));
});

/* ── Eliminación de reseñas: el registro deletedReviews solo lo lee el admin y nadie lo escribe ── */
test('deletedReviews: solo el admin lo lee; nadie lo escribe ni lo borra desde el navegador', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'deletedReviews/d1'), { uid: 'alice', reason: 'prueba', previousStatus: 'approved' });
  });
  await assertSucceeds(getDoc(doc(admin(), 'deletedReviews/d1')));
  await assertFails(getDoc(doc(alice(), 'deletedReviews/d1')));
  await assertFails(getDoc(doc(anon(), 'deletedReviews/d1')));
  for (const db of [alice(), admin(), anon()]) {
    await assertFails(setDoc(doc(db, 'deletedReviews/d2'), { uid: 'alice' }));
    await assertFails(updateDoc(doc(db, 'deletedReviews/d1'), { reason: 'x' }));
    await assertFails(deleteDoc(doc(db, 'deletedReviews/d1')));
  }
});
test('eliminar reseñas solo es posible con la Cloud Function: ni el admin borra reviews/publicReviews desde el navegador', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'reviews/rdel'), { uid: 'alice', status: 'approved', opinion: 'x' });
    await setDoc(doc(ctx.firestore(), 'publicReviews/rdel'), { opinion: 'x' });
  });
  for (const db of [alice(), admin()]) {
    await assertFails(deleteDoc(doc(db, 'reviews/rdel')));
    await assertFails(deleteDoc(doc(db, 'publicReviews/rdel')));
  }
});

/* ── Apariencia del perfil (solo estética) ── */
const LOOK = { theme: 'guarida', frame: 'cristal', banner: 'castillo', title: 'estratega' };
async function seedAlice(extra = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'users/alice'), { displayName: 'Alice', photoURL: '', bio: '', ...extra });
  });
}
test('apariencia: el usuario guarda y restaura la suya; el nombre se sigue pudiendo cambiar', async () => {
  await seedAlice();
  await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { appearance: LOOK, updatedAt: serverTimestamp() }));
  await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { displayName: 'Alicia', updatedAt: serverTimestamp() }));
  await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { appearance: { theme: 'aldea', frame: 'dorado', banner: 'aldea', title: 'ninguno' }, updatedAt: serverTimestamp() }));
});
test('apariencia: un usuario NO puede cambiar la de otro (ni leerla)', async () => {
  await assertFails(updateDoc(doc(alice(), 'users/bob'), { appearance: LOOK, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(doc(alice(), 'users/bob'), { displayName: 'Bob', appearance: LOOK, updatedAt: serverTimestamp() }, { merge: true }));
  await assertFails(updateDoc(doc(anon(), 'users/bob'), { appearance: LOOK, updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(doc(admin(), 'users/bob'), { appearance: LOOK, updatedAt: serverTimestamp() })); // ni el admin desde el navegador
});
test('apariencia: se rechazan valores desconocidos, claves extra, tipos erróneos o datos pesados', async () => {
  await seedAlice();
  const bad = [
    { ...LOOK, theme: 'inventado' },
    { ...LOOK, title: 'Campeón mundial' },
    { ...LOOK, extra: 'x' },
    { theme: 'aldea', frame: 'dorado', banner: 'aldea' },           // falta una clave
    { ...LOOK, frame: 123 },
    { ...LOOK, banner: 'data:image/png;base64,' + 'A'.repeat(5000) },
    'guarida'
  ];
  for (const appearance of bad) await assertFails(updateDoc(doc(alice(), 'users/alice'), { appearance, updatedAt: serverTimestamp() }));
  // no se puede borrar la apariencia con un valor no válido ni colarla al crear el perfil
  const carol = env.authenticatedContext('carol').firestore();
  await assertSucceeds(setDoc(doc(carol, 'users/carol'), { displayName: 'Carol', createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
  await env.withSecurityRulesDisabled(async (ctx) => { await deleteDoc(doc(ctx.firestore(), 'users/carol')); });
  await assertFails(setDoc(doc(carol, 'users/carol'), { displayName: 'Carol', appearance: LOOK, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
});
test('desbloqueos futuros: userUnlocks solo lo escribe el servidor y habilita opciones no gratuitas', async () => {
  await seedAlice();
  const special = { ...LOOK, frame: 'evento-prueba' };
  await assertFails(updateDoc(doc(alice(), 'users/alice'), { appearance: special, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(doc(alice(), 'userUnlocks/alice'), { items: ['frame:evento-prueba'] }));
  await env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore(), 'userUnlocks/alice'), { items: ['frame:evento-prueba'] }); });
  await assertSucceeds(getDoc(doc(alice(), 'userUnlocks/alice')));
  await assertFails(getDoc(doc(bob(), 'userUnlocks/alice')));
  await assertSucceeds(updateDoc(doc(alice(), 'users/alice'), { appearance: special, updatedAt: serverTimestamp() }));
  // el desbloqueo de Alice no sirve a Bob
  await assertFails(updateDoc(doc(bob(), 'users/bob'), { appearance: special, updatedAt: serverTimestamp() }));
});
