/* ════════════════════════════════════════════════════
   APARIENCIA DEL PERFIL — catálogo de personalización (solo estética).
   · Se guarda en users/{uid}.appearance = { theme, frame, banner, title }.
   · Todo es CSS: no se suben ni se guardan imágenes.
   · Ninguna opción da ventajas, ni cuesta dinero, ni afecta a cupones o recompensas.
   · Los títulos son DECORATIVOS: no representan logros conseguidos.

   DESBLOQUEOS FUTUROS: una opción con `unlock` aparece bloqueada hasta que el
   documento userUnlocks/{uid} (solo lo escribe el servidor, p. ej. una Cloud
   Function de una promoción) contenga "<tipo>:<id>" en su lista `items`.
   Las reglas de Firestore aceptan las opciones gratuitas (FREE_IDS, que deben
   coincidir con la lista de firestore.rules; lo comprueba una prueba) o las
   desbloqueadas en userUnlocks.
   Este módulo no importa nada: se puede usar en las pruebas de Node.
════════════════════════════════════════════════════ */

export const KINDS = ['theme', 'frame', 'banner', 'title'];

export const CATALOG = {
  theme: [
    { id: 'aldea',       name: 'Aldea clásica',       icon: '🏡', desc: 'Madera, hierba y oro: el estilo de siempre.' },
    { id: 'dorado',      name: 'Ayuntamiento dorado', icon: '🏛️', desc: 'Brillo de oro y piedra pulida.' },
    { id: 'constructor', name: 'Base del constructor', icon: '🔨', desc: 'Acero, engranajes y luz de taller.' },
    { id: 'guarida',     name: 'Guarida oscura',      icon: '🦇', desc: 'Sombras, obsidiana y fuego oscuro.' },
    { id: 'legendario',  name: 'Reino legendario',    icon: '👑', desc: 'Púrpura real y destellos de gloria.' },
    { id: 'arcano',      name: 'Arcano neón',         icon: '🔮', desc: 'Magia brillante y runas de energía.' }
  ],
  frame: [
    { id: 'madera',     name: 'Marco de madera',          icon: '🪵', desc: 'Tablones con remaches.' },
    { id: 'piedra',     name: 'Marco de piedra',          icon: '🪨', desc: 'Bloques de cantera.' },
    { id: 'dorado',     name: 'Marco dorado',             icon: '🥇', desc: 'Oro brillante con relieve.' },
    { id: 'cristal',    name: 'Marco de cristal mágico',  icon: '💎', desc: 'Cristal con aura de elixir.' },
    { id: 'legendario', name: 'Marco legendario',         icon: '🌟', desc: 'Anillo de fuego y oro en movimiento.' }
  ],
  banner: [
    { id: 'aldea',    name: 'Aldea',               icon: '🌳', desc: 'Colinas verdes al atardecer.' },
    { id: 'murallas', name: 'Murallas',            icon: '🧱', desc: 'Muros de piedra en hilera.' },
    { id: 'castillo', name: 'Castillo',            icon: '🏰', desc: 'Almenas bajo la luna.' },
    { id: 'elixir',   name: 'Elixir',              icon: '🧪', desc: 'Burbujas rosas de elixir.' },
    { id: 'oro',      name: 'Oro',                 icon: '🪙', desc: 'Monedas y destellos dorados.' },
    { id: 'batalla',  name: 'Paisaje de batalla',  icon: '⚔️', desc: 'Humo, brasas y cielo de guerra.' }
  ],
  title: [
    { id: 'ninguno',       name: 'Sin título',              icon: '—' },
    { id: 'guerrero',      name: 'Guerrero',                icon: '⚔️' },
    { id: 'constructor',   name: 'Constructor experto',     icon: '🔨' },
    { id: 'estratega',     name: 'Estratega',               icon: '🧠' },
    { id: 'leyenda',       name: 'Leyenda',                 icon: '🏆' },
    { id: 'coleccionista', name: 'Coleccionista',           icon: '💠' },
    { id: 'maestro',       name: 'Maestro de aldeas',       icon: '🏘️' },
    { id: 'defensor',      name: 'Defensor de la aldea',    icon: '🛡️' },
    { id: 'alquimista',    name: 'Alquimista del elixir',   icon: '⚗️' }
  ]
};

export const DEFAULT_APPEARANCE = Object.freeze({ theme: 'aldea', frame: 'dorado', banner: 'aldea', title: 'ninguno' });

/** Opciones gratuitas por tipo (las que no tienen `unlock`). */
export const FREE_IDS = Object.fromEntries(KINDS.map(k => [k, CATALOG[k].filter(o => !o.unlock).map(o => o.id)]));

export function findOption(kind, id) {
  return (CATALOG[kind] || []).find(o => o.id === id) || null;
}

/** ¿Puede el usuario usar esta opción? `unlocked` = Set de "tipo:id" (de userUnlocks/{uid}). */
export function isAvailable(kind, id, unlocked = new Set()) {
  const o = findOption(kind, id);
  return !!o && (!o.unlock || unlocked.has(`${kind}:${id}`));
}

/** Devuelve una apariencia completa y válida: lo desconocido o bloqueado vuelve al valor por defecto. */
export function normalizeAppearance(a, unlocked = new Set()) {
  const src = a && typeof a === 'object' ? a : {};
  const out = {};
  for (const k of KINDS) out[k] = isAvailable(k, src[k], unlocked) ? src[k] : DEFAULT_APPEARANCE[k];
  return out;
}

export function sameAppearance(a, b) {
  return KINDS.every(k => a[k] === b[k]);
}

export function isDefaultAppearance(a) {
  return sameAppearance(normalizeAppearance(a), DEFAULT_APPEARANCE);
}
