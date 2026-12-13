/* ════════════════════════════════════════════════════════════════
   CLASH SERVICES — módulo principal
   Autenticación (con recuperación de contraseña), navegación,
   contenido dinámico, reseñas, y carga diferida de Perfil, Admin y Editor.
════════════════════════════════════════════════════════════════ */
import { auth, db } from './firebase.js?v=c61ba9f791';
import {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signOut, sendPasswordResetEmail, updateProfile
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { doc, getDoc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { navigate, toast, escapeHtml, initials, onViewChange, observeReveals } from './ui.js?v=c61ba9f791';
import { session, emitSession, displayNameOf } from './session.js?v=c61ba9f791';
import { loadSiteContent, siteState } from './site-content.js?v=c61ba9f791';
import { renderServices, fillServiceSelect } from './services.js?v=c61ba9f791';
import { startPublicReviews, initReviewForm, setReviewFormAccess, renderPublicReviews } from './reviews.js?v=c61ba9f791';
import { openModal as openPayPal } from './paypal.js?v=c61ba9f791';

auth.languageCode = 'es';

/* ══════════════ AUTENTICACIÓN ══════════════ */
let authMode = 'login'; // 'login' | 'register' | 'reset'

function setAuthMode(mode) {
  authMode = mode;
  const btn = document.getElementById('login-submit-btn');
  const pass = document.getElementById('login-pass');
  const forgot = document.getElementById('login-forgot');
  const toggle = document.getElementById('login-toggle-text');
  const sub = document.getElementById('login-sub');
  const err = document.getElementById('login-error');
  err.textContent = ''; err.classList.remove('ok');
  pass.style.display = mode === 'reset' ? 'none' : '';
  forgot.style.display = mode === 'login' ? '' : 'none';
  pass.autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  if (mode === 'login') {
    btn.textContent = '⚡ INGRESAR';
    sub.textContent = '⚔️ PANEL DE SERVICIOS ⚔️';
    toggle.innerHTML = '¿No tienes cuenta? <a href="#" data-auth="register">Crear cuenta</a>';
  } else if (mode === 'register') {
    btn.textContent = '⚡ CREAR CUENTA';
    sub.textContent = '⚔️ ÚNETE A CLASH SERVICES ⚔️';
    toggle.innerHTML = '¿Ya tienes cuenta? <a href="#" data-auth="login">Inicia sesión</a>';
  } else {
    btn.textContent = '📧 ENVIAR ENLACE';
    sub.textContent = '🔑 RECUPERAR CONTRASEÑA';
    toggle.innerHTML = '<a href="#" data-auth="login">← Volver a iniciar sesión</a>';
  }
}

const AUTH_ERRORS = {
  'auth/invalid-email': 'Correo electrónico inválido.',
  'auth/user-not-found': 'Correo o contraseña incorrectos.',
  'auth/wrong-password': 'Correo o contraseña incorrectos.',
  'auth/invalid-credential': 'Correo o contraseña incorrectos.',
  'auth/email-already-in-use': 'Ya existe una cuenta con ese correo.',
  'auth/weak-password': 'La contraseña es demasiado débil (mínimo 6 caracteres).',
  'auth/too-many-requests': 'Demasiados intentos. Intenta más tarde.',
  'auth/user-disabled': 'Esta cuenta está deshabilitada. Contacta con soporte.',
  'auth/missing-email': 'Ingresa tu correo.',
  'auth/network-request-failed': 'Sin conexión. Revisa tu internet.'
};

async function handleAuthSubmit() {
  const email = document.getElementById('login-email').value.trim();
  const pass = document.getElementById('login-pass').value;
  const err = document.getElementById('login-error');
  err.classList.remove('ok');
  if (!email) { err.textContent = 'Ingresa tu correo.'; return; }

  if (authMode === 'reset') {
    err.textContent = '⏳ Enviando…';
    try {
      await sendPasswordResetEmail(auth, email);
      err.classList.add('ok');
      err.textContent = '📧 Si existe una cuenta con ese correo, recibirás un enlace seguro para restablecer tu contraseña. Revisa también la carpeta de spam.';
    } catch (e) {
      err.textContent = AUTH_ERRORS[e.code] || 'No se pudo enviar el correo. Intenta de nuevo.';
    }
    return;
  }

  if (!pass || pass.length < 6) { err.textContent = 'La contraseña debe tener al menos 6 caracteres.'; return; }
  err.textContent = authMode === 'login' ? '⏳ Verificando…' : '⏳ Creando cuenta…';
  try {
    if (authMode === 'login') await signInWithEmailAndPassword(auth, email, pass);
    else await createUserWithEmailAndPassword(auth, email, pass);
    err.textContent = '';
    document.getElementById('login-pass').value = '';
  } catch (e) {
    err.textContent = AUTH_ERRORS[e.code] || 'Ocurrió un error. Intenta de nuevo.';
  }
}

/** Crea el perfil users/{uid} la primera vez (solo campos permitidos por las reglas). */
async function ensureUserDoc(user) {
  const refUser = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(refUser);
    if (snap.exists()) return snap.data();
    let name = (user.displayName || (user.email || '').split('@')[0] || 'Clasher').replace(/[^\p{L}\p{N} _.\-]/gu, '').slice(0, 30);
    if (name.length < 2) name = 'Clasher';
    const data = { displayName: name, photoURL: '', bio: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
    await setDoc(refUser, data);
    if (!user.displayName) updateProfile(user, { displayName: name }).catch(() => {});
    return { ...data };
  } catch (e) {
    console.warn('No se pudo leer/crear el perfil:', e.code || e);
    return null;
  }
}

function refreshNavUser() {
  const name = displayNameOf();
  const av = document.getElementById('sb-avatar');
  const photo = (session.profile && session.profile.photoURL) || '';
  av.innerHTML = photo ? `<img src="${escapeHtml(photo)}" alt="">` : escapeHtml(initials(name));
  const homeName = document.getElementById('home-user-name');
  if (homeName) homeName.textContent = name;
}

let editorLoaded = false;
onAuthStateChanged(auth, async (user) => {
  const overlay = document.getElementById('login-overlay');
  const appEl = document.getElementById('app');
  session.user = user;
  session.isAdmin = false;
  session.profile = null;

  if (!user) {
    overlay.classList.remove('hidden');
    appEl.classList.remove('visible');
    document.getElementById('nb-admin').classList.remove('show');
    setReviewFormAccess(false);
    emitSession();
    return;
  }

  overlay.classList.add('hidden');
  appEl.classList.add('visible');
  session.profile = await ensureUserDoc(user);
  try {
    const tok = await user.getIdTokenResult();
    session.isAdmin = tok.claims.admin === true; // solo controla la interfaz
  } catch (_) { session.isAdmin = false; }
  document.getElementById('nb-admin').classList.toggle('show', session.isAdmin);
  refreshNavUser();
  setReviewFormAccess(true);
  emitSession();

  // Vista inicial desde el hash (#referencias, #perfil…). Por defecto: Servicios.
  const hashView = location.hash.replace('#', '');
  if (hashView && document.getElementById('view-' + hashView) && !(hashView === 'admin' && !session.isAdmin)) navigate(hashView);
  else navigate('servicios');

  // Editor visual: solo administradores, y solo si se pidió (?editor=1 o editor-visual.html)
  const wantsEditor = new URLSearchParams(location.search).get('editor') === '1';
  if (wantsEditor && !editorLoaded) {
    if (!session.isAdmin) {
      toast('El editor visual está reservado a administradores.', 'err', 7000);
    } else {
      editorLoaded = true;
      const m = await import('./editor.js?v=c61ba9f791');
      m.startEditor(siteState);
    }
  }
});

/* ══════════════ CARGA DIFERIDA DE MÓDULOS ══════════════ */
let profileMod = null, adminMod = null;
onViewChange(async (viewId) => {
  if (viewId === 'perfil' && session.user) {
    profileMod = profileMod || await import('./profile.js?v=c61ba9f791');
    profileMod.showProfile();
  }
  if (viewId === 'admin') {
    if (!session.isAdmin) { navigate('servicios'); return; }
    adminMod = adminMod || await import('./admin.js?v=c61ba9f791');
    adminMod.showAdmin();
  }
});

/* ══════════════ EVENTOS ══════════════ */
document.addEventListener('click', (e) => {
  const authLink = e.target.closest('[data-auth]');
  if (authLink) { e.preventDefault(); setAuthMode(authLink.dataset.auth); return; }

  const nav = e.target.closest('[data-nav]');
  if (nav && !e.target.isContentEditable) {
    e.preventDefault();
    navigate(nav.dataset.nav);
    const sid = nav.dataset.scrollService;
    if (sid && nav.dataset.nav === 'servicios') {
      setTimeout(() => document.querySelector(`.svc-card[data-service="${CSS.escape(sid)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 350);
    }
    return;
  }

  const pp = e.target.closest('[data-paypal-index]');
  if (pp) {
    const base = (siteState.data && siteState.data.bases_vip || [])[Number(pp.dataset.paypalIndex)];
    if (base) openPayPal(base);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !document.getElementById('login-overlay').classList.contains('hidden')) handleAuthSubmit();
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('#brand, #nb-logout')) {
    e.preventDefault(); e.target.click();
  }
});

document.getElementById('login-submit-btn').addEventListener('click', handleAuthSubmit);
document.getElementById('login-forgot').addEventListener('click', (e) => { e.preventDefault(); setAuthMode('reset'); });
document.getElementById('brand').addEventListener('click', () => navigate('servicios'));
document.getElementById('sb-avatar').addEventListener('click', () => navigate('perfil'));
document.getElementById('nb-admin').addEventListener('click', () => navigate('admin'));
document.getElementById('nb-logout').addEventListener('click', async () => {
  await signOut(auth);
  navigate('servicios');
  toast('Sesión cerrada. ¡Hasta pronto!', 'info');
});
document.getElementById('support-chat-btn')?.addEventListener('click', () => {
  const open = () => window.Tawk_API && typeof window.Tawk_API.maximize === 'function' && window.Tawk_API.maximize();
  if (!open()) setTimeout(open, 1500);
});
/* Pestaña activa (Servicios / Reseñas). Las páginas de detalle de un servicio cuentan como "Servicios". */
const SERVICE_VIEWS = new Set(['servicios', 'capital', 'll', 'muros', 'bases', 'cuentas']);
onViewChange((viewId) => {
  const main = SERVICE_VIEWS.has(viewId) ? 'servicios' : (viewId === 'referencias' ? 'referencias' : null);
  document.querySelectorAll('.main-tab').forEach(t => {
    const on = t.dataset.main === main;
    t.classList.toggle('active', on);
    t.setAttribute('aria-current', on ? 'page' : 'false');
  });
});

/* Formulario de reseña plegable */
document.getElementById('write-toggle').addEventListener('click', (e) => {
  const panel = document.getElementById('write-panel');
  const open = panel.hidden;
  panel.hidden = !open;
  e.currentTarget.setAttribute('aria-expanded', String(open));
  e.currentTarget.textContent = open ? '✖ Cerrar formulario' : '✍️ Escribir una reseña';
  if (open) document.getElementById('ref-name')?.focus({ preventScroll: true });
});

window.addEventListener('cs:profile-updated', refreshNavUser);

/* ══════════════ INICIO ══════════════ */
setAuthMode('login');
renderServices();
fillServiceSelect();
initReviewForm();
startPublicReviews();
loadSiteContent().then(() => { renderPublicReviews(); observeReveals(document); }); // títulos de grupo con los textos de site.json
