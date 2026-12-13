/* ════════════════════════════════════════════════════
   FIREBASE — configuración e inicialización (SDK v10, modular)
   La configuración web de Firebase es pública por diseño: la seguridad
   real está en las reglas de Firestore/Storage y en las Cloud Functions.
════════════════════════════════════════════════════ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";

export const firebaseConfig = {
  apiKey: "AIzaSyBV31eRHUcpQFpQ1xx7VnwGsGqymyy7VhY",
  authDomain: "pangea-clasharch.firebaseapp.com",
  projectId: "pangea-clasharch",
  storageBucket: "pangea-clasharch.firebasestorage.app",
  messagingSenderId: "587653225006",
  appId: "1:587653225006:web:3a00bec7440dd1af839dbf",
  measurementId: "G-PVDZXJJN3C"
};

export const fbApp     = initializeApp(firebaseConfig);
export const auth      = getAuth(fbApp);
export const db        = getFirestore(fbApp);
export const storage   = getStorage(fbApp);
export const functions = getFunctions(fbApp, 'us-central1');

/** Llama a una Cloud Function "callable" y devuelve su resultado. */
export async function callFn(name, data) {
  const res = await httpsCallable(functions, name)(data || {});
  return res.data;
}

/** Mensaje legible de un error de Firebase / Cloud Functions. */
export function fnErrorMessage(err) {
  if (!err) return 'Ocurrió un error.';
  const code = String(err.code || '');
  if (code.includes('unauthenticated')) return err.message || 'Debes iniciar sesión de nuevo.';
  if (code.includes('permission-denied')) return err.message || 'No tienes permiso para esta acción.';
  if (code.includes('unavailable') || code.includes('internal') && !err.message) return 'Servicio no disponible. Inténtalo de nuevo en un momento.';
  // «internal» en minúsculas lo genera el propio SDK cuando NO llega una respuesta válida de la función
  // (red, función no accesible públicamente —403 sin CORS—, o respuesta no JSON): no es un error de la lógica.
  if (code.includes('internal') && err.message === 'internal') {
    return 'No se recibió una respuesta válida del servidor (problema de red o la función no está accesible). Recarga la página y comprueba el estado antes de reintentar; si se repite, revisa la función en Firebase.';
  }
  if (code.includes('not-found') && /function/i.test(err.message || '')) return 'La función del servidor aún no está desplegada.';
  return err.message || 'Ocurrió un error. Inténtalo de nuevo.';
}
