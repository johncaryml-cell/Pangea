/* ════════════════════════════════════════════════════
   PAYPAL — se conserva el flujo original (modal + gracias.html),
   pero ahora es OPCIONAL: solo se muestra en las Bases VIP en las
   que el administrador active "Pago PayPal" desde el editor visual.
   El SDK se descarga únicamente al abrir el modal.
════════════════════════════════════════════════════ */
import { toast } from './ui.js?v=ac1884ab67';

const PAYPAL_CLIENT_ID = 'AePArV57KsM4-RHEyqSMDJgjkskAPAuvYicJbaMZKVoWYtO3q1U1-evBJP0DtlOPF1KviyinVCb_lMCS';
let sdkPromise = null;

function loadSdk() {
  if (window.paypal) return Promise.resolve(window.paypal);
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `https://www.paypal.com/sdk/js?client-id=${PAYPAL_CLIENT_ID}&currency=USD`;
      s.onload = () => resolve(window.paypal);
      s.onerror = () => { sdkPromise = null; reject(new Error('No se pudo cargar PayPal')); };
      document.head.appendChild(s);
    });
  }
  return sdkPromise;
}

export function closeModal() {
  document.getElementById('pp-overlay').classList.remove('open');
  document.getElementById('pp-btn-container').innerHTML = '';
}

export async function openModal(product) {
  const price = Number(product.price);
  if (!(price > 0)) { toast('Esta base no tiene pago PayPal configurado. Solicita cotización por WhatsApp.', 'info'); return; }
  document.getElementById('modal-name-txt').textContent = product.name || 'Base VIP';
  document.getElementById('modal-price-txt').textContent = `$${price.toFixed(2)} USD`;
  document.getElementById('pp-overlay').classList.add('open');
  const container = document.getElementById('pp-btn-container');
  container.innerHTML = '<p style="text-align:center;color:var(--textdim)">Cargando PayPal…</p>';
  try {
    const paypal = await loadSdk();
    container.innerHTML = '';
    paypal.Buttons({
      style: { layout: 'vertical', color: 'gold', shape: 'rect', label: 'pay', height: 44 },
      createOrder: (data, actions) => actions.order.create({
        purchase_units: [{ description: String(product.name || 'Base VIP').slice(0, 120), amount: { currency_code: 'USD', value: price.toFixed(2) } }]
      }),
      onApprove: (data, actions) => actions.order.capture().then(() => {
        closeModal();
        const banner = document.getElementById('success-banner');
        banner.style.display = 'block';
        const param = encodeURIComponent(String(product.name || 'Base VIP').replace(/\s+/g, '_'));
        setTimeout(() => { banner.style.display = 'none'; window.location.href = `gracias.html?servicio=${param}`; }, 2800);
      }),
      onError: err => { console.error(err); toast('Hubo un problema con el pago. Intenta de nuevo.', 'err'); }
    }).render('#pp-btn-container');
  } catch (e) {
    container.innerHTML = '';
    toast(e.message, 'err');
  }
}

document.addEventListener('click', (e) => {
  if (e.target.id === 'pp-overlay' || e.target.closest('.modal-close')) closeModal();
});
