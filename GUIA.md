# Clash Services — Guía de instalación, despliegue y pruebas

## 1. Qué cambió y por qué

| Antes | Ahora |
|---|---|
| `index1.html` y `editor-visual2.html` eran dos copias de la página (≈2.600 líneas cada una) y ya no coincidían: el index no tenía el catálogo de Liga ni las cuentas dinámicas | **Una sola página** (`index.html`). El editor es un módulo (`js/editor.js`) que se carga encima solo para administradores |
| Todo el CSS y JS dentro del HTML | `css/app.css` (tu CSS original intacto + ampliaciones al final) y `js/*.js` por módulos |
| Cualquiera podía escribir reseñas en Firestore y aparecían al instante | Las reseñas se envían a una Cloud Function, quedan **pendientes** y solo se publican al aprobarlas |
| Sin cupones reales | Cupones del 10 %, firmados por el servidor, 30 días, uso único, con verificación y registro |

Los colores, fuentes, fondos, imágenes y la estructura visual son los mismos.

## 2. Estructura del repositorio

```
/ (raíz del repositorio = lo que publica Cloudflare Pages)
├── index.html            ← página principal (sustituye a index1.html / index.html)
├── gracias.html          ← confirmación de pago PayPal
├── editor-visual.html    ← entrada al editor (sustituye a editor-visual2.html)
├── site.json             ← TU archivo actual (no se toca)
├── img/                  ← TUS imágenes actuales (no se tocan)
├── css/
│   ├── app.css           ← estilos (originales + nuevos)
│   └── editor.css        ← estilos del editor visual
├── js/
│   ├── app.js            ← arranque, login, recuperación de contraseña, navegación
│   ├── firebase.js       ← configuración de Firebase
│   ├── ui.js             ← utilidades (toasts, diálogos, copiar, WhatsApp, animaciones)
│   ├── session.js        ← estado de la sesión
│   ├── services.js       ← los 10 servicios (textos por defecto)
│   ├── site-content.js   ← lee site.json y lo pinta (sin precios)
│   ├── reviews.js        ← reseñas públicas + formulario con prueba
│   ├── profile.js        ← perfil (ficha de jugador y taller de apariencia), «Cupones disponibles», historial
│   ├── appearance.js     ← catálogo de temas, marcos, banners y títulos del perfil
│   ├── admin.js          ← panel de administración
│   ├── editor.js         ← editor visual (GitHub + site.json)
│   └── paypal.js         ← pago PayPal opcional por Base VIP
├── _headers              ← cabeceras de seguridad para Cloudflare Pages
├── .gitignore
└── firebase/             ← backend (NO lo publica Cloudflare como funciones)
    ├── firebase.json
    ├── firestore.rules, firestore.indexes.json, storage.rules
    ├── functions/        ← Cloud Functions (index.js, package.json, src/logic.js, src/services.js)
    └── scripts/          ← set-admin.js, audit-legacy-reviews.js (se ejecutan en tu PC o en Cloud Shell)
```

> ⚠️ **No muevas `firebase/functions` a la raíz.** Cloudflare Pages trata una carpeta `functions/` en la raíz como *Pages Functions* e intentaría compilarla, y el despliegue fallaría.
>
> La carpeta `firebase/` queda accesible como archivos estáticos. No contiene secretos y la seguridad no depende de ocultarla, pero si lo prefieres puedes moverla a un repositorio aparte.

Borra del repositorio `editor-visual2.html` y `index1.html` si existen.

## 3. Requisitos previos

1. **Plan Blaze** (pago por uso) en Firebase. Lo exigen las Cloud Functions, la tarea programada y Secret Manager. Con el tráfico de una tienda pequeña el coste suele quedar dentro de la capa gratuita, pero configura una **alerta de presupuesto** en Google Cloud.
2. **Node.js 22** y **Firebase CLI**: `npm install -g firebase-tools`, y después `firebase login`.
3. **Java 11+**, solo si vas a ejecutar las pruebas de reglas con el emulador.

## 4. Configuración en la consola de Firebase (proyecto `pangea-clasharch`)

1. **Authentication → Método de acceso:** activa *Correo electrónico/contraseña*.
2. **Authentication → Configuración → Dominios autorizados:** añade tu dominio de Cloudflare (`tu-proyecto.pages.dev` y tu dominio propio, si lo tienes). Sin esto fallan el login y el enlace de recuperación de contraseña.
3. **Authentication → Plantillas → Restablecimiento de contraseña:** cambia el idioma de la plantilla a español y revisa el remitente.
4. **Authentication → Configuración → Protección contra la enumeración de correos:** déjala activada. La pantalla de recuperación ya muestra el mismo mensaje exista o no la cuenta.
5. **Recomendado:** en Google Cloud Console → APIs y servicios → Credenciales, restringe la *Browser key* de Firebase a tus dominios (referentes HTTP).

## 5. Secreto para firmar cupones (obligatorio)

Cada cupón lleva una firma HMAC hecha con un secreto que solo conoce el servidor. Así se detecta cualquier cupón inventado o modificado (descuento, caducidad o dueño).

```bash
cd firebase
openssl rand -hex 32        # genera un valor aleatorio; cópialo
firebase functions:secrets:set COUPON_HMAC_SECRET --project pangea-clasharch
# pega el valor cuando te lo pida
```

- **No lo subas a GitHub ni lo compartas.** Queda guardado en Google Secret Manager.
- **No lo cambies después de emitir cupones.** Si lo cambias, todos los cupones existentes fallarán la verificación y aparecerán como «manipulados».

## 6. Desplegar el backend (reglas, índices, Storage y Cloud Functions)

```bash
cd firebase
npm --prefix functions install
firebase deploy --only firestore:rules,firestore:indexes,storage,functions --project pangea-clasharch
```

- La primera vez la CLI puede pedirte que actives APIs (Cloud Functions, Cloud Build, Artifact Registry, Cloud Run, Cloud Scheduler, Eventarc y Secret Manager). Acepta.
- Los índices tardan unos minutos en construirse. Mientras tanto, el panel puede mostrar «The query requires an index».
- Las funciones *callable* se despliegan con invocación pública: es lo normal, porque cada función verifica el token por dentro. Si tu organización de Google Cloud bloquea `allUsers`, la llamada fallará con un error de CORS o 403.
- **Después de cada despliegue, comprueba que todas las funciones son accesibles** (no necesita credenciales ni modifica nada; solo hace llamadas sin sesión, que las funciones rechazan):
  ```bash
  node tools/check-functions.mjs
  ```
  Cada función debe aparecer como ✔. Si alguna sale como «NO ACCESIBLE (403)», a su servicio de Cloud Run le falta el permiso público de invocación. La CLI de Firebase solo lo asigna al **crear** la función y no lo repara al volver a desplegar. En la web, el panel muestra entonces «No se recibió una respuesta válida del servidor…» (antes: «No se pudo eliminar: internal») y **no se modifica nada**. Corrígelo con el comando que imprime la herramienta, por ejemplo:
  ```bash
  gcloud functions add-invoker-policy-binding deleteReview --region=us-central1 --member=allUsers --project=pangea-clasharch
  ```
  o en la consola de Google Cloud → Cloud Run → servicio `deletereview` → Seguridad → «Permitir invocaciones no autenticadas». No reduce la seguridad: la función sigue exigiendo sesión y `admin: true` por dentro, igual que las demás.

**Funciones desplegadas:** `submitReview`, `approveReview`, `rejectReview`, `deleteReview`, `verifyCoupon`, `redeemCoupon`, `invalidateCoupon`, `getUserInfo`, `setUserDisabled` y `expireCoupons`. Esta última se ejecuta cada día a las 03:10, hora de República Dominicana.

## 7. Darte permiso de administrador (de forma segura)

El permiso es un *custom claim* `admin: true`. Solo puede asignarse con el Admin SDK desde tu computadora. Ningún botón, HTML ni localStorage puede concederlo.

1. Crea tu cuenta normal en la web (correo y contraseña).
2. En Firebase → Configuración del proyecto → **Cuentas de servicio** → *Generar nueva clave privada*. Guarda el JSON **fuera del repositorio**, por ejemplo en `C:\claves\clash-admin.json` o en `~/claves/clash-admin.json`.
3. Ejecuta:
   ```bash
   cd firebase/scripts
   npm install
   # macOS / Linux
   GOOGLE_APPLICATION_CREDENTIALS=~/claves/clash-admin.json node set-admin.js grant tu-correo@ejemplo.com
   # Windows (PowerShell)
   $env:GOOGLE_APPLICATION_CREDENTIALS="C:\claves\clash-admin.json"; node set-admin.js grant tu-correo@ejemplo.com
   ```
4. **Cierra sesión y vuelve a entrar** en la web. Aparecerá el botón **🛡️ Admin**.
5. Otros comandos: `node set-admin.js list` para ver los administradores y `node set-admin.js revoke correo` para quitar el permiso, que además cierra sus sesiones.
6. Cuando termines, puedes borrar la clave en la consola. Si se filtrara, revócala de inmediato.

## 8. Reseñas del sistema anterior

Las reseñas que guardaba el `index1.html` original (campos `name`, `service`, `comment`, `imageUrl`, `ts`, sin estado) **no se migran ni se reescriben**. El panel las muestra tal cual en *Reseñas → «📦 Antiguas sin revisar»* como pendientes de verificación. Al aprobar o rechazar, solo se **añaden** los campos de moderación; los originales no se tocan. Al aprobar, se publican con su mismo identificador (sin duplicados) y su imagen original si existe. **Nunca cuentan para cupones.**

Para comprobar qué existe antes de nada (solo lectura, no modifica ningún dato):

```bash
cd firebase/scripts
npm install
GOOGLE_APPLICATION_CREDENTIALS=~/claves/clash-admin.json node audit-legacy-reviews.js
GOOGLE_APPLICATION_CREDENTIALS=~/claves/clash-admin.json node audit-legacy-reviews.js --csv > resenas-antiguas.csv   # copia en hoja de cálculo
```

## 9. Publicar en GitHub y Cloudflare Pages

**Orden recomendado:** primero el backend (punto 6) y, justo después, la web. Si las reglas nuevas están activas y la web todavía es la antigua, el formulario viejo de reseñas dejará de funcionar. Hazlo seguido.

```bash
# en tu copia local del repositorio johncaryml-cell/Pangea
# 1. copia encima los archivos entregados (index.html, gracias.html, editor-visual.html,
#    css/, js/, firebase/, _headers, .gitignore, GUIA.md)
# 2. borra los antiguos que ya no se usan
git rm --ignore-unmatch editor-visual2.html index1.html
git add .
git status          # comprueba que NO aparece ninguna clave .json ni node_modules
git commit -m "Clash Services: reseñas moderadas, cupones seguros, perfil, panel admin"
git push origin main
```

Cloudflare Pages publicará solo en 1–2 minutos. En *Settings → Builds* deja **sin comando de build** y el **directorio de salida en la raíz**, igual que ahora.

### Versión de JS y CSS (obligatorio al cambiar `js/` o `css/`)

El dominio `pangeaclasharch.site` sirve los `.js` y `.css` con **caché de navegador de 4 horas** (`Cache-Control: max-age=14400`, ajuste *Browser Cache TTL* de la zona en Cloudflare; `pages.dev` usa `max-age=0`). Si las URL no cambian, el navegador sigue ejecutando el código anterior hasta 4 horas, **incluso con Ctrl+Shift+R** en los módulos que se cargan bajo demanda (`admin.js`, `profile.js`, `editor.js`). Por eso el botón «Eliminar reseña» no aparecía tras publicar el commit `3f66574`.

Todas las referencias llevan `?v=<huella del contenido>`. Después de cambiar cualquier archivo de `js/` o `css/`, y antes del commit:

```bash
node tools/version-assets.mjs          # actualiza las versiones en index.html y en los import
```

`npm test` (en `firebase/functions`) falla si te olvidas. Para comprobar qué versión ejecuta tu navegador, mira «Versión del panel» al pie del panel de administración.

### Editor visual

- Entra en `https://tu-dominio/editor-visual.html` con tu cuenta de administrador.
- Pega un **token *fine-grained*** de GitHub (Settings → Developer settings → Fine-grained tokens): solo el repositorio `Pangea`, permiso **Contents: Read and write**, con fecha de caducidad.
- Ahora también puedes editar los **10 servicios** (títulos, textos, puntos y mensaje de WhatsApp) y activar **pago PayPal** en una Base VIP concreta. El precio solo se ve dentro de la ventana de pago.
- **Actualiza el texto de Términos desde el editor.** Si tu `site.json` trae `terminos.contenido`, sustituye a los términos por defecto y probablemente aún describe el cupón antiguo («3 compras + 3 referidos»). Debajo siempre se muestra un bloque fijo con las condiciones reales del programa de recompensas.
- Los campos `precio` de `site.json` se conservan, pero ya no se muestran en ningún sitio.

## 10. Cómo funciona la seguridad (resumen)

- **Reseñas:** el usuario sube la imagen a su carpeta privada `reviewUploads/{uid}/` y llama a `submitReview`. La función comprueba el token, los campos, que el archivo sea **realmente** una imagen (por sus bytes), su tamaño, duplicados (hash de imagen y de texto) y límites de 5 reseñas al día y 5 pendientes. Después mueve la imagen a `reviewProofs/{uid}/{reviewId}` y crea la reseña como *pendiente*. El navegador no puede escribir en `reviews`.
- **Aprobación:** `approveReview` exige `admin: true`, verificado de nuevo con `checkRevoked`. Publica una copia en `publicReviews` y, en la **misma transacción**, comprueba si el usuario tiene **3 reseñas aprobadas, válidas y sin usar en total** (pueden ser del mismo servicio o de varios). Si las tiene y no tiene ya un cupón activo, crea el cupón y marca esas 3 reseñas para que no puedan volver a usarse. Si ya tiene un cupón activo, las nuevas reseñas aprobadas se guardan y el siguiente cupón se emite automáticamente cuando el activo se usa (`redeemCoupon`) o caduca (`expireCoupons`).
- **Eliminación:** el botón «🗑️ Eliminar reseña» del panel llama a `deleteReview`, que exige `admin: true` (verificado en el servidor) y un motivo. En una transacción borra `reviews/{id}` y `publicReviews/{id}`, deja un registro mínimo en `deletedReviews/{id}` (sin texto ni imágenes; solo lo lee el admin) y anota la acción en `adminLogs`. Después borra la prueba privada, la copia pública y, en reseñas antiguas, la imagen original si ninguna otra reseña la usa. La web envía el estado que el admin estaba viendo: si la reseña cambió entretanto (p. ej. otro admin la aprobó), no se elimina. Una reseña eliminada deja de contar para recompensas, y si su imagen o su texto se vuelven a enviar, se marcan como duplicados (no cuentan para cupones).
- **Fallos durante la eliminación:** si algo falla **antes** de confirmar la transacción, no se modifica nada y el panel lo indica; el detalle técnico queda solo en los logs de Cloud Functions (`deleteReview: error inesperado`). Si la transacción ya se confirmó y falla el borrado de algún archivo de Storage, la reseña queda eliminada igualmente (nunca a medias) y el registro de `deletedReviews` lo indica con `storageCleanup: "partial"` y la lista `filesFailed`; el panel avisa de cuántos archivos no se pudieron borrar. Las imágenes que ya no existen o rutas antiguas/ajenas se ignoran sin error.
- **Eliminación y cupones:** los cupones **nunca** se borran ni se modifican. Si la reseña generó un cupón que sigue **activo**, la eliminación se rechaza: primero hay que invalidarlo. Si el cupón está invalidado, usado o caducado, se conserva tal cual como historial (sus `sourceReviewIds` apuntan al registro de `deletedReviews`) y solo se añade un evento en `couponEvents`. Eliminar nunca genera cupones.
- **Cupón:** código `CS-XXXX-XXXX-XXXX` con unos 59 bits aleatorios, guardado como id del documento (único). Lleva 10 % fijo, caducidad exacta a 30 días, firma HMAC, reseñas de origen y estado. Las reglas impiden que **cualquiera**, incluido un administrador desde el navegador, escriba en `coupons`.
- **Verificar / canjear / invalidar:** se hace en Cloud Functions con transacciones. Dos canjes simultáneos solo consumen el cupón una vez. Un cupón caducado se rechaza aunque la tarea diaria aún no lo haya marcado. Cada cambio queda en `couponEvents` y `adminLogs` con fecha, hora y administrador. Los intentos sospechosos quedan en `securityEvents`.
- **Perfil:** cada usuario solo lee y escribe su propio `users/{uid}`, y solo los campos `displayName`, `photoURL`, `bio` y `appearance`.
- **Apariencia del perfil:** en Perfil → «🎨 Personalizar perfil» cada usuario elige tema, marco de foto, banner y un título **decorativo** (no es un logro), con vista previa antes de guardar y botón para restaurar la apariencia predeterminada. Se guarda como `users/{uid}.appearance = { theme, frame, banner, title }` (cuatro textos cortos; todo el diseño es CSS, no se suben imágenes). Las reglas solo aceptan los valores del catálogo, y solo al propio usuario. Es puramente estético: las Cloud Functions no lo leen y no afecta a reseñas, cupones ni recompensas. La «Vitrina de logros» del perfil sí refleja datos reales (reseñas aprobadas y cupones).
- **Añadir opciones nuevas:** se añaden en `js/appearance.js` y en `freeCosmetics()` de `firestore.rules` (una prueba falla si no coinciden), más su estilo en `css/app.css`. Para opciones **desbloqueables** en el futuro (promociones o recompensas), se añade `unlock: { label: '…' }` a la opción en `js/appearance.js` y **no** se pone en `freeCosmetics()`; el servidor (una Cloud Function futura o el Admin SDK) añade `"<tipo>:<id>"` a `userUnlocks/{uid}.items`. Ese documento solo lo puede leer su dueño y nadie puede escribirlo desde el navegador. Hoy todas las opciones son gratuitas y no existe ningún desbloqueo.

**Límites que conviene conocer:**

- Quien tenga acceso a la **consola de Firebase** puede editar datos a mano. La firma detecta cambios de descuento, fechas o dueño, pero no un cambio de estado (por ejemplo, de *usado* a *disponible*). Esos cambios no dejan registro en `couponEvents`, así que el historial delataría la incoherencia. Protege la cuenta de Google con verificación en dos pasos.
- **Recomendado:** activar **Firebase App Check** (reCAPTCHA Enterprise) para frenar scripts automatizados. No viene activado porque necesita registrar tu dominio en reCAPTCHA.
- Al aprobar una reseña con «Publicar la imagen de prueba», la imagen pasa a ser pública. Revisa que no muestre correos, números de teléfono ni otros datos privados, o desmarca la casilla.

## 11. Pruebas

### 11.1 Automáticas

Las pruebas están en el repositorio, pero **no se despliegan**: `firebase.json` excluye la carpeta `test/` de las Cloud Functions, y `firebase/tests/` no forma parte de ningún despliegue.

```bash
# Backend (lógica, flujos de las funciones con un simulador en memoria y compatibilidad web ↔ backend)
cd firebase/functions && npm install && npm test

# Reglas de Firestore y Storage con el emulador oficial (necesita Java 11+)
cd firebase/tests && npm install && npm install --no-save firebase-tools && npx firebase emulators:exec --only firestore,storage --project demo-clash "node --test rules.test.mjs"

# Panel de administración en un navegador real (Chromium) con todos los emuladores (necesita Java 11+ y Playwright)
cd firebase/functions && npm install && cd ../tests && npm install && npm install --no-save firebase-tools playwright && npx playwright install chromium
cd .. && npx --prefix tests firebase emulators:exec --only auth,firestore,functions,storage --project demo-clash "node --test tests/panel.e2e.mjs"
```

- `firebase/functions/test/*.test.js`: 106 pruebas. Las de flujo usan un **simulador** de Firestore/Storage/Auth (`fake-firebase.js`), no Firebase real.
- `firebase/tests/rules.test.mjs`: 33 pruebas contra el **emulador oficial** de Firebase (proyecto de prueba `demo-clash`, sin conexión a producción).
- `firebase/tests/panel.e2e.mjs`: 12 pruebas que abren la web real en Chromium contra los emuladores (Auth, Firestore, Functions y Storage, proyecto `demo-clash`), con la caché del navegador activa y las mismas cabeceras que producción: botón «Eliminar reseña» en cada estado, confirmación y motivo obligatorio, usuario normal sin permiso, eliminación con cupón invalidado, versión nueva tras publicar, mensaje claro (sin cambios en los datos) cuando la función no responde, contactos oficiales del pie (computadora y móvil) y personalización del perfil (vista previa, guardado tras cerrar sesión, restaurar, móvil y que nadie pueda cambiar la de otro). Con `SHOTS=<carpeta>` guarda además capturas de cada tema. La sección `emulators` de `firebase/firebase.json` solo sirve para estas pruebas; `firebase deploy` la ignora.
- `firebase/.firebaserc` fija el proyecto por defecto (`pangea-clasharch`). Aun así, indica siempre `--project pangea-clasharch` al desplegar.

### 11.2 Lista de comprobación manual tras desplegar

| # | Prueba | Resultado esperado |
|---|---|---|
| 1 | Login con contraseña errónea | «Correo o contraseña incorrectos» |
| 2 | «¿Olvidaste tu contraseña?» con tu correo | Llega el correo; el enlace permite cambiar la contraseña |
| 3 | Recorrer todas las secciones | Ningún precio visible; botones de WhatsApp al +1 829-539-5068 |
| 4 | Enviar una reseña sin imagen o con campos vacíos | Se bloquea con un mensaje |
| 5 | Enviar una reseña completa | «Pendiente de revisión»; aparece en tu perfil como ⏳ y no en la web pública |
| 6 | Admin → Reseñas → Rechazar con motivo | El cliente ve el motivo en su perfil |
| 7 | Aprobar 2 reseñas (pueden ser del mismo servicio) | Se publican; no hay cupón; el perfil marca 2 de 3 |
| 8 | Aprobar la 3.ª (aunque sea del mismo servicio) | Aviso «cupón generado»; el cliente lo ve en «Cupones disponibles» |
| 8b | Aprobar una 4.ª reseña con el cupón aún sin usar | No se genera otro cupón; el panel indica que queda guardada para la siguiente recompensa |
| 9 | Perfil → Copiar código / Reclamar por WhatsApp | Se copia; WhatsApp se abre con código, nombre y 10 %; el cupón sigue *disponible* |
| 10 | Admin → Verificar cupón (código real) | «Válido y disponible» con todas las casillas ✅ |
| 11 | Verificar un código inventado | «Código inexistente o falso» |
| 12 | Marcar como utilizado y volver a verificar | «Ya utilizado»; no se puede volver a canjear |
| 13 | Invalidar otro cupón | «Invalidado»; no se puede canjear |
| 14 | Con un usuario normal, abrir `#admin` o `editor-visual.html` | No entra; el editor muestra «reservado a administradores» |
| 15 | Admin → Registros | Aparecen tus acciones y los intentos bloqueados |
| 16 | Editor visual: cambiar el texto de un servicio y guardar | Commit en GitHub; la web se actualiza en 1–2 minutos |
| 17 | Pago PayPal (si lo activas en una base) | Redirige a `gracias.html` con el nombre del servicio |
| 18 | Admin → Reseñas → 🗑️ Eliminar reseña → Cancelar | No se elimina nada |
| 19 | Eliminar una reseña publicada (con motivo) | Desaparece del panel, de la web pública y del perfil del cliente; aviso «Reseña eliminada» |
| 20 | Eliminar una reseña de un cupón **activo** | Se rechaza: «Invalídalo primero»; nada cambia |
| 21 | Eliminar las reseñas de un cupón **invalidado** | Se eliminan; el cupón sigue «Invalidado» y en su detalle las reseñas aparecen como 🗑️ eliminadas; no se genera otro cupón |
| 22 | Admin → Registros | Aparece «🗑️ Reseña eliminada» con administrador, fecha y motivo |
| 23 | Pie de página → cada contacto de «CONTACTOS OFICIALES» | Abre WhatsApp con +1 829-539-5068 y con +1 809-967-1463 |
| 24 | Perfil → 🎨 Personalizar perfil → elegir tema, marco, banner y título | La ficha cambia al momento y aparece «Vista previa sin guardar» |
| 25 | Guardar apariencia, cerrar sesión y volver a entrar | Se mantiene la apariencia guardada |
| 26 | Restaurar predeterminada → Guardar | Vuelve al estilo original |
