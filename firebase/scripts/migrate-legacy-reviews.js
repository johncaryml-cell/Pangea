#!/usr/bin/env node
'use strict';
/**
 * OPCIONAL — Reseñas del sistema anterior.
 *
 * NO es necesario ejecutarlo: el backend y el panel ya tratan las reseñas sin
 * campo "status" como antiguas pendientes de verificación (ver GUIA.md §8).
 *
 * Antes, cualquier usuario escribía directamente en la colección "reviews"
 * (campos name, service, comment, imageUrl, ts) y se publicaban al instante.
 * Este script les AÑADE el formato nuevo (status "pending", legacy: true…)
 * para que las revises en el panel y decidas cuáles aprobar.
 *
 * PROTECCIÓN DE DATOS:
 *  - No borra documentos ni imágenes.
 *  - No cambia identificadores ni crea documentos nuevos (no hay duplicados).
 *  - Solo AÑADE campos que no existen: ningún campo original se sobrescribe.
 *  - No aprueba nada: todas quedan "pending".
 *  - Las reseñas legacy NUNCA cuentan para cupones (no tienen dueño verificado).
 *
 * Uso (simulación, no escribe nada):   node migrate-legacy-reviews.js
 * Uso (aplica los cambios):            node migrate-legacy-reviews.js --apply
 */

/** Criterio único (igual que el backend): reseña antigua = sin campo "status". */
function isLegacyUnreviewed(r) {
  return !!r && (r.status === undefined || r.status === null);
}

/**
 * Campos que se AÑADEN a una reseña antigua. Lógica pura (se prueba sin Firebase).
 * `now` es el valor para updatedAt / createdAt de respaldo (FieldValue.serverTimestamp()).
 */
function legacyAdditions(r, now) {
  const proposed = {
    uid: null,
    userEmail: null,
    authorName: String(r.name || 'Cliente').slice(0, 40),
    serviceId: null,
    serviceName: String(r.service || 'Servicio general').slice(0, 80),
    serviceDescription: '',
    opinion: String(r.comment || '').slice(0, 1200),
    imagePath: null,
    imageUrl: typeof r.imageUrl === 'string' ? r.imageUrl : null,
    imageHash: null,
    flags: {},
    flagged: false,
    couponId: null,
    createdAt: r.ts || now,
    updatedAt: now
  };
  const additions = {};
  for (const [k, v] of Object.entries(proposed)) if (!(k in r)) additions[k] = v;
  // Estos tres se fijan siempre: "status" no existía (por eso es antigua) y la reseña
  // antigua nunca puede contar para cupones.
  additions.status = 'pending';
  additions.legacy = true;
  additions.rewardEligible = false;
  const kept = Object.keys(proposed).filter(k => k in r);
  return { additions, kept };
}

async function main() {
  const { initializeApp, applicationDefault } = require('firebase-admin/app');
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const apply = process.argv.includes('--apply');
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error('Falta GOOGLE_APPLICATION_CREDENTIALS.');
    process.exit(1);
  }
  initializeApp({ credential: applicationDefault(), projectId: 'pangea-clasharch' });
  const db = getFirestore();
  const snap = await db.collection('reviews').get();
  const legacy = snap.docs.filter(d => isLegacyUnreviewed(d.data()));
  console.log(`Encontradas ${legacy.length} reseñas antiguas (de ${snap.size} en total).`);

  let batch = db.batch();
  let n = 0;
  for (const d of legacy) {
    const r = d.data();
    const { additions, kept } = legacyAdditions(r, FieldValue.serverTimestamp());
    console.log(` - ${d.id}: ${String(r.name || 'Cliente').slice(0, 40)} · ${String(r.service || '—').slice(0, 80)}` +
      (kept.length ? `  (campos originales conservados: ${kept.join(', ')})` : ''));
    if (apply) {
      batch.update(d.ref, additions); // update(): solo los campos indicados; el resto del documento no se toca
      if (++n % 400 === 0) { await batch.commit(); batch = db.batch(); }
    }
  }
  if (apply && n % 400 !== 0) await batch.commit();
  console.log(apply ? '✅ Migración aplicada. Revísalas en Panel admin → Reseñas → Pendientes.' : 'Simulación terminada. Añade --apply para aplicar.');
}

module.exports = { isLegacyUnreviewed, legacyAdditions };

if (require.main === module) {
  main().catch(e => { console.error('Error:', e.message); process.exit(1); });
}
