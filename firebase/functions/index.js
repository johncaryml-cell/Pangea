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
const { SERVICES, guessServiceId } = require('./src/services');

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
    // Sin sesión no se escribe en Firestore (evita que un anónimo genere escrituras ilimitadas);
    // queda en Cloud Logging.
    logger.warn('Llamada sin sesión rechazada', { action, ip: reqIp(req) });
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
 * Reseñas del sistema anterior (index1.html): documentos de "reviews" con
 * { name, service, comment, imageUrl, ts } y SIN campo "status".
 * Se tratan como PENDIENTES de verificación. Esta función solo LEE los campos
 * antiguos; los documentos originales no se reescriben ni se borran.
 */
function isLegacyUnreviewed(r) {
  return !!r && (r.status === undefined || r.status === null);
}
function legacyView(r) {
  const legacy = !!r.legacy || isLegacyUnreviewed(r);
  const serviceName = r.serviceName || (typeof r.service === 'string' ? r.service.slice(0, 80) : '') || '';
  return {
    legacy,
    status: isLegacyUnreviewed(r) ? 'pending' : r.status,
    authorName: String(r.authorName || r.name || 'Cliente').slice(0, 40),
    opinion: String(r.opinion || r.comment || '').slice(0, 1200),
    serviceDescription: String(r.serviceDescription || ''),
    serviceId: r.serviceId || (legacy ? guessServiceId(serviceName) : null),
    serviceName,
    createdAt: r.createdAt || r.ts || null,
    imageUrl: typeof r.imageUrl === 'string' ? r.imageUrl : null
  };
}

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
  // El tamaño se comprueba también sobre los bytes descargados (los que se van a guardar)
  if (buf.length < L.LIMITS.MIN_IMAGE_BYTES || buf.length > L.LIMITS.MAX_IMAGE_BYTES) {
    await upload.delete().catch(() => {});
    throw new HttpsError('invalid-argument', 'La imagen debe pesar entre 1 KB y 5 MB.');
  }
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
  // Reseñas eliminadas por un administrador: su imagen o su texto no pueden volver a
  // usarse para conseguir un cupón (se marca como duplicado → no cuenta para recompensas).
  const [delImage, delText] = await Promise.all([
    db.collection('deletedReviews').where('imageHash', '==', imageHash).limit(5).get(),
    db.collection('deletedReviews').where('opinionHash', '==', opinionHash).limit(5).get()
  ]);
  const usable = (d) => d.get('previousStatus') !== 'rejected';
  const di = delImage.docs.find(usable);
  const dt = delText.docs.find(usable);
  if (di && !flags.duplicateImageOf) flags.duplicateImageOf = di.id;
  if (dt && !flags.duplicateTextOf) flags.duplicateTextOf = dt.id;

  const reviewRef = db.collection('reviews').doc();
  const imagePath = `reviewProofs/${caller.uid}/${reviewRef.id}.${type.ext}`;
  // Se guarda en una ruta ligada a ESTA reseña (no puede reutilizarse) EXACTAMENTE el
  // contenido que se acaba de validar y cuyo hash se registra. No se usa copy(): si el
  // archivo subido se sustituyera entre la validación y la copia, se guardaría otro contenido.
  await bucket.file(imagePath).save(buf, {
    resumable: false,
    contentType: type.mime,
    metadata: { contentType: type.mime, metadata: { reviewId: reviewRef.id, uid: caller.uid } }
  });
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

/* ════════════════════════════════════════════════════
   RECOMPENSAS — regla única para todo el backend:
   3 reseñas válidas y aprobadas EN TOTAL (mismo servicio o distintos) → 1 cupón.
   · Solo cuentan reseñas aprobadas, elegibles y aún no usadas (couponId == null).
   · Una reseña solo puede usarse para un cupón (se marca con couponId en la
     misma transacción que crea el cupón).
   · Mientras el usuario tenga un cupón ACTIVO (disponible y sin caducar) no se
     emite otro: las nuevas reseñas aprobadas quedan guardadas y cuentan para
     la siguiente recompensa, que se emite al usarse o caducar el cupón activo.
════════════════════════════════════════════════════ */

/** Solo LECTURAS (deben ir antes que cualquier escritura de la transacción). */
async function planReward(tx, uid, extraCandidate) {
  const q = await tx.get(db.collection('reviews')
    .where('uid', '==', uid).where('status', '==', 'approved')
    .where('rewardEligible', '==', true).where('couponId', '==', null));
  const candidates = q.docs.map(d => ({ id: d.id, ...d.data() }));
  if (extraCandidate) candidates.push(extraCandidate);
  const eligibleCount = L.eligibleRewardReviews(candidates).length;

  const active = await tx.get(db.collection('coupons').where('uid', '==', uid).where('status', '==', 'available'));
  if (L.hasActiveCoupon(active.docs.map(d => d.data()), Date.now())) {
    return { selection: null, couponRef: null, eligibleCount, blockedByActiveCoupon: true };
  }
  const selection = L.selectRewardReviews(candidates);
  if (!selection) return { selection: null, couponRef: null, eligibleCount, blockedByActiveCoupon: false };

  let couponRef = null;
  for (let i = 0; i < 5 && !couponRef; i++) {
    const ref = db.collection('coupons').doc(L.generateCouponCode());
    const s = await tx.get(ref);
    if (!s.exists) couponRef = ref;
  }
  if (!couponRef) throw new HttpsError('internal', 'No se pudo generar un código único. Reintenta.');
  return { selection, couponRef, eligibleCount, blockedByActiveCoupon: false };
}

/** Solo ESCRITURAS: crea el cupón firmado y marca las 3 reseñas como usadas. */
function applyReward(tx, plan, { uid, ownerName, ownerEmail, secret, issuer, details }) {
  if (!plan || !plan.selection || !plan.couponRef) return null;
  const code = plan.couponRef.id;
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + L.COUPON.VALIDITY_MS;
  const signature = L.signCoupon(secret, { code, uid, discountPercent: L.COUPON.DISCOUNT_PERCENT, createdAtMs, expiresAtMs });
  tx.create(plan.couponRef, {
    code,
    uid,
    ownerName: ownerName || null,
    ownerEmail: ownerEmail || null,
    discountPercent: L.COUPON.DISCOUNT_PERCENT,
    validityDays: L.COUPON.VALIDITY_DAYS,
    appliesTo: 'next_purchase',
    singleUse: true,
    status: 'available',
    issuer,
    signatureVersion: L.COUPON.SIGNATURE_VERSION,
    signature,
    sourceReviewIds: plan.selection.map(s => s.id),
    sourceServiceIds: plan.selection.map(s => s.serviceId),
    createdAt: Timestamp.fromMillis(createdAtMs),
    expiresAt: Timestamp.fromMillis(expiresAtMs),
    usedAt: null, usedBy: null, usedByEmail: null, usedNote: null,
    invalidatedAt: null, invalidatedBy: null, invalidatedByEmail: null, invalidationReason: null
  });
  for (const r of plan.selection) {
    tx.update(db.collection('reviews').doc(r.id), { couponId: code, rewardedAt: FieldValue.serverTimestamp() });
  }
  tx.set(db.collection('couponEvents').doc(), couponEventDoc(code, 'created', null, {
    ...details, sourceReviewIds: plan.selection.map(s => s.id)
  }));
  return code;
}

/** Tras usarse o caducar un cupón: emite el siguiente si ya hay 3 reseñas aprobadas guardadas. */
async function issueQueuedReward(uid, owner, trigger) {
  try {
    return await db.runTransaction(async (tx) => {
      const plan = await planReward(tx, uid, null);
      return applyReward(tx, plan, {
        uid, ownerName: owner.ownerName, ownerEmail: owner.ownerEmail,
        secret: COUPON_SECRET.value(), issuer: 'system:' + trigger, details: { trigger }
      });
    });
  } catch (e) {
    logger.error('issueQueuedReward', uid, e);
    return null;
  }
}

/**
 * approveReview — admin. Publica la reseña y, si el usuario reúne 3 reseñas
 * aprobadas, elegibles y sin usar (del mismo servicio o de varios) y no tiene
 * un cupón activo, emite el cupón en la MISMA transacción (no se puede emitir
 * dos veces por las mismas reseñas).
 */
exports.approveReview = onCall({ ...CALL_OPTS, secrets: [COUPON_SECRET] }, async (req) => {
  const caller = await verifyCaller(req, { admin: true, action: 'approveReview' });
  const reviewId = requireId(req.data && req.data.reviewId, 'reviewId');
  const publishImage = !(req.data && req.data.publishImage === false);
  const reviewRef = db.collection('reviews').doc(reviewId);

  const pre = await reviewRef.get();
  if (!pre.exists) throw new HttpsError('not-found', 'La reseña no existe.');
  const r0 = pre.data();
  const v0 = legacyView(r0);
  if (v0.status !== 'pending') throw new HttpsError('failed-precondition', 'La reseña ya fue moderada.');

  // Copia pública de la imagen (fuera de la transacción; es idempotente)
  const bucket = getStorage().bucket();
  let publicImagePath = null;
  let publicImageUrl = null;
  if (publishImage) {
    if (r0.imagePath) {
      publicImagePath = `publicReviews/${reviewId}.${extOf(r0.imagePath)}`;
      await bucket.file(r0.imagePath).copy(bucket.file(publicImagePath));
    } else if (v0.legacy && v0.imageUrl && v0.imageUrl.startsWith('https://firebasestorage.googleapis.com/')) {
      publicImageUrl = v0.imageUrl; // imagen original de la reseña antigua (no se copia ni se modifica)
    }
  }

  let ownerName = v0.authorName;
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
  let result;
  try {
    result = await db.runTransaction(async (tx) => {
      // ── Lecturas ──
      const snap = await tx.get(reviewRef);
      if (!snap.exists) throw new HttpsError('not-found', 'La reseña ya no existe (pudo eliminarse mientras tanto).');
      const r = snap.data();
      const v = legacyView(r);
      if (v.status !== 'pending') throw new HttpsError('failed-precondition', 'La reseña ya fue moderada.');

      // Las reseñas antiguas nunca cuentan para cupones (no tienen dueño ni prueba verificados)
      let eligible = !v.legacy && typeof r.uid === 'string' && !!r.imageHash &&
                     !(r.flags && (r.flags.duplicateImageOf || r.flags.duplicateTextOf));
      let plan = null;

      if (eligible) {
        const dup = await tx.get(db.collection('reviews')
          .where('imageHash', '==', r.imageHash).where('status', '==', 'approved').limit(1));
        if (!dup.empty) eligible = false;
      }
      if (eligible) {
        plan = await planReward(tx, r.uid, { id: reviewId, ...r, status: 'approved', rewardEligible: true, couponId: null, moderatedAt: Date.now() });
      }

      // ── Escrituras ──
      // update() solo AÑADE los campos de moderación: name, service, comment, imageUrl y ts originales se conservan.
      tx.update(reviewRef, {
        ...(v.legacy ? { legacy: true } : {}),
        ...(v.legacy && !r.createdAt ? { createdAt: r.ts || FieldValue.serverTimestamp() } : {}), // fecha original, para que aparezca en las listas del panel
        status: 'approved',
        rewardEligible: eligible,
        publicImage: !!(publicImagePath || publicImageUrl),
        moderatedAt: FieldValue.serverTimestamp(),
        moderatedBy: caller.uid,
        moderatedByEmail: caller.email,
        updatedAt: FieldValue.serverTimestamp()
      });
      tx.set(db.collection('publicReviews').doc(reviewId), {   // mismo id que el documento original: no se duplica
        authorName: v.authorName,
        avatarUrl,
        serviceId: v.serviceId || null,
        serviceName: v.serviceName || (SERVICES[v.serviceId] || 'Servicio'),
        serviceDescription: v.serviceDescription,
        opinion: v.opinion,
        imagePath: publicImagePath,
        imageUrl: publicImageUrl,
        legacy: v.legacy,
        createdAt: v.createdAt || FieldValue.serverTimestamp(),
        approvedAt: FieldValue.serverTimestamp()
      });

      const couponCode = applyReward(tx, plan, {
        uid: r.uid, ownerName, ownerEmail, secret, issuer: 'system:approveReview',
        details: { triggeredByReview: reviewId, approvedBy: caller.uid }
      });

      tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'review.approve', reviewId, {
        rewardEligible: eligible, couponCode, publishImage, legacy: v.legacy
      }));
      return {
        couponCode,
        rewardEligible: eligible,
        approvedCount: plan ? plan.eligibleCount : 0,          // reseñas aprobadas guardadas antes de emitir
        rewardQueued: !!(plan && plan.blockedByActiveCoupon)   // tiene un cupón activo: se guardan para el siguiente
      };
    });
  } catch (e) {
    // Si la aprobación no se completó, se retira la copia pública de la imagen para no exponer
    // la prueba privada. Si otro administrador la aprobó a la vez, la copia se conserva (es la suya).
    // La copia solo se conserva si la publicación vigente (publicReviews/{id}) la usa; si otro
    // admin aprobó a la vez SIN publicar la imagen, o la rechazó, se elimina para no dejarla huérfana.
    if (publicImagePath) {
      const pub = await db.collection('publicReviews').doc(reviewId).get().catch(() => null);
      const inUse = !!(pub && pub.exists && pub.get('imagePath') === publicImagePath);
      if (!inUse) await bucket.file(publicImagePath).delete().catch(() => {});
    }
    throw e;
  }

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
    tx.update(reviewRef, {               // los campos originales se conservan
      ...(isLegacyUnreviewed(r) ? { legacy: true } : {}),
      ...(isLegacyUnreviewed(r) && !r.createdAt ? { createdAt: r.ts || FieldValue.serverTimestamp() } : {}),
      status: 'rejected',
      rewardEligible: false,
      rejectionReason: reason,
      moderatedAt: FieldValue.serverTimestamp(),
      moderatedBy: caller.uid,
      moderatedByEmail: caller.email,
      updatedAt: FieldValue.serverTimestamp()
    });
    if (pub.exists) tx.delete(publicRef);
    tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'review.reject', reviewId, { reason, previousStatus: r.status || 'legacy_unreviewed' }));
    return { status: r.status || 'legacy_unreviewed', publicImagePath: pub.exists ? pub.get('imagePath') : null };
  });
  if (previous.publicImagePath) {
    await getStorage().bucket().file(previous.publicImagePath).delete().catch(() => {});
  }
  return { ok: true, reviewId, previousStatus: previous.status };
});

/** Ruta de Storage de una URL de descarga de Firebase (solo del bucket indicado). */
function storagePathFromUrl(url, bucketName) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'firebasestorage.googleapis.com') return null;
    const m = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(u.pathname);
    if (!m) return null;
    if (!bucketName || decodeURIComponent(m[1]) !== bucketName) return null; // solo nuestro bucket (nunca sin comprobar)
    const path = decodeURIComponent(m[2]);
    return path.includes('..') ? null : path;
  } catch (_) { return null; }
}
const norm = (v) => (v === undefined ? null : v);

/**
 * deleteReview — admin. Elimina una reseña (cualquier estado, también las antiguas).
 *
 * En UNA transacción:
 *   · borra reviews/{id} y publicReviews/{id} (deja de verse y de contar para recompensas:
 *     planReward solo lee documentos existentes de "reviews");
 *   · crea deletedReviews/{id}: registro mínimo (sin el texto ni las imágenes) para que
 *     coupons.sourceReviewIds siga apuntando a algo, y para que la misma imagen o texto
 *     no pueda reutilizarse para conseguir otro cupón;
 *   · registra la acción en adminLogs (admin, reseña, fecha y motivo).
 * Después borra la prueba privada, la copia pública y, en reseñas antiguas, la imagen
 * original si ninguna otra reseña la usa.
 *
 * Cupones: NUNCA se borran ni se modifican. Si la reseña ya generó un cupón que sigue
 * ACTIVO, se rechaza (hay que invalidarlo antes: queda como historial). Si el cupón está
 * invalidado, usado o caducado, se permite y solo se añade un evento a couponEvents.
 * La eliminación nunca emite cupones.
 *
 * Contra errores: la web envía el estado que el administrador estaba viendo
 * (expected: uid, status, couponId); si no coincide con el servidor, no se elimina.
 */
exports.deleteReview = onCall(CALL_OPTS, async (req) => {
  try {
    return await deleteReviewImpl(req);
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    // Error inesperado ANTES de confirmar la transacción (la limpieza posterior nunca lanza):
    // Firestore es atómico, así que no se modificó nada. El detalle técnico va a los logs;
    // al navegador solo llega un mensaje claro, sin datos internos.
    logger.error('deleteReview: error inesperado; no se modificó nada', {
      reviewId: req.data && req.data.reviewId, adminUid: req.auth && req.auth.uid,
      error: (e && e.stack) || String(e)
    });
    throw new HttpsError('internal', 'No se pudo eliminar la reseña por un error del servidor. No se ha modificado nada; el detalle quedó registrado en los logs.');
  }
});

async function deleteReviewImpl(req) {
  const caller = await verifyCaller(req, { admin: true, action: 'deleteReview' });
  const reviewId = requireId(req.data && req.data.reviewId, 'reviewId');
  const reason = L.cleanReason(req.data && req.data.reason, L.LIMITS.REASON);
  if (!reason) throw new HttpsError('invalid-argument', 'Indica un motivo (3–300 caracteres).');
  const expected = req.data && req.data.expected;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new HttpsError('invalid-argument', 'Falta el estado esperado de la reseña. Recarga el panel.');
  }

  const reviewRef = db.collection('reviews').doc(reviewId);
  const publicRef = db.collection('publicReviews').doc(reviewId);
  const tombRef = db.collection('deletedReviews').doc(reviewId);

  const info = await db.runTransaction(async (tx) => {
    // ── Lecturas ──
    const snap = await tx.get(reviewRef);
    if (!snap.exists) throw new HttpsError('not-found', 'La reseña no existe o ya fue eliminada.');
    const r = snap.data();
    for (const k of ['uid', 'status', 'couponId']) {
      if (norm(expected[k]) !== norm(r[k])) {
        throw new HttpsError('failed-precondition', 'La reseña ha cambiado desde que la abriste. Recarga el panel y revísala antes de eliminarla.');
      }
    }
    const pub = await tx.get(publicRef);
    let couponStatus = null;
    if (r.couponId) {
      const c = await tx.get(db.collection('coupons').doc(r.couponId));
      couponStatus = c.exists ? c.get('status') : 'missing';
      if (c.exists && L.hasActiveCoupon([c.data()], Date.now())) {
        throw new HttpsError('failed-precondition',
          `Esta reseña generó el cupón ${r.couponId}, que sigue activo. Invalídalo primero (se conserva como historial) y después elimina la reseña.`);
      }
      if (c.exists && couponStatus === 'available') couponStatus = 'expired'; // disponible pero ya vencido
    }

    const v = legacyView(r);
    const previousStatus = isLegacyUnreviewed(r) ? 'legacy_unreviewed' : r.status;
    const files = {
      proof: typeof r.imagePath === 'string' && r.imagePath.startsWith('reviewProofs/') ? r.imagePath : null,
      publicCopy: pub.exists && typeof pub.get('imagePath') === 'string' ? pub.get('imagePath') : null,
      // Copia pública que pudo quedar de una aprobación interrumpida
      publicCopyFallback: r.imagePath ? `publicReviews/${reviewId}.${extOf(r.imagePath)}` : null,
      legacyOriginalUrl: v.legacy && v.imageUrl ? v.imageUrl : null
    };

    // ── Escrituras ──
    tx.delete(reviewRef);
    if (pub.exists) tx.delete(publicRef);
    tx.set(tombRef, {
      reviewId,
      uid: norm(r.uid),            // sin correo del cliente: el uid basta para localizarlo (minimización de datos)
      authorName: v.authorName,
      serviceId: v.serviceId || null,
      serviceName: v.serviceName || null,
      previousStatus,
      legacy: v.legacy,
      rewardEligible: r.rewardEligible === true,
      couponId: norm(r.couponId),
      couponStatusAtDeletion: couponStatus,
      imageHash: norm(r.imageHash),
      opinionHash: norm(r.opinionHash),
      wasPublic: pub.exists,
      createdAt: v.createdAt || null,
      moderatedAt: norm(r.moderatedAt),
      deletedAt: FieldValue.serverTimestamp(),
      deletedBy: caller.uid,
      deletedByEmail: caller.email,
      reason,
      storageCleanup: 'pending'
    });
    if (r.couponId && couponStatus !== 'missing') {
      // El cupón NO se modifica: solo se anota en su historial.
      tx.set(db.collection('couponEvents').doc(), couponEventDoc(r.couponId, 'source_review_deleted', caller, { reviewId, reason }));
    }
    tx.set(db.collection('adminLogs').doc(), adminLogDoc(caller, 'review.delete', reviewId, {
      reason, previousStatus, uid: norm(r.uid), couponId: norm(r.couponId), couponStatus, wasPublic: pub.exists, legacy: v.legacy
    }));
    return { previousStatus, couponId: norm(r.couponId), couponStatus, files };
  });

  // ── Imágenes: DESPUÉS de confirmar la transacción. La reseña ya está eliminada y su
  //    historial registrado; un fallo de Storage no la deshace ni la deja ambigua: queda
  //    anotado en deletedReviews (storageCleanup 'partial' + filesFailed) y en los logs.
  const cleanup = await cleanupDeletedReviewFiles(reviewId, info.files);
  await tombRef.update({ storageCleanup: cleanup.failed.length ? 'partial' : 'done', filesDeleted: cleanup.deleted, filesFailed: cleanup.failed })
    .catch(e => logger.error('deleteReview: no se pudo anotar la limpieza de imágenes', { reviewId, cleanup, error: (e && e.stack) || String(e) }));

  return {
    ok: true, reviewId,
    previousStatus: info.previousStatus,
    couponId: info.couponId,
    couponStatus: info.couponStatus,
    filesDeleted: cleanup.deleted.length,
    filesFailed: cleanup.failed.length
  };
}

/** Borra las imágenes de una reseña ya eliminada. Nunca lanza: devuelve lo borrado y lo que falló. */
async function cleanupDeletedReviewFiles(reviewId, files) {
  const deleted = [];
  const failed = [];
  const paths = new Set([files.proof, files.publicCopy, files.publicCopyFallback].filter(Boolean));
  let bucket;
  try {
    bucket = getStorage().bucket();
    if (files.legacyOriginalUrl) {
      const p = storagePathFromUrl(files.legacyOriginalUrl, bucket.name);
      if (p && p.startsWith('reviews_images/')) {
        try {
          // Solo si ninguna otra reseña (privada o pública) usa la misma imagen original
          const [a, b] = await Promise.all([
            db.collection('reviews').where('imageUrl', '==', files.legacyOriginalUrl).limit(1).get(),
            db.collection('publicReviews').where('imageUrl', '==', files.legacyOriginalUrl).limit(1).get()
          ]);
          if (a.empty && b.empty) paths.add(p);
        } catch (e) {
          // Si no se puede comprobar, se conserva: nunca se borra una imagen que podría usar otra reseña
          logger.error('deleteReview: no se pudo comprobar la imagen antigua; se conserva', { reviewId, path: p, error: (e && e.stack) || String(e) });
          failed.push(p);
        }
      }
    }
  } catch (e) {
    logger.error('deleteReview: Storage no disponible', { reviewId, error: (e && e.stack) || String(e) });
    return { deleted, failed: [...paths] };
  }
  for (const p of paths) {
    try {
      const f = bucket.file(p);
      const [exists] = await f.exists();
      if (!exists) continue;                 // imagen inexistente o ya borrada: nada que hacer
      await f.delete();
      deleted.push(p);
    } catch (e) {
      logger.error('deleteReview: no se pudo borrar la imagen', { reviewId, path: p, error: (e && e.stack) || String(e) });
      failed.push(p);
    }
  }
  return { deleted, failed };
}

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
  let owner = null;

  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const ev = L.evaluateCoupon(snap.exists ? snap.data() : null, Date.now(), secret);
      if (!ev.canRedeem) {
        throw new HttpsError('failed-precondition', STATE_MESSAGES[ev.state], { state: ev.state });
      }
      owner = { uid: snap.get('uid'), ownerName: snap.get('ownerName'), ownerEmail: snap.get('ownerEmail') };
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
  // Si mientras este cupón estaba activo el cliente acumuló 3 reseñas aprobadas más, se emite el siguiente.
  const nextCoupon = owner ? await issueQueuedReward(owner.uid, owner, 'afterRedeem') : null;
  return { ok: true, code, state: 'used', nextCoupon };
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
exports.expireCoupons = onSchedule({ schedule: 'every day 03:10', timeZone: 'America/Santo_Domingo', secrets: [COUPON_SECRET] }, async () => {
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

  // Reseñas aprobadas acumuladas mientras el cupón estaba activo → siguiente cupón
  let issued = 0;
  const owners = new Map(snap.docs.map(d => [d.get('uid'), { ownerName: d.get('ownerName'), ownerEmail: d.get('ownerEmail') }]));
  for (const [uid, owner] of owners) if (uid && await issueQueuedReward(uid, owner, 'afterExpire')) issued++;

  // Borra subidas huérfanas (imágenes cuyo envío de reseña nunca terminó)
  const [files] = await getStorage().bucket().getFiles({ prefix: 'reviewUploads/' });
  const cutoff = Date.now() - DAY_MS;
  let removed = 0;
  for (const f of files) {
    const created = Date.parse(f.metadata && f.metadata.timeCreated);
    if (Number.isFinite(created) && created < cutoff) { await f.delete().catch(() => {}); removed++; }
  }
  logger.info(`expireCoupons: ${n} cupones caducados, ${issued} cupones nuevos emitidos, ${removed} subidas huérfanas eliminadas`);
});
