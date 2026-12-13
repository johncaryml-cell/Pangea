#!/usr/bin/env node
'use strict';
/**
 * AUDITORÍA DE RESEÑAS — SOLO LECTURA (no escribe, no borra, no modifica nada).
 *
 * Comprueba qué hay realmente en Firestore y Storage:
 *   - cuántos documentos tiene la colección "reviews" y en qué estado están,
 *   - cuáles son reseñas del sistema anterior (index1.html) sin revisar,
 *   - qué campos tiene cada una (nombre, servicio, comentario, fecha, imagen),
 *   - si la imagen de cada reseña antigua sigue existiendo en Storage,
 *   - si ya existe su copia publicada en "publicReviews" (para evitar duplicados).
 *
 * Uso:
 *   cd firebase/scripts && npm install
 *   GOOGLE_APPLICATION_CREDENTIALS=/ruta/clave.json node audit-legacy-reviews.js
 *   GOOGLE_APPLICATION_CREDENTIALS=/ruta/clave.json node audit-legacy-reviews.js --csv > reseñas-antiguas.csv
 */
const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');

const PROJECT = 'pangea-clasharch';
const BUCKET = 'pangea-clasharch.firebasestorage.app';

function storagePathFromUrl(url) {
  // https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<ruta-codificada>?alt=media&token=...
  const m = /\/o\/([^?]+)/.exec(url || '');
  return m ? decodeURIComponent(m[1]) : null;
}
const fmt = (ts) => (ts && ts.toDate ? ts.toDate().toISOString().slice(0, 16).replace('T', ' ') : '—');
const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;

async function main() {
  const asCsv = process.argv.includes('--csv');
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error('Falta GOOGLE_APPLICATION_CREDENTIALS (ruta al JSON de la cuenta de servicio).');
    process.exit(1);
  }
  initializeApp({ credential: applicationDefault(), projectId: PROJECT, storageBucket: BUCKET });
  const db = getFirestore();
  const bucket = getStorage().bucket();

  const [reviews, published] = await Promise.all([db.collection('reviews').get(), db.collection('publicReviews').get()]);
  const publishedIds = new Set(published.docs.map(d => d.id));

  const byStatus = {};
  const legacy = [];
  for (const d of reviews.docs) {
    const r = d.data();
    const st = r.status == null ? '(sin estado = sistema anterior)' : r.status + (r.legacy ? ' (antigua)' : '');
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (r.status == null || (r.legacy && r.status === 'pending')) legacy.push({ id: d.id, ...r });
  }

  // ¿Sigue existiendo la imagen de cada reseña antigua?
  for (const r of legacy) {
    const path = storagePathFromUrl(r.imageUrl);
    r._imagePath = path;
    r._imageExists = path ? (await bucket.file(path).exists())[0] : false;
    r._published = publishedIds.has(r.id);
    r._missing = [
      !(r.name || r.authorName) && 'nombre',
      !(r.service || r.serviceName) && 'servicio',
      !(r.comment || r.opinion) && 'comentario',
      !(r.ts || r.createdAt) && 'fecha',
      !r.imageUrl && 'imagen',
      r.imageUrl && !r._imageExists && 'imagen (el archivo ya no existe en Storage)'
    ].filter(Boolean);
  }

  if (asCsv) {
    console.log(['id', 'nombre', 'servicio', 'comentario', 'fecha', 'imageUrl', 'imagen_existe', 'ya_publicada', 'faltan'].join(','));
    for (const r of legacy) {
      console.log([r.id, r.name || r.authorName, r.service || r.serviceName, r.comment || r.opinion, fmt(r.ts || r.createdAt),
        r.imageUrl, r._imageExists ? 'sí' : 'no', r._published ? 'sí' : 'no', r._missing.join(' | ')].map(csvCell).join(','));
    }
    return;
  }

  console.log(`\nColección "reviews": ${reviews.size} documento(s)`);
  for (const [k, v] of Object.entries(byStatus)) console.log(`  · ${k}: ${v}`);
  console.log(`Colección "publicReviews" (lo que se ve en la web): ${published.size} documento(s)\n`);

  if (!legacy.length) {
    console.log('No se encontraron reseñas antiguas sin revisar.');
    if (reviews.size === 0) {
      console.log('⚠️  La colección "reviews" está VACÍA. Si antes tenía documentos, fueron eliminados.');
      console.log('    Revisa la recuperación a un momento dado (PITR) y las copias de seguridad en Google Cloud Console → Firestore → Recuperación ante desastres.');
    }
    return;
  }

  const complete = legacy.filter(r => !r._missing.length);
  console.log(`Reseñas antiguas sin revisar: ${legacy.length}`);
  console.log(`  ✅ Completas (nombre, servicio, comentario, fecha e imagen existente): ${complete.length}`);
  console.log(`  ⚠️  Necesitan revisión manual (les falta algún dato o la imagen): ${legacy.length - complete.length}`);
  console.log(`  Ya publicadas en publicReviews (no se duplicarán): ${legacy.filter(r => r._published).length}\n`);
  for (const r of legacy) {
    console.log(`- ${r.id} · ${r.name || r.authorName || '(sin nombre)'} · ${r.service || r.serviceName || '(sin servicio)'} · ${fmt(r.ts || r.createdAt)}`);
    console.log(`    "${String(r.comment || r.opinion || '').slice(0, 90)}"`);
    console.log(`    Imagen: ${r.imageUrl ? (r._imageExists ? 'sí (existe)' : 'URL guardada, pero el archivo NO existe') : 'no tiene'}${r._missing.length ? ' · Falta: ' + r._missing.join(', ') : ''}`);
  }
  console.log('\nEste script no ha modificado nada. Revisa y aprueba o rechaza cada una en Panel admin → Reseñas → «📦 Antiguas sin revisar».');
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
