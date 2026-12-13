/* ════════════════════════════════════════════════════
   UI — utilidades compartidas (navegación, toasts, diálogos,
   copiar, WhatsApp, animaciones de revelado)
════════════════════════════════════════════════════ */
export const WA_NUMBER = '18295395068'; // +1 829-539-5068

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Solo permite URLs http(s) o rutas relativas en atributos src/href. */
export function safeUrl(url) {
  const s = String(url ?? '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s) || /^blob:/i.test(s)) return s;
  if (!s.includes(':') && !s.startsWith('//')) return s; // ruta relativa, p.ej. img/foto.jpg
  return '';
}

export function waLink(text) {
  return `https://wa.me/${WA_NUMBER}?text=${encodeURIComponent(text)}`;
}

export const WA_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>';

/* ── Navegación entre vistas ── */
const viewListeners = [];
export function onViewChange(fn) { viewListeners.push(fn); }

export function navigate(viewId) {
  const view = document.getElementById('view-' + viewId);
  if (!view) return;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nb-item').forEach(i => i.classList.remove('active'));
  view.classList.add('active');
  const item = document.querySelector(`.nb-item[data-view="${CSS.escape(viewId)}"]`);
  if (item) item.classList.add('active');
  window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  closeMobileNav();
  if (history.replaceState) history.replaceState(null, '', '#' + viewId);
  viewListeners.forEach(fn => { try { fn(viewId); } catch (e) { console.error(e); } });
  observeReveals(view);
}

export function toggleMobileNav() {
  document.getElementById('nb-links').classList.toggle('open');
  document.getElementById('nb-burger').classList.toggle('open');
}
export function closeMobileNav() {
  document.getElementById('nb-links')?.classList.remove('open');
  document.getElementById('nb-burger')?.classList.remove('open');
}

/* ── Toasts ── */
export function toast(msg, type = 'info', ms = 4800) {
  const box = document.getElementById('toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', type === 'err' ? 'alert' : 'status');
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, ms);
}

/* ── Diálogo (confirmación / motivo) ── */
export function openDialog({ title, message = '', input = null, confirmText = 'Confirmar', cancelText = 'Cancelar', danger = false }) {
  return new Promise(resolve => {
    const ov = document.getElementById('dialog');
    ov.innerHTML = `
      <div class="cs-dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
        <h3 id="dlg-title">${escapeHtml(title)}</h3>
        ${message ? `<p>${escapeHtml(message)}</p>` : ''}
        ${input ? (input.multiline
          ? `<textarea class="ref-textarea" id="dlg-input" maxlength="${input.maxLength || 300}" placeholder="${escapeHtml(input.placeholder || '')}"></textarea>`
          : `<input class="ref-input" id="dlg-input" maxlength="${input.maxLength || 300}" placeholder="${escapeHtml(input.placeholder || '')}">`) : ''}
        <div class="form-error" id="dlg-error"></div>
        <div class="row">
          <button class="cs-btn cs-btn-ghost" data-act="cancel">${escapeHtml(cancelText)}</button>
          <button class="cs-btn ${danger ? 'cs-btn-danger' : 'cs-btn-gold'}" data-act="ok">${escapeHtml(confirmText)}</button>
        </div>
      </div>`;
    ov.classList.add('open');
    const inp = ov.querySelector('#dlg-input');
    (inp || ov.querySelector('[data-act="ok"]')).focus();
    const close = (val) => { ov.classList.remove('open'); ov.innerHTML = ''; document.removeEventListener('keydown', onKey); resolve(val); };
    const ok = () => {
      if (input) {
        const v = inp.value.trim();
        if (input.required && v.length < (input.minLength || 1)) {
          ov.querySelector('#dlg-error').textContent = input.requiredMessage || 'Este campo es obligatorio.';
          return;
        }
        close(v);
      } else close(true);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter' && !(inp && inp.tagName === 'TEXTAREA')) ok();
    };
    document.addEventListener('keydown', onKey);
    ov.querySelector('[data-act="cancel"]').onclick = () => close(null);
    ov.querySelector('[data-act="ok"]').onclick = ok;
    ov.onclick = (e) => { if (e.target === ov) close(null); };
  });
}

/* ── Lightbox para imágenes ── */
export function openLightbox(src, alt = '') {
  const lb = document.getElementById('lightbox');
  if (!lb || !src) return;
  lb.innerHTML = `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
  lb.classList.add('open');
  lb.onclick = () => { lb.classList.remove('open'); lb.innerHTML = ''; };
}
document.addEventListener('click', (e) => {
  const img = e.target.closest('[data-zoom]');
  if (img && img.src) openLightbox(img.src, img.alt);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.getElementById('lightbox')?.classList.remove('open');
});

/* ── Copiar al portapapeles con microinteracción ── */
export async function copyText(text, btn) {
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (__) { ok = false; }
    ta.remove();
  }
  if (btn) {
    const label = btn.dataset.label || btn.innerHTML;
    btn.dataset.label = label;
    btn.classList.add('copied');
    btn.innerHTML = ok ? '✓ ¡Copiado!' : '✗ No se pudo copiar';
    setTimeout(() => { btn.classList.remove('copied'); btn.innerHTML = label; }, 1800);
  }
  return ok;
}

/* ── Revelado progresivo al hacer scroll ── */
let io = null;
export function observeReveals(root = document) {
  const els = root.querySelectorAll('.reveal:not(.in)');
  if (reducedMotion() || !('IntersectionObserver' in window)) { els.forEach(el => el.classList.add('in')); return; }
  if (!io) {
    io = new IntersectionObserver((entries) => {
      entries.forEach(en => { if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } });
    }, { rootMargin: '0px 0px -40px 0px', threshold: 0.08 });
  }
  els.forEach((el, i) => { el.style.transitionDelay = `${Math.min(i, 8) * 60}ms`; io.observe(el); });
}

/* ── Fechas ── */
export function fmtDate(v, withTime = false) {
  if (!v) return '—';
  const d = typeof v === 'number' ? new Date(v) : (v.toDate ? v.toDate() : new Date(v));
  if (isNaN(d)) return '—';
  return d.toLocaleString('es-DO', withTime
    ? { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' });
}
export function toMillis(v) {
  if (!v) return NaN;
  if (typeof v === 'number') return v;
  if (v.toMillis) return v.toMillis();
  return new Date(v).getTime();
}

export function initials(name) {
  return String(name || '??').trim().substring(0, 2).toUpperCase();
}

/** Efecto de luz que sigue al cursor en tarjetas (.svc-card). */
document.addEventListener('pointermove', (e) => {
  const card = e.target.closest?.('.svc-card');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--mx', `${e.clientX - r.left}px`);
  card.style.setProperty('--my', `${e.clientY - r.top}px`);
}, { passive: true });
