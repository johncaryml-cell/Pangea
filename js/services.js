/* ════════════════════════════════════════════════════
   SERVICIOS — catálogo por defecto.
   Los textos se pueden cambiar desde el editor visual (se guardan en
   site.json → servicios[]). Los "id" NO se cambian: deben coincidir con
   firebase/functions/src/services.js, que es la lista oficial del backend.
   No hay precios: todo se cotiza por WhatsApp.
════════════════════════════════════════════════════ */
import { escapeHtml, waLink, WA_ICON } from './ui.js?v=4fcb3f88a4';

export const DEFAULT_SERVICES = [
  {
    id: 'clanes', icon: '🛡️', titulo: 'Venta de clanes', etiqueta: 'CLANES',
    resumen: 'Adquiere un clan ya formado y empieza a liderar desde el primer día.',
    descripcion: 'Consúltanos los clanes disponibles en este momento. Te mostramos sus características y resolvemos tus dudas antes de que decidas.',
    puntos: ['Consulta disponibilidad y características de cada clan', 'Te explicamos cómo se realiza la entrega', 'Atención personalizada por WhatsApp'],
    mensaje: 'Hola, me interesa la venta de clanes. ¿Qué clanes tienen disponibles?'
  },
  {
    id: 'cuentas', icon: '👑', titulo: 'Venta de cuentas', etiqueta: 'CUENTAS', vista: 'cuentas',
    resumen: 'Cuentas de Clash of Clans con los héroes y el progreso indicados en cada ficha.',
    descripcion: 'Revisa el catálogo de cuentas disponibles con el nivel de cada héroe y su estado. Si buscas algo concreto, escríbenos.',
    puntos: ['Catálogo con nivel de cada héroe', 'Estado visible: disponible, en proceso o vendida', 'Cotización directa por WhatsApp'],
    mensaje: 'Hola, me interesa comprar una cuenta de Clash of Clans. ¿Qué opciones tienen?'
  },
  {
    id: 'items', icon: '💎', titulo: 'Venta de ítems', etiqueta: 'ÍTEMS',
    resumen: 'Habilidades, skins, objetos mágicos, runas, martillos, libros, decoraciones y más.',
    descripcion: 'Dinos qué objeto necesitas y te confirmamos si está disponible para tu cuenta.',
    puntos: ['Habilidades y skins', 'Objetos mágicos, runas, martillos y libros', 'Decoraciones y otros objetos disponibles'],
    mensaje: 'Hola, quiero consultar la venta de ítems (habilidades, skins, objetos mágicos, runas, martillos, libros, decoraciones…).'
  },
  {
    id: 'murallas', icon: '🧱', titulo: 'Maxeo de murallas', etiqueta: 'MURALLAS', vista: 'muros',
    resumen: 'Sube tus muros de nivel y blinda tu aldea. Dos modalidades para elegir.',
    descripcion: 'Antes de contratar te explicamos cómo funciona cada modalidad, sus tiempos y sus riesgos para que elijas con toda la información.',
    modalidades: [
      { titulo: '✋ Manual al 100%', texto: 'Todo el proceso lo realiza a mano una persona de nuestro equipo.' },
      { titulo: '🤖 Semimanual con bot', texto: 'Combina trabajo manual con apoyo de un bot de automatización.' }
    ],
    puntos: ['Acceso mediante código temporal de Supercell ID, sin pedir contraseñas', 'Plazo máximo de entrega de 7 días según nuestros términos'],
    mensaje: 'Hola, quiero cotizar el maxeo de murallas. ¿Me explican la modalidad manual y la semimanual con bot?'
  },
  {
    id: 'liga_leyenda', icon: '⚔️', titulo: 'Bases para Liga Leyenda', etiqueta: 'LIGA LEYENDA', vista: 'll',
    resumen: 'Diseños de bases pensados para competir y defender en Liga Leyenda.',
    descripcion: 'Distribuciones probadas y orientadas a resistir los ataques más exigentes. Mira el catálogo o pide una a tu medida.',
    puntos: ['Catálogo de bases disponibles', 'Diseños orientados a la competición', 'Asesoría por WhatsApp'],
    mensaje: 'Hola, quiero cotizar una base para Liga Leyenda.'
  },
  {
    id: 'membresia_vip', icon: '🌟', titulo: 'Membresía VIP', etiqueta: 'VIP',
    resumen: 'Acceso a beneficios especiales para clientes VIP.',
    descripcion: 'Pregúntanos qué beneficios incluye actualmente la membresía y cómo acceder a ella.',
    puntos: ['Beneficios especiales para miembros', 'Información detallada por WhatsApp'],
    mensaje: 'Hola, quiero información sobre la Membresía VIP y sus beneficios.'
  },
  {
    id: 'bot_donaciones', icon: '🤖', titulo: 'Bot para donar en los clanes', etiqueta: 'AUTOMATIZACIÓN',
    resumen: 'Automatiza las donaciones de tropas en tu clan.',
    descripcion: 'Te explicamos cómo funciona, qué necesitas y los riesgos de usar automatización antes de contratar.',
    puntos: ['Automatización de donaciones', 'Explicación del funcionamiento antes de contratar'],
    mensaje: 'Hola, me interesa el bot para donar en los clanes. ¿Cómo funciona?'
  },
  {
    id: 'mantenimiento', icon: '🛠️', titulo: 'Mantenimiento de cuentas', etiqueta: 'MANTENIMIENTO',
    resumen: 'Asistencia y mantenimiento para que tu cuenta siga progresando.',
    descripcion: 'Cuéntanos qué necesita tu cuenta y te proponemos un plan de mantenimiento.',
    puntos: ['Asistencia personalizada', 'Mantenimiento de tu cuenta según lo acordado'],
    mensaje: 'Hola, quiero información sobre el mantenimiento de cuentas.'
  },
  {
    id: 'bases_th', icon: '🏰', titulo: 'Diseño de bases TH simples', etiqueta: 'DISEÑO TH',
    resumen: 'Diseños de bases para diferentes niveles de Ayuntamiento.',
    descripcion: 'Indícanos tu nivel de Ayuntamiento y el objetivo de la base (guerra, farmeo, trofeos) y te asesoramos.',
    puntos: ['Diseños para distintos niveles de TH', 'Asesoría según tu objetivo'],
    mensaje: 'Hola, quiero un diseño de base TH. Mi nivel de Ayuntamiento es: '
  },
  {
    id: 'capital', icon: '💰', titulo: 'Maxeo de capital', etiqueta: 'CAPITAL DEL CLAN', vista: 'capital',
    resumen: 'Mejoras y progreso de la capital de tu clan sin años de farmeo.',
    descripcion: 'Acelera las mejoras de tus distritos. Te damos una cotización personalizada según lo que necesites.',
    puntos: ['Mejoras de distritos de la capital', 'Cotización personalizada'],
    mensaje: 'Hola, quiero cotizar el maxeo de la capital del clan.'
  }
];

export const SERVICE_IDS = DEFAULT_SERVICES.map(s => s.id);

/** Para el formulario de reseñas también se acepta "Bases VIP" (producto existente). */
export const REVIEWABLE_EXTRA = [{ id: 'bases_vip', titulo: 'Bases VIP (nombre con muros)' }];

let current = DEFAULT_SERVICES.map(s => ({ ...s }));

/** Combina los textos de site.json con los valores por defecto (los ids siempre son los oficiales). */
export function mergeServices(fromSite) {
  const byId = new Map(Array.isArray(fromSite) ? fromSite.filter(s => s && s.id).map(s => [s.id, s]) : []);
  return DEFAULT_SERVICES.map(def => {
    const s = byId.get(def.id) || {};
    const pick = (k) => (typeof s[k] === 'string' && s[k].trim() ? s[k] : def[k]);
    return {
      ...def,
      icon: pick('icon'), titulo: pick('titulo'), etiqueta: pick('etiqueta'),
      resumen: pick('resumen'), descripcion: pick('descripcion'), mensaje: pick('mensaje'),
      puntos: Array.isArray(s.puntos) && s.puntos.length ? s.puntos.map(String) : def.puntos,
      modalidades: Array.isArray(s.modalidades) && s.modalidades.length ? s.modalidades : def.modalidades
    };
  });
}

export function setServices(list) { current = list; renderServices(); fillServiceSelect(); }
export function getServices() { return current; }
export function serviceName(id) {
  return (current.find(s => s.id === id) || REVIEWABLE_EXTRA.find(s => s.id === id) || {}).titulo || id;
}

function serviceCard(s) {
  const modes = Array.isArray(s.modalidades) && s.modalidades.length ? `
    <div class="svc-modes">${s.modalidades.map(m => `
      <div class="svc-mode"><h4>${escapeHtml(m.titulo)}</h4><p>${escapeHtml(m.texto)}</p></div>`).join('')}
    </div>` : '';
  return `
    <article class="svc-card reveal" data-service="${escapeHtml(s.id)}">
      <div class="svc-head">
        <div class="svc-icon" aria-hidden="true">${escapeHtml(s.icon)}</div>
        <div>
          <h3 class="svc-title">${escapeHtml(s.titulo)}</h3>
          <span class="svc-tag">${escapeHtml(s.etiqueta || '')} · PRECIO A CONSULTAR</span>
        </div>
      </div>
      <p class="svc-summary">${escapeHtml(s.resumen)}</p>
      <p class="svc-desc">${escapeHtml(s.descripcion)}</p>
      ${modes}
      ${(s.puntos || []).length ? `<ul class="svc-points">${s.puntos.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : ''}
      <div class="svc-actions">
        <a class="cs-btn cs-btn-wa" target="_blank" rel="noopener" href="${waLink(s.mensaje)}">${WA_ICON} Solicitar cotización</a>
        ${s.vista ? `<button class="cs-btn cs-btn-ghost" type="button" data-nav="${escapeHtml(s.vista)}">Ver más →</button>` : ''}
      </div>
    </article>`;
}

export function renderServices() {
  const grid = document.getElementById('services-grid');
  if (grid && !document.body.classList.contains('ve-editing')) {
    grid.innerHTML = current.map(serviceCard).join('');
  }
  const home = document.getElementById('home-services');
  if (home) {
    home.innerHTML = current.map(s => `
      <div class="home-card reveal" data-nav="${escapeHtml(s.vista || 'servicios')}" data-scroll-service="${escapeHtml(s.id)}" tabindex="0" role="button">
        <div class="card-icon">${escapeHtml(s.icon)}</div>
        <div class="card-title">${escapeHtml(s.titulo)}</div>
        <div class="card-sub">${escapeHtml(s.resumen)}</div>
        <div class="card-arrow">→</div>
      </div>`).join('');
  }
}

export function fillServiceSelect() {
  const sel = document.getElementById('ref-service');
  if (!sel) return;
  const value = sel.value;
  sel.innerHTML = '<option value="">— Selecciona el servicio contratado —</option>' +
    [...current, ...REVIEWABLE_EXTRA].map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.titulo)}</option>`).join('');
  sel.value = value;
}
