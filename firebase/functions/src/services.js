'use strict';

/**
 * Lista OFICIAL de servicios que el backend acepta en las reseñas.
 * Los textos que ve el cliente se editan en site.json (editor visual),
 * pero los IDENTIFICADORES deben coincidir con js/services.js del frontend.
 * Solo se aceptan reseñas de estos servicios (sirve para validar el formulario
 * y para agrupar las reseñas por servicio en la web). Para la recompensa
 * cuentan 3 reseñas aprobadas en total, sean o no del mismo servicio.
 */
const SERVICES = Object.freeze({
  clanes:         'Venta de clanes',
  cuentas:        'Venta de cuentas',
  items:          'Venta de ítems',
  murallas:       'Maxeo de murallas',
  liga_leyenda:   'Bases para Liga Leyenda',
  membresia_vip:  'Membresía VIP',
  bot_donaciones: 'Bot para donar en los clanes',
  mantenimiento:  'Mantenimiento de cuentas',
  bases_th:       'Diseño de bases TH simples',
  capital:        'Maxeo de capital',
  bases_vip:      'Bases VIP (nombre con muros)'
});

function isValidServiceId(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(SERVICES, id);
}

/**
 * Reseñas del sistema anterior: el servicio era TEXTO LIBRE (campo "service").
 * Se intenta asignarlo a un servicio actual para agruparlo en la web.
 * Si no se reconoce, devuelve null y la reseña se muestra en "Otros servicios"
 * con su texto original. Nunca modifica el texto guardado.
 */
const LEGACY_KEYWORDS = [
  ['bases_vip',      /\bvip\b.*\bbase|\bbase.*\bvip\b|nombre/],
  ['membresia_vip',  /membres/],
  ['capital',        /capital/],
  ['murallas',       /mur(o|os|alla|allas)\b/],
  ['liga_leyenda',   /liga|leyenda|legend/],
  ['bot_donaciones', /\bbot\b|donac|donar/],
  ['mantenimiento',  /manten/],
  ['clanes',         /\bclan(es)?\b/],
  ['cuentas',        /\bcuenta/],
  ['items',          /[ií]tem|skin|runa|martillo|libro|decoraci|objeto|habilidad/],
  ['bases_th',       /\bth\s?\d*\b|ayuntamiento|dise[nñ]o de base|\bbase/]
];
function guessServiceId(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!t.trim()) return null;
  for (const [id, re] of LEGACY_KEYWORDS) if (re.test(t)) return id;
  return null;
}

module.exports = { SERVICES, isValidServiceId, guessServiceId };
