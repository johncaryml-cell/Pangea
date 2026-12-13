'use strict';

/**
 * Lista OFICIAL de servicios que el backend acepta en las reseñas.
 * Los textos que ve el cliente se editan en site.json (editor visual),
 * pero los IDENTIFICADORES deben coincidir con js/services.js del frontend.
 * Solo se aceptan reseñas de estos servicios, y el conteo de
 * "3 servicios diferentes" se hace por este id, nunca por texto libre.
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

module.exports = { SERVICES, isValidServiceId };
