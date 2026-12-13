/* Estado de la sesión compartido entre módulos (solo para la interfaz:
   los permisos reales los comprueban las reglas y las Cloud Functions). */
export const session = {
  user: null,      // usuario de Firebase Auth
  profile: null,   // documento users/{uid}
  isAdmin: false   // claim admin:true leído del token (solo decide qué se MUESTRA)
};

const listeners = new Set();
export function onSessionChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function emitSession() { listeners.forEach(fn => { try { fn(session); } catch (e) { console.error(e); } }); }

export function displayNameOf(s = session) {
  return (s.profile && s.profile.displayName) || (s.user && s.user.displayName) ||
         (s.user && s.user.email ? s.user.email.split('@')[0] : 'Clasher');
}
