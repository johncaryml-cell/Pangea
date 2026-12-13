/**
 * Personalización del perfil (js/appearance.js) y contactos oficiales del pie de página.
 * No usa Firebase: comprueba el catálogo, que las reglas aceptan exactamente las mismas
 * opciones gratuitas y que index.html enlaza a los dos WhatsApp correctos.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..', '..');
const load = () => import(pathToFileURL(path.join(ROOT, 'js', 'appearance.js')).href);

test('catálogo: todas las opciones pedidas existen, con ids únicos y válidos', async () => {
  const A = await load();
  const names = k => A.CATALOG[k].map(o => o.name);
  for (const n of ['Aldea clásica', 'Ayuntamiento dorado', 'Guarida oscura', 'Reino legendario']) assert.ok(names('theme').includes(n), n);
  assert.ok(names('theme').some(n => /constructor/i.test(n)));
  assert.ok(names('theme').some(n => /neón|mágic/i.test(n)));
  for (const n of ['Marco de madera', 'Marco de piedra', 'Marco dorado', 'Marco de cristal mágico', 'Marco legendario']) assert.ok(names('frame').includes(n), n);
  for (const n of ['Aldea', 'Murallas', 'Castillo', 'Elixir', 'Oro']) assert.ok(names('banner').includes(n), n);
  assert.ok(names('banner').some(n => /batalla/i.test(n)));
  for (const n of ['Guerrero', 'Constructor experto', 'Estratega', 'Leyenda', 'Coleccionista', 'Maestro de aldeas']) assert.ok(names('title').includes(n), n);
  for (const k of A.KINDS) {
    const ids = A.CATALOG[k].map(o => o.id);
    assert.equal(new Set(ids).size, ids.length, `ids repetidos en ${k}`);
    for (const id of ids) assert.match(id, /^[a-z0-9-]{1,32}$/);
    assert.ok(ids.includes(A.DEFAULT_APPEARANCE[k]), `el valor por defecto de ${k} existe`);
  }
});

test('las opciones gratuitas del catálogo coinciden EXACTAMENTE con las que aceptan las reglas', async () => {
  const A = await load();
  const rules = fs.readFileSync(path.join(ROOT, 'firebase', 'firestore.rules'), 'utf8');
  const block = rules.match(/function freeCosmetics\(\)\s*\{\s*return\s*\{([\s\S]*?)\};\s*\}/);
  assert.ok(block, 'freeCosmetics() en firestore.rules');
  for (const k of A.KINDS) {
    const m = block[1].match(new RegExp(`'${k}':\\s*\\[([^\\]]*)\\]`));
    assert.ok(m, `lista ${k} en las reglas`);
    const ruleIds = [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
    assert.deepEqual(ruleIds, A.FREE_IDS[k], `las reglas y js/appearance.js no coinciden en ${k}`);
  }
});

test('normalizeAppearance: valores desconocidos, bloqueados o con otro tipo vuelven al valor por defecto', async () => {
  const A = await load();
  assert.deepEqual(A.normalizeAppearance(undefined), { ...A.DEFAULT_APPEARANCE });
  assert.deepEqual(A.normalizeAppearance({ theme: 'arcano', frame: 'xx', banner: 42, title: 'leyenda', extra: 'x' }),
    { theme: 'arcano', frame: A.DEFAULT_APPEARANCE.frame, banner: A.DEFAULT_APPEARANCE.banner, title: 'leyenda' });
  assert.ok(A.isDefaultAppearance({}));
  assert.ok(!A.isDefaultAppearance({ theme: 'guarida' }));
  // Estructura de desbloqueos: una opción con `unlock` solo se acepta si está en userUnlocks
  A.CATALOG.frame.push({ id: 'evento-prueba', name: 'Marco de evento', unlock: { label: 'Evento' } });
  try {
    assert.equal(A.isAvailable('frame', 'evento-prueba'), false);
    assert.equal(A.isAvailable('frame', 'evento-prueba', new Set(['frame:evento-prueba'])), true);
    assert.equal(A.normalizeAppearance({ frame: 'evento-prueba' }).frame, A.DEFAULT_APPEARANCE.frame);
  } finally { A.CATALOG.frame.pop(); }
});

test('la personalización es solo estética: ningún archivo de cupones/recompensas la usa', () => {
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.doesNotMatch(idx, /appearance|userUnlocks/, 'las Cloud Functions no leen ni escriben la apariencia');
  for (const f of ['admin.js', 'reviews.js', 'app.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'), /appearance\.js/, f);
  }
});

test('pie de página: CONTACTOS OFICIALES con los dos WhatsApp en formato internacional', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const footer = html.slice(html.indexOf('<footer class="site-footer">'), html.indexOf('</footer>'));
  assert.match(footer, /CONTACTOS OFICIALES/);
  const links = [...footer.matchAll(/<a class="footer-contact" href="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(links, ['https://wa.me/18295395068', 'https://wa.me/18099671463']);
  assert.match(footer, /\+1 829-539-5068/, 'se conserva el número existente');
  assert.match(footer, /\+1 809-967-1463/, 'se añade el nuevo número');
  assert.equal((footer.match(/WhatsApp oficial/g) || []).length, 2, 'ambos identificados como oficiales');
  assert.equal((footer.match(/target="_blank" rel="noopener"/g) || []).length, 2);
  // Los demás enlaces de WhatsApp de la web siguen apuntando al número existente
  assert.match(fs.readFileSync(path.join(ROOT, 'js', 'ui.js'), 'utf8'), /WA_NUMBER = '18295395068'/);
});
