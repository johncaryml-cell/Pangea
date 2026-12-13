#!/usr/bin/env node
/**
 * COMPROBACIÓN TRAS DESPLEGAR: ¿cada función callable es invocable desde la web?
 *
 * Las funciones callable deben aceptar llamadas públicas (allUsers → roles/run.invoker):
 * la seguridad está DENTRO de cada función (token verificado y claim admin). Si a una le
 * falta ese permiso, Google responde 403 sin cabeceras CORS y la web solo ve «internal».
 * La CLI de Firebase asigna el permiso al CREAR una función callable v2, pero NO al
 * actualizarla: si falló al crearla, volver a desplegar no lo corrige.
 *
 * Qué hace: para cada función onCall de firebase/functions/index.js envía una petición
 * preflight (OPTIONS) y una llamada SIN sesión. Una función sana responde 401
 * «Debes iniciar sesión» desde su propio código. No usa credenciales, no lee ni escribe datos.
 *
 * Uso:  node tools/check-functions.mjs [--project pangea-clasharch] [--region us-central1] [--origin https://pangeaclasharch.site]
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
const project = arg('project', 'pangea-clasharch');
const region = arg('region', 'us-central1');
const origin = arg('origin', 'https://pangeaclasharch.site');

const src = readFileSync(join(ROOT, 'firebase/functions/index.js'), 'utf8');
const names = [...src.matchAll(/^exports\.(\w+) = onCall\(/gm)].map(m => m[1]);

let bad = 0;
for (const name of names) {
  const url = `https://${region}-${project}.cloudfunctions.net/${name}`;
  let verdict;
  try {
    const pre = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } });
    const post = await fetch(url, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{"data":{}}' });
    const body = await post.text();
    const cors = pre.headers.get('access-control-allow-origin');
    if (post.status === 401 && /UNAUTHENTICATED/.test(body) && cors) verdict = 'OK (pública; exige sesión en su código)';
    else if (post.status === 403 || pre.status === 403) verdict = 'NO ACCESIBLE: 403 de Google (falta allUsers → roles/run.invoker)';
    else if (post.status === 404) verdict = 'NO DESPLEGADA (404)';
    else verdict = `RESPUESTA INESPERADA (preflight ${pre.status}, llamada ${post.status}, CORS ${cors ? 'sí' : 'no'})`;
  } catch (e) {
    verdict = 'SIN CONEXIÓN: ' + (e.cause ? e.cause.code || e.cause.message : e.message);
  }
  if (!verdict.startsWith('OK')) bad++;
  console.log(`${verdict.startsWith('OK') ? '✔' : '✘'} ${name.padEnd(18)} ${verdict}`);
  if (verdict.startsWith('NO ACCESIBLE')) {
    console.log(`    Corrección (una vez, con una cuenta Propietario o Administrador de Cloud Run del proyecto):`);
    console.log(`    gcloud functions add-invoker-policy-binding ${name} --region=${region} --member=allUsers --project=${project}`);
  }
}
console.log(bad ? `\n${bad} función(es) con problemas.` : `\nLas ${names.length} funciones callable responden correctamente.`);
process.exit(bad ? 1 : 0);
