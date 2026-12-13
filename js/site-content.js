/* ════════════════════════════════════════════════════
   CONTENIDO DINÁMICO — site.json (gestionado por el editor visual)
   Lee site.json y lo vuelca en la página. Los precios guardados en
   site.json ya NO se muestran: todos los servicios se cotizan.
════════════════════════════════════════════════════ */
import { escapeHtml, safeUrl, waLink, WA_ICON } from './ui.js?v=acbb5c3c4f';
import { mergeServices, setServices } from './services.js?v=acbb5c3c4f';

export const siteState = { data: null };

/** Entradas que el menú debe tener siempre (se añaden si site.json no las trae). */
const REQUIRED_NAV = [
  { id: 'servicios',   icon: '🧰', label: 'Servicios', after: 'home' },
  { id: 'referencias', icon: '⭐', label: 'Reseñas',   after: 'cuentas' }
];

export function normalizeSiteData(data) {
  const d = (data && typeof data === 'object') ? data : {};
  if (Array.isArray(d.navbar)) {
    d.navbar = d.navbar.filter(i => i && i.id);
    for (const req of REQUIRED_NAV) {
      if (!d.navbar.some(i => i.id === req.id)) {
        const idx = d.navbar.findIndex(i => i.id === req.after);
        d.navbar.splice(idx >= 0 ? idx + 1 : d.navbar.length, 0, { id: req.id, icon: req.icon, label: req.label });
      }
    }
  }
  if (!Array.isArray(d.bases_vip)) d.bases_vip = [];
  if (!Array.isArray(d.liga_bases)) d.liga_bases = [];
  if (!Array.isArray(d.cuentas)) d.cuentas = [];
  d.servicios = mergeServices(d.servicios);
  return d;
}

export async function loadSiteContent() {
  try {
    const res = await fetch('site.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('No se pudo leer site.json');
    const data = normalizeSiteData(await res.json());
    siteState.data = data;
    applySiteContent(data);
    return data;
  } catch (err) {
    console.warn('site.json no disponible, se usa el contenido por defecto:', err.message);
    const data = normalizeSiteData({});
    siteState.data = data;
    setServices(data.servicios);
    renderBasesVip([]); renderLigaBases([]); renderCuentas([]);
    return data;
  }
}

export function applySiteContent(data) {
  if (Array.isArray(data.navbar) && data.navbar.length) renderNavbar(data.navbar);

  if (data.inicio) {
    if (data.inicio.titulo_principal) document.getElementById('inicio-titulo-principal').innerText = data.inicio.titulo_principal;
    // Mensaje principal: campo "inicio.mensaje" (editable en el editor visual). El antiguo
    // "inicio.subtitulo" se conserva en site.json pero ya no se muestra.
    if (data.inicio.mensaje) document.getElementById('inicio-subtitulo').innerText = data.inicio.mensaje;
  }
  [['capital', '#view-capital'], ['liga', '#view-ll'], ['muros', '#view-muros']].forEach(([key, sel]) => {
    if (data[key] && data[key].desc) {
      const el = document.querySelector(`${sel} .hero-phrase`);
      if (el) el.innerText = data[key].desc;
    }
  });

  if (data.terminos) {
    if (data.terminos.titulo) document.getElementById('terminos-titulo').innerText = data.terminos.titulo;
    if (data.terminos.contenido) {
      const cont = document.getElementById('terminos-contenido');
      cont.innerHTML = (typeof marked !== 'undefined')
        ? marked.parse(String(data.terminos.contenido))
        : `<p style="white-space:pre-wrap">${escapeHtml(data.terminos.contenido)}</p>`;
    }
  }

  setServices(data.servicios);
  renderBasesVip(data.bases_vip);
  renderLigaBases(data.liga_bases);
  renderCuentas(data.cuentas);
}

export function renderNavbar(navbar) {
  const nav = document.getElementById('nb-links');
  if (!nav) return;
  const active = document.querySelector('.view.active')?.id?.replace('view-', '') || 'home';
  nav.innerHTML = navbar.map(item => `
    <div class="nb-item ${item.id === active ? 'active' : ''}" data-view="${escapeHtml(item.id)}" tabindex="0" role="button">
      <span class="icon">${escapeHtml(item.icon || '')}</span> ${escapeHtml(item.label || item.id)}
    </div>`).join('');
}

/* ── Bases VIP: sin precio visible; cotización por WhatsApp.
      PayPal solo aparece si el admin activó "paypal" en esa base desde el editor. ── */
export function renderBasesVip(bases) {
  const c = document.getElementById('bases-container');
  if (!c) return;
  if (!bases.length) {
    c.innerHTML = '<p class="rv-empty">No hay bases disponibles por ahora. Escríbenos y te diseñamos la tuya.</p>';
    return;
  }
  c.innerHTML = bases.map((b, i) => `
    <div class="base-card vip reveal" style="position:relative">
      <img class="base-card-img" src="${escapeHtml(safeUrl(b.img))}" alt="${escapeHtml(b.name || 'Base VIP')}" loading="lazy" onerror="this.removeAttribute('src')">
      <span class="base-badge badge-vip" style="position:absolute;top:10px;right:10px;">VIP</span>
      <div class="base-card-body">
        <h3>${escapeHtml(b.icon || '💎')} ${escapeHtml(b.name || '')}</h3>
        <p>${escapeHtml(b.desc || '')}</p>
        <div class="base-price" style="font-size:1.05rem;color:#7dffb0;">💬 Precio a consultar</div>
        <a class="btn-buy btn-buy-vip" style="text-decoration:none;text-align:center;display:block;" target="_blank" rel="noopener"
           href="${waLink(`Hola, quiero cotizar la Base VIP: ${b.name || ''}`)}">💬 Solicitar cotización</a>
        ${b.paypal === true && Number(b.price) > 0
          ? `<button class="cs-btn cs-btn-ghost cs-btn-sm" style="width:100%;margin-top:8px;" data-paypal-index="${i}">💳 Pagar con PayPal</button>` : ''}
      </div>
    </div>`).join('');
}

export function renderLigaBases(bases) {
  const c = document.getElementById('liga-bases-container');
  if (!c) return;
  if (!bases.length) {
    c.innerHTML = '<p class="rv-empty" style="padding:12px 4px;">Próximamente nuevas bases de Liga Legendaria.</p>';
    return;
  }
  c.innerHTML = bases.map(b => `
    <div class="base-card reveal" style="position:relative">
      <img class="base-card-img" src="${escapeHtml(safeUrl(b.img))}" alt="Base Liga Legendaria" loading="lazy" onerror="this.removeAttribute('src')">
      <span class="base-badge badge-premium" style="position:absolute;top:10px;right:10px;">⚔️ LL</span>
      <div class="base-card-body">
        <p>${escapeHtml(b.desc || '')}</p>
        <a class="btn-buy" style="text-decoration:none;text-align:center;display:block;" target="_blank" rel="noopener"
           href="${waLink('Hola, me interesa esta base de Liga Legendaria: ' + (b.desc || ''))}">💬 Consultar precio</a>
      </div>
    </div>`).join('');
}

const HEROES = [['rey', '👑', 'Rey'], ['reina', '🏹', 'Reina'], ['centinela', '🏛️', 'Centinela'], ['duque', '🐍', 'Duque'], ['luchadora', '⚒️', 'Luchadora'], ['principe', '🤴', 'Príncipe']];
export function statusClass(estado) {
  if (estado === 'Disponible') return 'status-disponible';
  if (estado === 'En proceso') return 'status-en-proceso';
  if (estado === 'Vendida') return 'status-vendida';
  return 'status-en-venta';
}

export function renderCuentas(cuentas) {
  const c = document.getElementById('cuentas-container');
  if (!c) return;
  if (!cuentas.length) {
    c.innerHTML = `
      <div style="max-width:480px;margin:20px auto 0;text-align:center;background:linear-gradient(160deg,#1a1208ee,#100c04ee);border:1.5px solid var(--stone2);border-radius:16px;padding:48px 32px;">
        <div style="font-size:3rem;margin-bottom:14px;">🕓</div>
        <h3 style="font-family:'Luckiest Guy',cursive;color:var(--gold);font-size:1.3rem;letter-spacing:1px;margin-bottom:10px;">Aún no disponible</h3>
        <p style="color:var(--textdim);font-size:.92rem;line-height:1.6;margin-bottom:20px;">
          Estamos preparando nuevas cuentas para la venta. Escríbenos por WhatsApp si quieres que te avisemos apenas haya opciones disponibles.
        </p>
        <a href="${waLink('Hola, quiero que me avisen cuando haya cuentas disponibles')}" target="_blank" rel="noopener" class="btn-wa-big" style="font-size:1rem;padding:11px 26px;">${WA_ICON} Avísame por WhatsApp</a>
      </div>`;
    return;
  }
  c.innerHTML = `<div class="accounts-grid">${cuentas.map(acc => {
    const h = acc.heroes || {};
    return `
    <div class="account-card reveal">
      <img class="account-img" src="${escapeHtml(safeUrl(acc.img))}" alt="${escapeHtml(acc.nombre || 'Cuenta')}" loading="lazy" onerror="this.removeAttribute('src')">
      <div class="heroes-row">${HEROES.map(([k, icon, label]) => `
        <div class="hero-box"><span class="hb-icon">${icon}</span><span class="hb-lvl">${escapeHtml(h[k] ?? '-')}</span><span style="font-size:.5rem;color:#888">${label}</span></div>`).join('')}
      </div>
      <div class="account-body">
        <h3>${escapeHtml(acc.nombre || 'Cuenta')}</h3>
        <p>${escapeHtml(acc.desc || '')}</p>
        <div class="account-footer">
          ${acc.estado === 'Vendida'
            ? '<span class="account-price" style="font-size:.9rem;color:#888;">No disponible</span>'
            : `<a class="cs-btn cs-btn-wa cs-btn-sm" target="_blank" rel="noopener" href="${waLink('Hola, quiero consultar el precio de la cuenta: ' + (acc.nombre || ''))}">Consultar precio</a>`}
          <span class="status-badge ${statusClass(acc.estado)}">${escapeHtml(acc.estado || 'En venta')}</span>
        </div>
      </div>
    </div>`;
  }).join('')}</div>`;
}
