'use strict';
/**
 * ════════════════════════════════════════════════════════════════
 *  CLASH SERVICES — Cloud Functions (Firebase, 2.ª generación)
 *
 *  Todas las operaciones sensibles pasan por aquí. El Admin SDK se salta
 *  las reglas de Firestore, por eso CADA función verifica por sí misma:
 *    1. que el usuario está autenticado (token verificado y no revocado),
 *    2. que tiene el claim  admin: true  cuando la acción es administrativa,
 *    3. que los datos reales de Firestore permiten la operación.
 *  Nunca se usa información del navegador para decidir si un cupón es
 *  válido o si alguien merece una recompensa.
 * ════════════════════════════════════════════════════════════════
 */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');

const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getStorage } = require('firebase-admin/storage');

const L = require('./src/logic');
const { SERVICES } = require('./src/services');

initializeApp();
const db = getFirestore();

setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

/** Secreto para firmar cupones. Se crea con:  firebase functions:secrets:set COUPON_HMAC_SECRET */
const COUPON_SECRET = defineSecret('COUPON_HMAC_SECRET');

const DAY_MS = 24 * 60 * 60 * 1000;
const CALL_OPTS = { cors: true };

/* ════════════════════════════════════════════════════
   Utilidades de seguridad y registro
════════════════════════════════════════════════════ */
function reqIp(req) {
  try { return req.rawRequest && (req.rawRequest.ip || req.rawRequest.headers['x-forwarded-for'] || null); }
  catch (_) { return null; }
}

async function logSecurity(type, req, details = {}) {
  try {
    await db.collection('securityEvents').add({
      type,
      uid: (req && req.auth && req.auth.uid) || null,
      email: (req && req.auth && req.auth.token && req.auth.token.email) || null,
      ip: req ? reqIp(req) : null,
      details,
      at: FieldValue.serverTimestamp()
    });
  } catch (e) { logger.error('No se pudo registrar evento de seguridad', e); }
}

function adminLogDoc(actor, action, target, details = {}) {
  return {
    action, target, details,
    adminUid: actor.uid, adminEmail: actor.email || null,
    at: FieldValue.serverTimestamp()
  };
}

function couponEventDoc(code, type, actor, details = {}) {
  return {
    code, type, details,
    byUid: actor ? actor.uid : 'system',
    byEmail: actor ? (actor.email || null) : null,
    at: FieldValue.serverTimestamp()
  };
}

/**
 * Verifica el token de nuevo con checkRevoked=true: si la cuenta fue
 * deshabilitada o se le quitaron los permisos, la operación se rechaza
 * aunque el navegador aún tenga un token antiguo.
 */
async function verifyCaller(req, { admin = false, action } = {}) {
  if (!req.auth || !req.auth.uid) {
    await logSecurity('unauthenticated_call', req, { action });
    throw new HttpsError('unauthenticated', 'Debes iniciar sesión.');
  }
  let token = req.auth.token;
  const header = (req.rawRequest && req.rawRequest.headers && req.rawRequest.headers.authorization) || '';
  const idToken = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (idToken) {
    try {
      token = await getAuth().verifyIdToken(idToken, true);
    } catch (e) {
      await logSecurity('revoked_or_disabled_token', req, { action, code: e.code || String(e) });
      throw new HttpsError('unauthenticated', 'Tu sesión ya no es válida. Vuelve a iniciar sesión.');
    }
  }
  if (admin && token.admin !== true) {
    await logSecurity('unauthorized_admin_call', req, { action });
    throw new HttpsError('permission-denied', 'Acción reservada a administradores.');
  }
  return { uid: token.uid || req.auth.uid, email: token.email || null, isAdmin: token.admin === true };
}

/** Límite de frecuencia por clave (transaccional: resiste peticiones simultáneas). */
async function rateLimit(key, max, windowMs) {
  const ref = db.collection('rateLimits').doc(key);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    let windowStart = snap.exists ? snap.get('windowStart') : 0;
    let count = snap.exists ? snap.get('count') : 0;
    if (!windowStart || now - windowStart > windowMs) { windowStart = now; count = 0; }
    if (count >= max) return false;
    tx.set(ref, { windowStart, count: count + 1, updatedAt: FieldValue.serverTimestamp() });
    return true;
  });
}

async function enforceRate(req, key, max, windowMs, action) {
  const ok = await rateLimit(key, max, windowMs);
  if (!ok) {
    await logSecurity('rate_limited', req, { action });
    throw new HttpsError('resource-exhausted', 'Demasiadas solicitudes. Espera un momento e inténtalo de nuevo.');
  }
}

function requireId(v, label = 'id') {
  if (!L.isSafeDocId(v)) throw new HttpsError('invalid-argument', `Identificador no válido (${label}).`);
  return v;
}

function extOf(path) {
  const m = /\.([a-z0-9]+)$/i.exec(path || '');
  return m ? m[1].toLowerCase() : 'jpg';
}

const STATE_MESSAGES = {
  valid: 'Cupón válido y disponible.',
  used: 'Este cupón ya fue utilizado.',
  expired: 'Este cupón está caducado.',
  invalidated: 'Este cupón fue invalidado.',
  tampered: 'El cupón no supera la verificación de autenticidad (posible manipulación).',
  not_found: 'El código no existe: es inexistente o falso.'
};

/* ════════════════════════════════════════════════════
   RESEÑAS
════════════════════════════════════════════════════ */

/**
 * submitReview — el cliente sube la imagen a reviewUploads/{uid}/… y
 * después llama a esta función. Aquí se valida todo y se crea la reseña
 * en estado "pending". El cliente NO puede escribir en la colección reviews.
 */
exports.submitReview = onCall({ ...CALL_OPTS, memory: '512MiB', timeoutSeconds: 60 }, async (req) => {
  const caller = await verifyCaller(req, { action: 'submitReview' });
  const check = L.validateReviewInput(req.data || {}, caller.uid);
  if (!check.ok) throw new HttpsError('invalid-argument', check.errors.join(' '));
  const input = check.value;

  await enforceRate(req, `review_${caller.uid}`, L.LIMITS.REVIEWS_PER_DAY, DAY_MS, 'submitReview');

  const pending = await db.collection('reviews')
    .where('uid', '==', caller.uid).where('status', '==', 'pending').get();
  if (pending.size >= L.LIMITS.MAX_PENDING) {
    throw new HttpsError('failed-precondition', 'Tienes demasiadas reseñas pendientes. Espera a que se revisen.');
  }
  if (pending.docs.some(d => d.get('serviceId') === input.serviceId)) {
    throw new HttpsError('already-exists', 'Ya tienes una reseña pendiente de revisión para este servicio.');
  }

  const bucket = getStorage().bucket();
  const upload = bucket.file(input.uploadPath);
  const [exists] = await upload.exists();
  if (!exists) throw new HttpsError('failed-precondition', 'No se encontró la imagen de prueba. Súbela de nuevo.');

  const [meta] = await upload.getMetadata();
  const size = Number(meta.size || 0);
  if (size < L.LIMITS.MIN_IMAGE_BYTES || size > L.LIMITS.MAX_IMAGE_BYTES) {
    await upload.delete().catch(() => {});
    throw new HttpsError('invalid-argument', 'La imagen debe pesar entre 1 KB y 5 MB.');
  }
  const [buf] = await upload.download();
  const type = L.detectImageType(buf);
  if (!type) {
    await upload.delete().catch(() => {});
    await logSecurity('invalid_image_content', req, { uploadPath: input.uploadPath, contentType: meta.contentType });
    throw new HttpsError('invalid-argument', 'El archivo no es una imagen válida (JPG, PNG, WEBP o GIF).');
  }

  const imageHash = L.sha256(buf);
  const opinionHash = L.textFingerprint(input.opinion);
  const flags = {};

  const sameImage = await db.collection('reviews').where('imageHash', '==', imageHash).limit(10).get();
  for (const d of sameImage.docs) {
    if (d.get('status') === 'rejected') continue;
    if (d.get('uid') === caller.uid) {
      await upload.delete().catch(() => {});
      await logSecurity('duplicate_review_image', req, { otherReview: d.id });
      throw new HttpsError('already-exists', 'Ya enviaste una reseña con esta misma imagen de prueba.');
    }
    flags.duplicateImageOf = d.id;
  }
  const sameText = await db.collection('reviews').where('opinionHash', '==', opinionHash).limit(10).get();
  for (const d of sameText.docs) {
    if (d.get('status') !== 'rejected') { flags.duplicateTextOf = d.id; break; }
  }

  const reviewRef = db.collection('reviews').doc();
  const imagePath = `reviewProofs/${caller.uid}/${reviewRef.id}.${type.ext}`;
  // Se mueve la imagen a una ruta ligada a ESTA reseña: no puede reutilizarse.
  await upload.copy(bucket.file(imagePath));
  await bucket.file(imagePath).setMetadata({ contentType: type.mime, metadata: { reviewId: reviewRef.id, uid: caller.uid } });
  await upload.delete().catch(() => {});

  await reviewRef.set({
    uid: caller.uid,
    userEmail: caller.email,
    authorName: input.authorName,
    serviceId: input.serviceId,
    serviceName: SERVICES[input.serviceId],
    serviceDescription: input.serviceDescription,
    opinion: input.opinion,
    imagePath,
    imageHash,
    opinionHash,
    imageContentType: type.mime,
    status: 'pending',
    flags,
    flagged: Object.keys(flags).length > 0,
    rewardEligible: false,
    couponId: null,
    legacy: false,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });

  if (flags.duplicateImageOf) await logSecurity('review_image_reused_by_other_user', req, { reviewId: reviewRef.id, ...flags });
  return { reviewId: reviewRef.id, status: 'pending', flagged: Object.keys(flags).length > 0 };
});

/**
 * approveReview — admin. Publica la reseña y, si el usuario reúne 3 reseñas
 * aprobadas, elegibles y sin usar de 3 servicios diferentes, emite un cupón
 * en la MISMA transacción (no se puede emitir dos veces por las mismas reseñas).
 */
exports.approveReview = onCall({ ...CALL_OPTS, secrets: [COUPON_SECRET] }, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'approveReview' });
  const reviewId = requireId(req.data && req.data.reviewId, 'reviewId');
  const publishImage = !(req.data && req.data.publishImage === false);
  const reviewRef = db.collection('reviews').doc(reviewId);

  const pre = await reviewRef.get();
  if (!pre.exists) throw new HttpsError('not-found', 'La reseña no existe.');
  const r0 = pre.data();
  if (r0.status !== 'pending') throw new HttpsError('failed-precondition', 'La reseña ya fue moderada.');

  // Copia pública de la imagen (fuera de la transacción; es idempotente)
  const bucket = getStorage().bucket();
  let publicImagePath = null;
  let publicImageUrl = null;
  if (publishImage) {
    if (r0.imagePath) {
      publicImagePath = `publicReviews/${reviewId}.${extOf(r0.imagePath)}`;
      await bucket.file(r0.imagePath).copy(bucket.file(publicImagePath));
    } else if (r0.legacy && typeof r0.imageUrl === 'string' && r0.imageUrl.startsWith('https://firebasestorage.googleapis.com/')) {
      publicImageUrl = r0.imageUrl;
    }
  }

  let ownerName = r0.authorName;
  let avatarUrl = null;
  let ownerEmail = r0.userEmail || null;
  if (r0.uid) {
    const u = await db.collection('users').doc(r0.uid).get();
    if (u.exists) {
      ownerName = u.get('displayName') || ownerName;
      const p = u.get('photoURL');
      if (typeof p === 'string' && p.startsWith('https://firebasestorage.googleapis.com/')) avatarUrl = p;
    }
    try { ownerEmail = (await getAuth().getUser(r0.uid)).email || ownerEmail; } catch (_) { /* usuario borrado */ }
  }

  const secret = COUPON_SECRET.value();
  const result = await db.runTransaction(async (tx) => {
    // ── Lecturas ──
    const snap = await tx.get(reviewRef);
    const r = snap.data();
    if (r.status !== 'pending') throw new HttpsError('failed-precondition', 'La reseña ya fue moderada.');

    let eligible = !r.legacy && typeof r.uid === 'string' && !!r.imageHash &&
                   !(r.flags && (r.flags.duplicateImageOf || r.flags.duplicateTextOf));
    let selection = null;
    let couponRef = null;

    if (eligible) {
      const dup = await tx.get(db.collection('reviews')
        .where('imageHash', '==', r.imageHash).where('status', '==', 'approved').limit(1));
      if (!dup.empty) eligible = false;
    }
    if (eligible) {
      const q = await tx.get(db.collection('reviews')
        .where('uid', '==', r.uid).where('status', '==', 'approved')
        .where('rewardEligible', '==', true).where('couponId', '==', null));
      const candidates = q.docs.map(d => ({ id: d.id, ...d.data() }));
      candidates.push({ id: reviewId, ...r, status: 'approved', rewardEligible: true, moderatedAt: Date.now() });
      selection = L.selectRewardReviews(candidates);
      if (selection) {
        for (let i = 0; i < 5 && !couponRef; i++) {
          const ref = db.collection('coupons').doc(L.generateCouponCode());
          const s = await tx.get(ref);
          if (!s.exists) couponRef = ref;
        }
        if (!couponRef) throw new HttpsError('internal', 'No se pudo generar un código único. Reintenta.');
      }
    }

    // ── Escrituras ──
    tx.update(reviewRef, {
      status: 'approved',
      rewardEligible: eligible,
      publicImage: !!(publicImagePath || publicImageUrl),
      moderatedAt: FieldValue.serverTimestamp(),
      moderatedBy: caller.uid,
      moderatedByEmail: caller.email,
      updatedAt: FieldValue.serverTimestamp()
    });
    tx.set(db.collection('publicReviews').doc(reviewId), {
      authorName: r.authorName,
      avatarUrl,
      serviceId: r.serviceId || null,
      serviceName: r.serviceName || (SERVICES[r.serviceId] || 'Servicio'),
      serviceDescription: r.serviceDescription || '',
      opinion: r.opinion || '',
      imagePath: publicImagePath,
      imageUrl: publicImageUrl,
      legacy: !!r.legacy,
      createdAt: r.createdAt || FieldValue.serverTimestamp(),
      approvedAt: FieldValue.serverTimestamp()
    });

    let couponCode = null;
    if (couponRef && selection) {
      couponCode = couponRef.id;
      const createdAtMs = Date.now();
      const expiresAtMs = createdAtMs + L.COUPON.VALIDITY_MS;
      const signature = L.signCoupon(secret, {
        code: couponCode, uid: r.uid, discountPercent: L.COUPON.DISCOUNT_PERCENT, createdAtMs, expiresAtMs
      });
      tx.create(couponRef, {
        code: couponCode,
        uid: r.uid,
        ownerName,
        ownerEmail,
        discountPercent: L.COUPON.DISCOUNT_PERCENT,
        validityDays: L.COUPON.VALIDITY_DAYS,
        appliesTo: 'next_purchase',
        singleUse: true,
        status: 'available',
        issuer: 'system:approveReview',
        signatureVersion: L.COUPON.SIGNATURE_VERSION,
        signature,
        sourceReviewIds: selection.map(s => s.id),
        sourceServiceIds: selection.map(s => s.serviceId),
        createdAt: Timestamp.fromMillis(createdAtMs),
        expiresAt: Timestamp.fromMillis(expiresAtMs),
        usedAt: null, usedBy: null, usedByEmail: null, usedNote: null,
        invalidatedAt: null, invalidatedBy: null, invalidatedByEmail: null, invalidationReason: null
      });
      for (const s of selection) {
        tx.update(db.collection('reviews').doc(s.id), { couponId: couponCode, rewardedAt: FieldValue.serverTimestamp() });
      }
      tx.set(db.collection('couponEvents').doc(), couponEventDoc(couponCode, 'created', null, {
        triggeredByReview: reviewId, approvedBy: caller.uid, sourceReviewIds: selection.map(s => s.id)
      }));
    }

    tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'review.approve', reviewId, {
      rewardEligible: eligible, couponCode, publishImage
    }));
    return { couponCode, rewardEligible: eligible };
  });

  return { ok: true, reviewId, ...result };
});

/**
 * rejectReview — admin. Rechaza una reseña pendiente, o retira una ya
 * aprobada siempre que todavía no haya generado un cupón.
 */
exports.rejectReview = onCall(CALL_OPTS, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'rejectReview' });
  const reviewId = requireId(req.data && req.data.reviewId, 'reviewId');
  const reason = L.cleanReason(req.data && req.data.reason, L.LIMITS.REASON);
  if (!reason) throw new HttpsError('invalid-argument', 'Indica un motivo (3–300 caracteres).');

  const reviewRef = db.collection('reviews').doc(reviewId);
  const publicRef = db.collection('publicReviews').doc(reviewId);
  const previous = await db.runTransaction(async (tx) => {
    const snap = await tx.get(reviewRef);
    if (!snap.exists) throw new HttpsError('not-found', 'La reseña no existe.');
    const r = snap.data();
    if (r.status === 'rejected') throw new HttpsError('failed-precondition', 'La reseña ya está rechazada.');
    if (r.status === 'approved' && r.couponId) {
      throw new HttpsError('failed-precondition', `Esta reseña ya generó el cupón ${r.couponId}. Invalida el cupón si es necesario.`);
    }
    const pub = await tx.get(publicRef);
    tx.update(reviewRef, {
      status: 'rejected',
      rewardEligible: false,
      rejectionReason: reason,
      moderatedAt: FieldValue.serverTimestamp(),
      moderatedBy: caller.uid,
      moderatedByEmail: caller.email,
      updatedAt: FieldValue.serverTimestamp()
    });
    if (pub.exists) tx.delete(publicRef);
    tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'review.reject', reviewId, { reason, previousStatus: r.status }));
    return { status: r.status, publicImagePath: pub.exists ? pub.get('imagePath') : null };
  });
  if (previous.publicImagePath) {
    await getStorage().bucket().file(previous.publicImagePath).delete().catch(() => {});
  }
  return { ok: true, reviewId, previousStatus: previous.status };
});

/* ════════════════════════════════════════════════════
   CUPONES
════════════════════════════════════════════════════ */

/** verifyCoupon — admin. Consulta Firestore y comprueba la firma del servidor. */
exports.verifyCoupon = onCall({ ...CALL_OPTS, secrets: [COUPON_SECRET] }, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'verifyCoupon' });
  await enforceRate(req, `verify_${caller.uid}`, 120, 60 * 1000, 'verifyCoupon');

  const raw = String((req.data && req.data.code) || '').slice(0, 60);
  const code = L.normalizeCouponCode(raw);
  const now = Date.now();
  let data = null;
  if (code) {
    const snap = await db.collection('coupons').doc(code).get();
    data = snap.exists ? snap.data() : null;
  }
  const ev = L.evaluateCoupon(data, now, COUPON_SECRET.value());

  await db.collection('adminLogs').add(adminLogDoc(caller, 'coupon.verify', code || raw, { state: ev.state }));
  if (ev.state === 'not_found' || ev.state === 'tampered') {
    await logSecurity(ev.state === 'tampered' ? 'coupon_tampered_detected' : 'coupon_not_found', req, { code: code || raw });
  }

  if (!data) {
    return { code: code || raw, exists: false, state: 'not_found', message: STATE_MESSAGES.not_found, canRedeem: false };
  }
  return {
    code: data.code,
    exists: true,
    official: ev.official,
    state: ev.state,
    message: STATE_MESSAGES[ev.state],
    canRedeem: ev.canRedeem,
    checks: ev.checks,
    uid: data.uid,
    ownerName: data.ownerName || null,
    ownerEmail: data.ownerEmail || null,
    discountPercent: data.discountPercent,
    createdAt: ev.createdAtMs,
    expiresAt: ev.expiresAtMs,
    status: data.status,
    sourceReviewIds: data.sourceReviewIds || [],
    usedAt: L.toMs(data.usedAt) || null,
    usedByEmail: data.usedByEmail || null,
    invalidatedAt: L.toMs(data.invalidatedAt) || null,
    invalidationReason: data.invalidationReason || null
  };
});

/**
 * redeemCoupon — admin. Marca el cupón como utilizado tras comprobar la compra.
 * Transacción: si llegan dos peticiones a la vez, solo la primera lo consume.
 */
exports.redeemCoupon = onCall({ ...CALL_OPTS, secrets: [COUPON_SECRET] }, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'redeemCoupon' });
  const code = L.normalizeCouponCode(String((req.data && req.data.code) || ''));
  const note = L.cleanReason((req.data && req.data.note) || '', L.LIMITS.NOTE);
  if (note === null) throw new HttpsError('invalid-argument', 'La nota no puede superar 300 caracteres.');
  if (!code) {
    await logSecurity('redeem_invalid_code_format', req, { code: req.data && req.data.code });
    throw new HttpsError('not-found', STATE_MESSAGES.not_found);
  }
  const ref = db.collection('coupons').doc(code);
  const secret = COUPON_SECRET.value();

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const ev = L.evaluateCoupon(snap.exists ? snap.data() : null, Date.now(), secret);
      if (!ev.canRedeem) {
        throw new HttpsError('failed-precondition', STATE_MESSAGES[ev.state], { state: ev.state });
      }
      tx.update(ref, {
        status: 'used',
        usedAt: FieldValue.serverTimestamp(),
        usedBy: caller.uid,
        usedByEmail: caller.email,
        usedNote: note || null
      });
      tx.set(db.collection('couponEvents').doc(), couponEventDoc(code, 'used', caller, { note: note || null }));
      tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'coupon.redeem', code, { note: note || null }));
    });
  } catch (e) {
    if (e instanceof HttpsError) {
      await logSecurity('coupon_redeem_rejected', req, { code, reason: e.message });
      await db.collection('couponEvents').add(couponEventDoc(code, 'redeem_rejected', caller, { reason: e.message }));
      throw e;
    }
    throw e;
  }
  return { ok: true, code, state: 'used' };
});

/** invalidateCoupon — admin. Anula un cupón (no se puede anular uno ya utilizado). */
exports.invalidateCoupon = onCall({ ...CALL_OPTS, secrets: [COUPON_SECRET] }, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'invalidateCoupon' });
  const code = L.normalizeCouponCode(String((req.data && req.data.code) || ''));
  const reason = L.cleanReason(req.data && req.data.reason, L.LIMITS.REASON);
  if (!code) throw new HttpsError('not-found', STATE_MESSAGES.not_found);
  if (!reason) throw new HttpsError('invalid-argument', 'Indica un motivo (3–300 caracteres).');
  const ref = db.collection('coupons').doc(code);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', STATE_MESSAGES.not_found);
    const status = snap.get('status');
    if (status === 'used') throw new HttpsError('failed-precondition', 'No se puede invalidar un cupón ya utilizado.');
    if (status === 'invalidated') throw new HttpsError('failed-precondition', 'El cupón ya estaba invalidado.');
    tx.update(ref, {
      status: 'invalidated',
      invalidatedAt: FieldValue.serverTimestamp(),
      invalidatedBy: caller.uid,
      invalidatedByEmail: caller.email,
      invalidationReason: reason
    });
    tx.set(db.collection('couponEvents').doc(), couponEventDoc(code, 'invalidated', caller, { reason, previousStatus: status }));
    tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'coupon.invalidate', code, { reason, previousStatus: status }));
  });
  return { ok: true, code, state: 'invalidated' };
});

/* ════════════════════════════════════════════════════
   USUARIOS (admin)
════════════════════════════════════════════════════ */
exports.getUserInfo = onCall(CALL_OPTS, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'getUserInfo' });
  const uid = requireId(req.data && req.data.uid, 'uid');
  let rec;
  try { rec = await getAuth().getUser(uid); }
  catch (_) { throw new HttpsError('not-found', 'Usuario no encontrado en Authentication.'); }
  const [reviews, coupons] = await Promise.all([
    db.collection('reviews').where('uid', '==', uid).get(),
    db.collection('coupons').where('uid', '==', uid).get()
  ]);
  const count = (snap, f) => snap.docs.filter(d => d.get('status') === f).length;
  await db.collection('adminLogs').add(adminLogDoc(caller, 'user.view', uid));
  return {
    uid: rec.uid,
    email: rec.email || null,
    emailVerified: rec.emailVerified,
    disabled: rec.disabled,
    isAdmin: !!(rec.customClaims && rec.customClaims.admin === true),
    createdAt: rec.metadata.creationTime || null,
    lastSignIn: rec.metadata.lastSignInTime || null,
    reviews: { total: reviews.size, pending: count(reviews, 'pending'), approved: count(reviews, 'approved'), rejected: count(reviews, 'rejected') },
    coupons: { total: coupons.size, available: count(coupons, 'available'), used: count(coupons, 'used') }
  };
});

exports.setUserDisabled = onCall(CALL_OPTS, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'setUserDisabled' });
  const uid = requireId(req.data && req.data.uid, 'uid');
  const disabled = req.data && req.data.disabled === true;
  const reason = L.cleanReason(req.data && req.data.reason, L.LIMITS.REASON);
  if (!reason) throw new HttpsError('invalid-argument', 'Indica un motivo (3–300 caracteres).');
  if (uid === caller.uid) throw new HttpsError('failed-precondition', 'No puedes deshabilitar tu propia cuenta.');
  const rec = await getAuth().getUser(uid).catch(() => null);
  if (!rec) throw new HttpsError('not-found', 'Usuario no encontrado.');
  if (rec.customClaims && rec.customClaims.admin === true) {
    throw new HttpsError('failed-precondition', 'No se puede deshabilitar a otro administrador desde el panel. Usa el script seguro.');
  }
  await getAuth().updateUser(uid, { disabled });
  if (disabled) await getAuth().revokeRefreshTokens(uid);
  await db.collection('adminLogs').add(adminLogDoc(caller, disabled ? 'user.disable' : 'user.enable', uid, { reason }));
  return { ok: true, uid, disabled };
});

/* ════════════════════════════════════════════════════
   TAREA PROGRAMADA — caducidad + limpieza
   (La verificación rechaza cupones vencidos aunque esta tarea
    todavía no se haya ejecutado: compara expiresAt con la hora actual.)
════════════════════════════════════════════════════ */
exports.expireCoupons = onSchedule({ schedule: 'every day 03:10', timeZone: 'America/Santo_Domingo' }, async () => {
  const now = Timestamp.now();
  const snap = await db.collection('coupons')
    .where('status', '==', 'available').where('expiresAt', '<=', now).limit(400).get();
  let batch = db.batch();
  let n = 0;
  for (const d of snap.docs) {
    batch.update(d.ref, { status: 'expired', expiredAt: FieldValue.serverTimestamp() });
    batch.set(db.collection('couponEvents').doc(), couponEventDoc(d.id, 'expired', null, {}));
    n++;
    if (n % 200 === 0) { await batch.commit(); batch = db.batch(); }
  }
  if (n % 200 !== 0) await batch.commit();

  // Borra subidas huérfanas (imágenes cuyo envío de reseña nunca terminó)
  const [files] = await getStorage().bucket().getFiles({ prefix: 'reviewUploads/' });
  const cutoff = Date.now() - DAY_MS;
  let removed = 0;
  for (const f of files) {
    const created = Date.parse(f.metadata && f.metadata.timeCreated);
    if (Number.isFinite(created) && created < cutoff) { await f.delete().catch(() => {}); removed++; }
  }
  logger.info(`expireCoupons: ${n} cupones caducados, ${removed} subidas huérfanas eliminadas`);
});
