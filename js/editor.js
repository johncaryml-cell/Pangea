/* ════════════════════════════════════════════════════════════════
   EDITOR VISUAL EN VIVO — se carga solo para administradores
   (claim admin:true de Firebase) al abrir editor-visual.html o
   index.html?editor=1.  Doble protección:
     1. Firebase: sin claim de admin este módulo ni siquiera se carga.
     2. GitHub: guardar exige un Personal Access Token con permiso
        contents:write sobre el repositorio (lo valida GitHub, no el navegador).
   Funciones conservadas del editor original: navbar, portada, textos de
   Capital / Liga / Muros, Términos (Markdown), Bases VIP, Bases de Liga,
   Cuentas, subida de imágenes a img/ y commit de site.json.
   Nuevo: edición de los 10 servicios y pago PayPal opcional por base VIP.
════════════════════════════════════════════════════════════════ */
import { escapeHtml, safeUrl, navigate } from './ui.js?v=acbb5c3c4f';
import { normalizeSiteData } from './site-content.js?v=acbb5c3c4f';

/* ── Configuración fija del repositorio ── */
const VE_OWNER = 'johncaryml-cell';
const VE_REPO = 'Pangea';
const VE_BRANCH = 'main';
const VE_PATH = 'site.json';
const VE_API = `https://api.github.com/repos/${VE_OWNER}/${VE_REPO}/contents/${encodeURIComponent(VE_PATH)}`;
const VE_IMG_API_BASE = `https://api.github.com/repos/${VE_OWNER}/${VE_REPO}/contents/img/`;

let veToken = null;          // solo en memoria, nunca persistido
let veData = null;           // site.json en memoria (fuente de verdad al guardar)
let vePendingUploads = {};   // { "bases_vip.0": File, ... }
let veUploadTarget = null;
let siteStateRef = null;

/* ── Valores por defecto de tarjetas nuevas ── */
const veNewId = (prefix) => `${prefix}_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
const veDefaultBaseVip = () => ({ id: veNewId('v'), type: 'vip', name: 'Nueva Base VIP', price: 0, priceLabel: '', paypal: false, img: '', desc: '', icon: '💎' });
const veDefaultLigaBase = () => ({ id: veNewId('ll'), img: '', desc: 'Descripción de la base…', precio: '' });
const veDefaultCuenta = () => ({
  id: veNewId('c'), img: '', nombre: 'Nueva cuenta', desc: 'Descripción breve de la cuenta.', precio: '', estado: 'Disponible',
  heroes: { rey: '0', reina: '0', centinela: '0', duque: '0', luchadora: '0', principe: '0' }
});

function veSetPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (cur[k] === undefined) cur[k] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function veToast(msg, type) {
  const t = document.getElementById('ve-toast');
  t.textContent = msg;
  t.className = 've-show ' + (type === 'err' ? 've-err' : 've-ok');
  clearTimeout(t._veTimer);
  t._veTimer = setTimeout(() => t.classList.remove('ve-show'), 6000);
}

const veUtf8ToBase64 = (str) => btoa(unescape(encodeURIComponent(str)));
const veFileToBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});

const ed = (path, html, tag = 'span', extra = '') =>
  `<${tag} data-edit-path="${escapeHtml(path)}" contenteditable="true" spellcheck="false" ${extra}>${html}</${tag}>`;

function veBind(el, path) {
  if (!el) return;
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('data-edit-path', path);
  el.setAttribute('spellcheck', 'false');
}

/* ── Imágenes ── */
function veTriggerImageUpload(section, index) {
  veUploadTarget = { section, index };
  document.getElementById('ve-file-input').click();
}
function veOnFileChosen() {
  const input = document.getElementById('ve-file-input');
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || !veUploadTarget) return;
  if (!/^image\//.test(file.type)) { veToast('El archivo debe ser una imagen.', 'err'); return; }
  const { section, index } = veUploadTarget;
  vePendingUploads[`${section}.${index}`] = file;
  const imgEl = document.querySelector(`img[data-img-target="${section}.${index}"]`);
  if (imgEl) imgEl.src = URL.createObjectURL(file);
  veToast('Imagen lista — se subirá a GitHub al hacer clic en Guardar.', 'ok');
}

/* ── Render editable ── */
function veRenderNavbar(navbar) {
  const cont = document.getElementById('nb-links');
  if (!cont || !Array.isArray(navbar)) return;
  cont.innerHTML = navbar.map((item, i) => `
    <div class="nb-item ${i === 0 ? 'active' : ''}" data-view="${escapeHtml(item.id)}">
      ${ed(`navbar.${i}.icon`, escapeHtml(item.icon || ''), 'span', 'class="icon"')}
      ${ed(`navbar.${i}.label`, escapeHtml(item.label || ''))}
    </div>`).join('');
}

const imgWrap = (section, i, cls, src, alt) => `
  <div class="ve-img-wrap" data-ve-upload="${section}" data-ve-index="${i}">
    <img class="${cls}" data-img-target="${section}.${i}" src="${escapeHtml(safeUrl(src))}" alt="${escapeHtml(alt)}" onerror="this.removeAttribute('src')">
  </div>`;
const delBtn = (section, i, title) => `<button class="ve-del-btn ve-admin-only" data-ve-del="${section}" data-ve-index="${i}" title="${title}">🗑️</button>`;
const addCard = (section, label, style = '') => `<div class="ve-add-card ve-admin-only" data-ve-add="${section}" style="${style}"><span class="ve-plus">➕</span><span>${label}</span></div>`;

function veRenderBasesVip(bases) {
  const cont = document.getElementById('bases-container');
  if (!cont) return;
  cont.innerHTML = bases.map((b, i) => `
    <div class="base-card vip" style="position:relative">
      ${delBtn('bases_vip', i, 'Eliminar base')}
      ${imgWrap('bases_vip', i, 'base-card-img', b.img, b.name || '')}
      <span class="base-badge badge-vip" style="position:absolute;top:10px;right:10px;">VIP</span>
      <div class="base-card-body">
        <h3>${ed(`bases_vip.${i}.icon`, escapeHtml(b.icon || '💎'))} ${ed(`bases_vip.${i}.name`, escapeHtml(b.name || ''))}</h3>
        ${ed(`bases_vip.${i}.desc`, escapeHtml(b.desc || ''), 'p')}
        <div class="base-price" style="font-size:1.05rem;color:#7dffb0;">💬 Precio a consultar</div>
        <div class="ve-paypal-row">
          <label><input type="checkbox" data-edit-path="bases_vip.${i}.paypal" ${b.paypal === true ? 'checked' : ''}> Permitir pago PayPal</label>
          <label>Precio PayPal (USD): <input type="number" min="0" step="0.01" data-edit-path="bases_vip.${i}.price" value="${Number(b.price) || 0}"></label>
        </div>
        <p class="ve-hint">El precio solo se ve dentro de la ventana de pago de PayPal, y solo si activas la casilla.</p>
      </div>
    </div>`).join('') + addCard('bases_vip', 'Añadir nueva Base VIP');
}

function veRenderLigaBases(bases) {
  const cont = document.getElementById('liga-bases-container');
  if (!cont) return;
  cont.innerHTML = bases.map((b, i) => `
    <div class="base-card" style="position:relative">
      ${delBtn('liga_bases', i, 'Eliminar base')}
      ${imgWrap('liga_bases', i, 'base-card-img', b.img, 'Base Liga Legendaria')}
      <span class="base-badge badge-premium" style="position:absolute;top:10px;right:10px;">⚔️ LL</span>
      <div class="base-card-body">
        ${ed(`liga_bases.${i}.desc`, escapeHtml(b.desc || ''), 'p')}
        <div class="base-price" style="font-size:1.05rem;color:#7dffb0;">💬 Consultar precio</div>
      </div>
    </div>`).join('') + addCard('liga_bases', 'Añadir base Liga Legendaria');
}

const HERO_FIELDS = [['rey', '👑', 'Rey'], ['reina', '🏹', 'Reina'], ['centinela', '🏛️', 'Centinela'], ['duque', '🐍', 'Duque'], ['luchadora', '⚒️', 'Luchadora'], ['principe', '🤴', 'Príncipe']];
function veRenderCuentas(cuentas) {
  const cont = document.getElementById('cuentas-container');
  if (!cont) return;
  const cards = cuentas.map((c, i) => {
    const h = c.heroes || {};
    return `
    <div class="account-card" style="position:relative">
      ${delBtn('cuentas', i, 'Eliminar cuenta')}
      ${imgWrap('cuentas', i, 'account-img', c.img, c.nombre || 'Cuenta')}
      <div class="heroes-row">${HERO_FIELDS.map(([k, icon, label]) => `
        <div class="hero-box"><span class="hb-icon">${icon}</span>${ed(`cuentas.${i}.heroes.${k}`, escapeHtml(h[k] ?? '0'), 'span', 'class="hb-lvl"')}<span style="font-size:.5rem;color:#888">${label}</span></div>`).join('')}
      </div>
      <div class="account-body">
        ${ed(`cuentas.${i}.nombre`, escapeHtml(c.nombre || ''), 'h3')}
        ${ed(`cuentas.${i}.desc`, escapeHtml(c.desc || ''), 'p')}
        <div class="account-footer">
          <span class="account-price" style="font-size:.85rem;color:#7dffb0;">Precio a consultar</span>
          <select data-edit-path="cuentas.${i}.estado">
            ${['Disponible', 'En proceso', 'Vendida'].map(o => `<option value="${o}" ${c.estado === o ? 'selected' : ''}>${o}</option>`).join('')}
          </select>
        </div>
      </div>
    </div>`;
  }).join('');
  cont.innerHTML = `<div class="accounts-grid">${cards}${addCard('cuentas', 'Añadir nueva cuenta', 'min-height:280px;')}</div>`;
}

function veRenderServicios(servicios) {
  const grid = document.getElementById('services-grid');
  if (!grid) return;
  grid.innerHTML = servicios.map((s, i) => `
    <article class="svc-card in reveal" data-service="${escapeHtml(s.id)}">
      <div class="svc-head">
        ${ed(`servicios.${i}.icon`, escapeHtml(s.icon), 'div', 'class="svc-icon"')}
        <div>
          ${ed(`servicios.${i}.titulo`, escapeHtml(s.titulo), 'h3', 'class="svc-title"')}
          ${ed(`servicios.${i}.etiqueta`, escapeHtml(s.etiqueta || ''), 'span', 'class="svc-tag"')}
        </div>
      </div>
      ${ed(`servicios.${i}.resumen`, escapeHtml(s.resumen), 'p', 'class="svc-summary"')}
      ${ed(`servicios.${i}.descripcion`, escapeHtml(s.descripcion), 'p', 'class="svc-desc"')}
      ${Array.isArray(s.modalidades) && s.modalidades.length ? `<div class="svc-modes">${s.modalidades.map((m, j) => `
        <div class="svc-mode">${ed(`servicios.${i}.modalidades.${j}.titulo`, escapeHtml(m.titulo), 'h4')}${ed(`servicios.${i}.modalidades.${j}.texto`, escapeHtml(m.texto), 'p')}</div>`).join('')}</div>` : ''}
      <p class="ve-hint">Puntos destacados (uno por línea):</p>
      ${ed(`servicios.${i}.puntos`, escapeHtml((s.puntos || []).join('\n')), 'div', 'class="svc-points" data-edit-type="lines"')}
      <p class="ve-hint">Mensaje de WhatsApp prellenado:</p>
      ${ed(`servicios.${i}.mensaje`, escapeHtml(s.mensaje || ''), 'p', 'class="svc-desc"')}
      <p class="ve-hint">ID interno (no editable): <code>${escapeHtml(s.id)}</code></p>
    </article>`).join('');
}

function veApplyData(data) {
  veData = normalizeSiteData(data);
  if (siteStateRef) siteStateRef.data = veData;

  if (Array.isArray(veData.navbar)) veRenderNavbar(veData.navbar);

  veData.inicio = veData.inicio || {};
  const t = document.getElementById('inicio-titulo-principal');
  const s = document.getElementById('inicio-subtitulo');
  veBind(t, 'inicio.titulo_principal');
  veBind(s, 'inicio.mensaje');   // mensaje principal (el antiguo "subtitulo" se conserva sin tocar)
  if (veData.inicio.titulo_principal) t.innerText = veData.inicio.titulo_principal;
  if (veData.inicio.mensaje) s.innerText = veData.inicio.mensaje;

  [['capital', '#view-capital'], ['liga', '#view-ll'], ['muros', '#view-muros']].forEach(([key, sel]) => {
    veData[key] = veData[key] || {};
    const descEl = document.querySelector(`${sel} .hero-phrase`);
    veBind(descEl, `${key}.desc`);
    if (descEl && veData[key].desc) descEl.innerText = veData[key].desc;
  });

  veData.terminos = veData.terminos || {};
  const tituloEl = document.getElementById('terminos-titulo');
  veBind(tituloEl, 'terminos.titulo');
  if (veData.terminos.titulo) tituloEl.innerText = veData.terminos.titulo;
  // Se edita el Markdown crudo (editar el HTML renderizado rompería la fuente).
  const contEl = document.getElementById('terminos-contenido');
  veBind(contEl, 'terminos.contenido');
  contEl.innerText = veData.terminos.contenido || contEl.innerText;
  contEl.style.whiteSpace = 'pre-wrap';

  veRenderServicios(veData.servicios);
  veRenderBasesVip(veData.bases_vip);
  veRenderLigaBases(veData.liga_bases);
  veRenderCuentas(veData.cuentas);
}

/**
 * Lee el texto de un campo editable conservando los saltos de línea.
 * innerText pierde los <br> cuando el elemento está en una vista oculta
 * (display:none), así que en ese caso se recorre el DOM a mano.
 */
function editableText(el) {
  if (el.getClientRects().length) return el.innerText;
  let out = '';
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) out += c.data;
      else if (c.nodeName === 'BR') out += '\n';
      else {
        if (/^(DIV|P|LI|H[1-6])$/.test(c.nodeName) && out && !out.endsWith('\n')) out += '\n';
        walk(c);
      }
    }
  };
  walk(el);
  return out;
}

function veCollect() {
  document.querySelectorAll('[data-edit-path]').forEach(el => {
    const path = el.getAttribute('data-edit-path');
    let value;
    if (el.tagName === 'SELECT') value = el.value;
    else if (el.tagName === 'INPUT' && el.type === 'checkbox') value = el.checked;
    else if (el.tagName === 'INPUT' && el.type === 'number') value = Math.max(0, Number(el.value) || 0);
    else if (el.dataset.editType === 'lines') value = editableText(el).split('\n').map(x => x.trim()).filter(Boolean);
    else {
      value = editableText(el);
      if (path !== 'terminos.contenido') value = value.trim();
    }
    veSetPath(veData, path, value);
  });
  // Coherencia de Bases VIP: priceLabel solo como dato interno para PayPal
  veData.bases_vip.forEach(b => {
    b.price = Number(b.price) || 0;
    b.priceLabel = b.price > 0 ? `$${b.price.toFixed(2)} USD` : '';
    b.paypal = b.paypal === true && b.price > 0;
  });
  return veData;
}

function veRerenderSection(section) {
  if (section === 'bases_vip') veRenderBasesVip(veData.bases_vip);
  if (section === 'liga_bases') veRenderLigaBases(veData.liga_bases);
  if (section === 'cuentas') veRenderCuentas(veData.cuentas);
}

function veAddItem(section) {
  veCollect();
  if (section === 'bases_vip') veData.bases_vip.push(veDefaultBaseVip());
  if (section === 'liga_bases') veData.liga_bases.push(veDefaultLigaBase());
  if (section === 'cuentas') veData.cuentas.push(veDefaultCuenta());
  veRerenderSection(section);
  veToast('Tarjeta añadida. Edita sus campos y no olvides Guardar.', 'ok');
}

function veDeleteItem(section, index) {
  if (!confirm('¿Eliminar esta tarjeta? Se aplicará al hacer clic en "Guardar Cambios en Vivo".')) return;
  veCollect();
  veData[section].splice(index, 1);
  Object.keys(vePendingUploads).filter(k => k.startsWith(section + '.')).forEach(k => delete vePendingUploads[k]);
  veRerenderSection(section);
  veToast('Tarjeta eliminada. Recuerda hacer clic en Guardar.', 'ok');
}

/* ── API de GitHub ── */
const ghHeaders = (json) => ({
  'Authorization': `Bearer ${veToken}`,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(json ? { 'Content-Type': 'application/json' } : {})
});

async function veGithubGetSha() {
  const res = await fetch(`${VE_API}?ref=${VE_BRANCH}`, { headers: ghHeaders(false), cache: 'no-store' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`(${res.status}) ${body.message || 'No se pudo leer site.json en GitHub.'}`);
  }
  const json = await res.json();
  return { sha: json.sha, contentB64: json.content };
}

async function veGithubCommitJson(obj, sha) {
  const res = await fetch(VE_API, {
    method: 'PUT', headers: ghHeaders(true),
    body: JSON.stringify({
      message: `Editor visual: actualizar site.json (${new Date().toISOString()})`,
      content: veUtf8ToBase64(JSON.stringify(obj, null, 2)), sha, branch: VE_BRANCH
    })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`(${res.status}) ${body.message || 'Falló el commit de site.json.'}`);
  return body;
}

async function veGithubUploadImage(file, section, id) {
  const base64 = await veFileToBase64(file);
  let ext = (file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
  const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = `${section}-${safeId}-${Date.now()}.${ext}`;
  const res = await fetch(VE_IMG_API_BASE + encodeURIComponent(filename), {
    method: 'PUT', headers: ghHeaders(true),
    body: JSON.stringify({ message: `Editor visual: subir imagen ${filename}`, content: base64, branch: VE_BRANCH })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`(${res.status}) ${body.message || `Falló la subida de ${filename}.`}`);
  return `img/${filename}`;
}

/* ── Conectar ── */
async function veConnect() {
  const input = document.getElementById('ve-token-input');
  const errEl = document.getElementById('ve-token-error');
  const btn = document.getElementById('ve-token-connect');
  const token = input.value.trim();
  errEl.textContent = '';
  if (!token) { errEl.textContent = 'Pega tu Personal Access Token.'; return; }
  btn.disabled = true;
  btn.textContent = 'Verificando…';
  veToken = token;
  input.value = '';
  try {
    const { contentB64 } = await veGithubGetSha();
    let data;
    try { data = JSON.parse(decodeURIComponent(escape(atob(contentB64.replace(/\n/g, ''))))); }
    catch (_) { data = await (await fetch('site.json', { cache: 'no-store' })).json(); }

    document.body.classList.add('ve-editing');
    veApplyData(data);
    document.getElementById('ve-token-overlay').classList.add('ve-hidden');
    const pill = document.getElementById('ve-status-pill');
    pill.classList.remove('ve-hidden');
    pill.classList.add('ve-connected');
    document.getElementById('ve-status-text').textContent = 'Editor conectado';
    const saveBtn = document.getElementById('ve-save-btn');
    saveBtn.classList.remove('ve-hidden');
    saveBtn.disabled = false;
    veToast('Conectado. Edita texto en la página o usa ➕ / 🗑️ en las tarjetas.', 'ok');
  } catch (err) {
    veToken = null;
    errEl.textContent = err.message || 'Token inválido o sin permisos sobre el repositorio.';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Conectar y activar edición';
  }
}

/* ── Guardar (imágenes primero, luego site.json) ── */
async function veSave() {
  const saveBtn = document.getElementById('ve-save-btn');
  if (!veToken || !veData) return;
  saveBtn.disabled = true;
  const originalLabel = saveBtn.textContent;
  try {
    veCollect();
    const keys = Object.keys(vePendingUploads);
    let done = 0;
    for (const key of keys) {
      const [section, idxStr] = key.split('.');
      const item = veData[section] && veData[section][parseInt(idxStr, 10)];
      if (!item) continue;
      done++;
      saveBtn.textContent = `⏳ Subiendo imagen ${done}/${keys.length}…`;
      item.img = await veGithubUploadImage(vePendingUploads[key], section, item.id || idxStr);
    }
    vePendingUploads = {};
    saveBtn.textContent = '⏳ Guardando site.json…';
    const { sha } = await veGithubGetSha();
    await veGithubCommitJson(veData, sha);
    veToast('✅ Cambios guardados en GitHub (rama main). Cloudflare Pages publicará en 1–2 minutos.', 'ok');
  } catch (err) {
    veToast('❌ ' + (err.message || 'No se pudo guardar.'), 'err');
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = originalLabel;
  }
}

function veReset() {
  veToken = null;
  vePendingUploads = {};
  document.body.classList.remove('ve-editing');
  document.getElementById('ve-status-pill').classList.add('ve-hidden');
  document.getElementById('ve-status-pill').classList.remove('ve-connected');
  document.getElementById('ve-save-btn').classList.add('ve-hidden');
  document.getElementById('ve-token-input').value = '';
  document.getElementById('ve-token-error').textContent = '';
  document.getElementById('ve-token-overlay').classList.remove('ve-hidden');
}

/* ── Interfaz del editor (se inyecta al arrancar) ── */
const EDITOR_HTML = `
<div id="ve-token-overlay">
  <div class="ve-box">
    <h2>🔐 Editor Visual — Conexión GitHub</h2>
    <p class="ve-sub">
      Repositorio destino: <code>${VE_OWNER}/${VE_REPO}</code> · rama <code>${VE_BRANCH}</code> · archivo <code>${VE_PATH}</code> · imágenes en <code>img/</code>.<br>
      Pega un <strong>Personal Access Token</strong> <em>fine-grained</em> limitado a este repositorio con permiso <code>Contents: Read and write</code>.
      El token solo se guarda en memoria mientras esta pestaña está abierta y solo se envía a api.github.com.
    </p>
    <input type="password" id="ve-token-input" placeholder="github_pat_xxxx" autocomplete="off">
    <div class="ve-error" id="ve-token-error"></div>
    <button class="ve-btn" id="ve-token-connect">Conectar y activar edición</button>
    <button class="ve-btn" id="ve-token-cancel" style="background:transparent;color:#b8a07a;border:1.5px solid #4a3618">Salir del editor</button>
    <p class="ve-note">Se hace una lectura a la API de GitHub para verificar el token y obtener el <code>sha</code> actual de <code>site.json</code>.</p>
  </div>
</div>
<div id="ve-status-pill" class="ve-hidden"><span class="ve-dot"></span><span id="ve-status-text">Sin conectar</span><button id="ve-status-reset">cambiar token</button></div>
<button id="ve-save-btn" class="ve-hidden" disabled>💾 Guardar Cambios en Vivo</button>
<input type="file" id="ve-file-input" accept="image/*" style="display:none">
<div id="ve-toast"></div>`;

export function startEditor(siteState) {
  siteStateRef = siteState;
  if (!document.querySelector('link[data-editor-css]')) {
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/editor.css?v=acbb5c3c4f'; l.dataset.editorCss = '1';
    document.head.appendChild(l);
  }
  document.body.insertAdjacentHTML('beforeend', EDITOR_HTML);
  document.getElementById('ve-token-connect').addEventListener('click', veConnect);
  document.getElementById('ve-token-input').addEventListener('keydown', e => { if (e.key === 'Enter') { e.stopPropagation(); veConnect(); } });
  document.getElementById('ve-token-cancel').addEventListener('click', () => { location.href = 'index.html'; });
  document.getElementById('ve-save-btn').addEventListener('click', veSave);
  document.getElementById('ve-status-reset').addEventListener('click', veReset);
  document.getElementById('ve-file-input').addEventListener('change', veOnFileChosen);
  document.addEventListener('click', (e) => {
    const up = e.target.closest('[data-ve-upload]');
    if (up && document.body.classList.contains('ve-editing')) { veTriggerImageUpload(up.dataset.veUpload, Number(up.dataset.veIndex)); return; }
    const del = e.target.closest('[data-ve-del]');
    if (del) { veDeleteItem(del.dataset.veDel, Number(del.dataset.veIndex)); return; }
    const add = e.target.closest('[data-ve-add]');
    if (add) veAddItem(add.dataset.veAdd);
  });
  window.addEventListener('beforeunload', (e) => {
    if (veToken && Object.keys(vePendingUploads).length) { e.preventDefault(); e.returnValue = ''; }
  });
}

export { navigate };
