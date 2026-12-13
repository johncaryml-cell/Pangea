'use strict';
/**
 * Lógica pura (sin Firebase) — se puede probar con `node --test`.
 * Todo lo que decide si un cupón es válido o si un usuario merece una
 * recompensa vive aquí y SOLO se ejecuta en el backend.
 */
const crypto = require('node:crypto');
const { SERVICES, isValidServiceId } = require('./services');

/* ── Reglas fijas del programa de recompensas (no configurables) ── */
const COUPON = Object.freeze({
  DISCOUNT_PERCENT: 10,
  VALIDITY_DAYS: 30,
  VALIDITY_MS: 30 * 24 * 60 * 60 * 1000,
  REVIEWS_REQUIRED: 3,
  SIGNATURE_VERSION: 1
});

const LIMITS = Object.freeze({
  MAX_IMAGE_BYTES: 5 * 1024 * 1024,
  MIN_IMAGE_BYTES: 1024,
  REVIEWS_PER_DAY: 5,
  MAX_PENDING: 5,
  NAME: [2, 40],
  DESCRIPTION: [10, 600],
  OPINION: [10, 1200],
  REASON: [3, 300],
  NOTE: [0, 300]
});

/* Alfabeto sin caracteres ambiguos (sin 0, 1, I, L, O): 31 símbolos */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_GROUPS = 3;
const CODE_GROUP_LEN = 4;
const CODE_REGEX = new RegExp(`^CS(-[${CODE_ALPHABET}]{${CODE_GROUP_LEN}}){${CODE_GROUPS}}$`);

/** Genera un código aleatorio criptográficamente seguro, p.ej. CS-7KQ4-ZP9M-2HXT (~59 bits). */
function generateCouponCode() {
  const total = CODE_GROUPS * CODE_GROUP_LEN;
  const chars = [];
  // Muestreo por rechazo para que cada símbolo sea equiprobable
  const limit = 256 - (256 % CODE_ALPHABET.length);
  while (chars.length < total) {
    const bytes = crypto.randomBytes(total * 2);
    for (const b of bytes) {
      if (b < limit) chars.push(CODE_ALPHABET[b % CODE_ALPHABET.length]);
      if (chars.length === total) break;
    }
  }
  const groups = [];
  for (let i = 0; i < CODE_GROUPS; i++) groups.push(chars.slice(i * CODE_GROUP_LEN, (i + 1) * CODE_GROUP_LEN).join(''));
  return 'CS-' + groups.join('-');
}

/** Normaliza lo que escribe el admin (minúsculas, espacios, sin guiones). Devuelve null si no tiene formato válido. */
function normalizeCouponCode(input) {
  if (typeof input !== 'string') return null;
  let s = input.toUpperCase().replace(/[\s_]/g, '');
  if (s.length > 40) return null;
  if (!s.includes('-')) {
    // "CS7KQ4ZP9M2HXT" → "CS-7KQ4-ZP9M-2HXT"
    if (s.startsWith('CS') && s.length === 2 + CODE_GROUPS * CODE_GROUP_LEN) {
      const body = s.slice(2);
      s = 'CS-' + body.match(new RegExp(`.{${CODE_GROUP_LEN}}`, 'g')).join('-');
    }
  }
  return CODE_REGEX.test(s) ? s : null;
}

function signaturePayload({ code, uid, discountPercent, createdAtMs, expiresAtMs }) {
  return `v${COUPON.SIGNATURE_VERSION}|${code}|${uid}|${discountPercent}|${createdAtMs}|${expiresAtMs}`;
}

/** Firma HMAC-SHA256 con el secreto del servidor: demuestra que el cupón lo emitió el sistema. */
function signCoupon(secret, fields) {
  if (!secret || typeof secret !== 'string' || secret.length < 32) {
    throw new Error('COUPON_HMAC_SECRET no configurado o demasiado corto (mínimo 32 caracteres).');
  }
  return crypto.createHmac('sha256', secret).update(signaturePayload(fields)).digest('hex');
}

function verifyCouponSignature(secret, fields, signature) {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signCoupon(secret, fields), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function toMs(v) {
  if (v == null) return NaN;
  if (typeof v === 'number') return v;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v._seconds === 'number') return v._seconds * 1000 + Math.floor((v._nanoseconds || 0) / 1e6);
  return NaN;
}

/**
 * Evalúa un cupón con datos REALES de Firestore. Nunca confía en el navegador.
 * Estados: valid | used | expired | invalidated | tampered | not_found
 */
function evaluateCoupon(data, nowMs, secret) {
  if (!data) {
    return { exists: false, official: false, state: 'not_found', canRedeem: false, checks: {} };
  }
  const createdAtMs = toMs(data.createdAt);
  const expiresAtMs = toMs(data.expiresAt);
  let signatureValid = false;
  try {
    signatureValid = verifyCouponSignature(secret, {
      code: data.code, uid: data.uid, discountPercent: data.discountPercent, createdAtMs, expiresAtMs
    }, data.signature);
  } catch (_) {
    signatureValid = false;
  }
  const checks = {
    signatureValid,
    issuedBySystem: typeof data.issuer === 'string' && data.issuer.startsWith('system:'),
    discountOk: data.discountPercent === COUPON.DISCOUNT_PERCENT,
    durationOk: Number.isFinite(createdAtMs) && Number.isFinite(expiresAtMs) &&
                expiresAtMs > createdAtMs && (expiresAtMs - createdAtMs) <= COUPON.VALIDITY_MS,
    hasOwner: typeof data.uid === 'string' && data.uid.length > 0,
    hasSourceReviews: Array.isArray(data.sourceReviewIds) && data.sourceReviewIds.length === COUPON.REVIEWS_REQUIRED,
    withinValidity: Number.isFinite(expiresAtMs) && nowMs < expiresAtMs
  };
  const official = checks.signatureValid && checks.issuedBySystem && checks.hasOwner && checks.hasSourceReviews;

  let state;
  if (!official || !checks.discountOk || !checks.durationOk) state = 'tampered';
  else if (data.status === 'used') state = 'used';
  else if (data.status === 'invalidated') state = 'invalidated';
  else if (data.status === 'expired' || !checks.withinValidity) state = 'expired';
  else if (data.status === 'available') state = 'valid';
  else state = 'tampered';

  return { exists: true, official, state, canRedeem: state === 'valid', checks, createdAtMs, expiresAtMs };
}

/**
 * Elige las reseñas que generan un cupón.
 * REGLA: 3 reseñas válidas y aprobadas EN TOTAL, del mismo servicio o de
 * servicios diferentes. Cuentan solo las aprobadas, elegibles (no duplicadas
 * ni marcadas como fraude), de un usuario autenticado y que aún no se hayan
 * usado para otro cupón. Se usan las 3 más antiguas. Devuelve null si hay menos de 3.
 */
function eligibleRewardReviews(reviews) {
  const eligible = (reviews || []).filter(r =>
    r && r.status === 'approved' && r.rewardEligible === true && !r.couponId &&
    !r.legacy && typeof r.uid === 'string' && r.uid.length > 0 && isValidServiceId(r.serviceId)
  );
  const uids = new Set(eligible.map(r => r.uid));
  if (uids.size > 1) throw new Error('selectRewardReviews: reseñas de usuarios distintos.');
  const byId = new Map();
  for (const r of eligible) if (!byId.has(r.id)) byId.set(r.id, r); // una reseña cuenta una sola vez
  return [...byId.values()].sort((a, b) => toMs(a.moderatedAt) - toMs(b.moderatedAt) || String(a.id).localeCompare(String(b.id)));
}

function selectRewardReviews(reviews) {
  const sorted = eligibleRewardReviews(reviews);
  if (sorted.length < COUPON.REVIEWS_REQUIRED) return null;
  return sorted.slice(0, COUPON.REVIEWS_REQUIRED);
}

/** ¿El usuario tiene ya un cupón activo (disponible y sin caducar)? Mientras lo tenga no se emite otro. */
function hasActiveCoupon(coupons, nowMs) {
  return (coupons || []).some(c => c && c.status === 'available' && toMs(c.expiresAt) > nowMs);
}

/* ── Validación de reseñas ── */
function cleanText(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\s+\n/g, '\n').trim() : '';
}

function validateReviewInput(data, uid) {
  const errors = [];
  const value = {
    authorName: cleanText(data && data.authorName),
    serviceId: typeof (data && data.serviceId) === 'string' ? data.serviceId : '',
    serviceDescription: cleanText(data && data.serviceDescription),
    opinion: cleanText(data && data.opinion),
    uploadPath: typeof (data && data.uploadPath) === 'string' ? data.uploadPath : ''
  };
  const len = (s, [min, max], label) => {
    if (!s) errors.push(`Falta: ${label}.`);
    else if (s.length < min || s.length > max) errors.push(`${label}: entre ${min} y ${max} caracteres.`);
  };
  len(value.authorName, LIMITS.NAME, 'Nombre');
  if (!isValidServiceId(value.serviceId)) errors.push('Selecciona un servicio válido.');
  len(value.serviceDescription, LIMITS.DESCRIPTION, 'Descripción del servicio');
  len(value.opinion, LIMITS.OPINION, 'Opinión o experiencia');
  const pathRe = new RegExp(`^reviewUploads/${escapeRegex(String(uid))}/[A-Za-z0-9_-]{8,64}\\.(jpg|jpeg|png|webp|gif)$`);
  if (!value.uploadPath) errors.push('La imagen de prueba es obligatoria.');
  else if (!uid || !pathRe.test(value.uploadPath)) errors.push('Ruta de imagen no válida.');
  return { ok: errors.length === 0, errors, value, serviceName: SERVICES[value.serviceId] || null };
}

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Detecta el tipo real del archivo por sus bytes (no por la extensión ni el Content-Type). */
function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return { mime: 'image/png', ext: 'png' };
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return { mime: 'image/gif', ext: 'gif' };
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

function sha256(bufOrString) {
  return crypto.createHash('sha256').update(bufOrString).digest('hex');
}

/** Huella del texto para detectar opiniones copiadas (ignora mayúsculas, acentos y signos). */
function textFingerprint(s) {
  const norm = String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ]+/g, ' ').trim();
  return sha256(norm);
}

function cleanReason(v, [min, max]) {
  const s = cleanText(v);
  if (s.length < min || s.length > max) return null;
  return s;
}

function isSafeDocId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

module.exports = {
  COUPON, LIMITS, CODE_ALPHABET,
  generateCouponCode, normalizeCouponCode,
  signCoupon, verifyCouponSignature, evaluateCoupon,
  selectRewardReviews, eligibleRewardReviews, hasActiveCoupon, validateReviewInput,
  detectImageType, sha256, textFingerprint, cleanReason, cleanText, isSafeDocId, toMs
};
