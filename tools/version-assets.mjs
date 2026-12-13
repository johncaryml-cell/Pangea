#!/usr/bin/env node
/**
 * VERSIONADO DE JS Y CSS (evita que el navegador ejecute código antiguo)
 *
 * El dominio de producción sirve js/*.js y css/*.css con caché de navegador de
 * 4 horas (Cache-Control: max-age=14400, ajuste "Browser Cache TTL" de la zona de
 * Cloudflare). Con URLs fijas (js/admin.js), tras publicar una versión nueva el
 * navegador sigue usando la antigua hasta 4 horas, incluso tras Ctrl+Shift+R
 * para los módulos que se cargan bajo demanda (admin.js, profile.js, editor.js).
 *
 * Este script calcula una huella del contenido de todos los JS y CSS y la añade
 * como ?v=<huella> a cada referencia local (index.html y los import entre módulos).
 * Cada publicación con cambios usa URLs nuevas, así que ninguna caché puede servir
 * un archivo antiguo. TODOS los módulos usan la misma huella: cada módulo se carga
 * una sola vez (dos URLs distintas del mismo módulo crearían dos copias).
 *
 * Uso (desde la raíz del repositorio), después de cambiar cualquier archivo de js/ o css/:
 *   node tools/version-assets.mjs           → actualiza las referencias
 *   node tools/version-assets.mjs --check   → solo comprueba (lo usa npm test)
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const V = /\?v=[0-9a-f]{10}/g;

const jsFiles = readdirSync(join(ROOT, 'js')).filter(f => f.endsWith('.js')).sort();
const cssFiles = readdirSync(join(ROOT, 'css')).filter(f => f.endsWith('.css')).sort();
const HTML = ['index.html'];

export function computeVersion(root = ROOT) {
  const h = createHash('sha256');
  for (const f of [...jsFiles.map(f => 'js/' + f), ...cssFiles.map(f => 'css/' + f)]) {
    h.update(f + '\0' + readFileSync(join(root, f), 'utf8').replace(V, '') + '\0');
  }
  return h.digest('hex').slice(0, 10);
}

/** Devuelve el texto con todas las referencias locales a JS/CSS versionadas con `ver`. */
export function stamp(file, text, ver) {
  const q = `?v=${ver}`;
  if (file.endsWith('.html')) {
    return text.replace(/((?:src|href)=")((?:js|css)\/[a-z0-9-]+\.(?:js|css))(?:\?v=[0-9a-f]{10})?(")/g, `$1$2${q}$3`);
  }
  return text
    // import ... from './x.js'   ·   import('./x.js')
    .replace(/((?:from|import\()\s*')(\.\/[a-z0-9-]+\.js)(?:\?v=[0-9a-f]{10})?(')/g, `$1$2${q}$3`)
    // hojas de estilo que añade un módulo (editor.js → css/editor.css)
    .replace(/(href\s*=\s*')(css\/[a-z0-9-]+\.css)(?:\?v=[0-9a-f]{10})?(')/g, `$1$2${q}$3`);
}

function run() {
  const check = process.argv.includes('--check');
  const ver = computeVersion();
  const stale = [];
  for (const f of [...HTML, ...jsFiles.map(f => 'js/' + f)]) {
    const p = join(ROOT, f);
    const before = readFileSync(p, 'utf8');
    const after = stamp(f, before, ver);
    if (after !== before) {
      stale.push(f);
      if (!check) writeFileSync(p, after);
    }
  }
  if (check) {
    if (stale.length) {
      console.error(`Versión de JS/CSS desactualizada en: ${stale.join(', ')}.\nEjecuta: node tools/version-assets.mjs`);
      process.exit(1);
    }
    console.log(`JS/CSS versionados correctamente (v=${ver}).`);
  } else {
    console.log(stale.length ? `Actualizado a v=${ver}: ${stale.join(', ')}` : `Ya estaba al día (v=${ver}).`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) run();
