#!/usr/bin/env node
'use strict';
/**
 * OPCIONAL — Reseñas del sistema anterior.
 *
 * Antes, cualquier usuario escribía directamente en la colección "reviews"
 * (campos name, service, comment, imageUrl, ts) y se publicaban al instante.
 * Con las nuevas reglas esas reseñas dejan de verse porque no tienen estado.
 *
 * Este script las convierte al nuevo formato con status "pending" y
 * legacy: true, para que las revises en el panel y decidas cuáles aprobar.
 * Las reseñas legacy NUNCA cuentan para cupones (no tienen dueño verificado).
 *
 * Uso (simulación, no escribe nada):   node migrate-legacy-reviews.js
 * Uso (aplica los cambios):            node migrate-legacy-reviews.js --apply
 */
const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

async function main() {
  const apply = process.argv.includes('--apply');
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error('Falta GOOGLE_APPLICATION_CREDENTIALS.');
    process.exit(1);
  }
  initializeApp({ credential: applicationDefault(), projectId: 'pangea-clasharch' });
  const db = getFirestore();
  const snap = await db.collection('reviews').get();
  const legacy = snap.docs.filter(d => !d.get('status'));
  console.log(`Encontradas ${legacy.length} reseñas antiguas (de ${snap.size} en total).`);

  let batch = db.batch();
  let n = 0;
  for (const d of legacy) {
    const r = d.data();
    const update = {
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
      status: 'pending',
      flags: {},
      flagged: false,
      rewardEligible: false,
      couponId: null,
      legacy: true,
      createdAt: r.ts || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };
    console.log(` - ${d.id}: ${update.authorName} · ${update.serviceName}`);
    if (apply) {
      batch.set(d.ref, update, { merge: true });
      if (++n % 400 === 0) { await batch.commit(); batch = db.batch(); }
    }
  }
  if (apply && n % 400 !== 0) await batch.commit();
  console.log(apply ? '✅ Migración aplicada. Revísalas en Panel admin → Reseñas → Pendientes.' : 'Simulación terminada. Añade --apply para aplicar.');
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
