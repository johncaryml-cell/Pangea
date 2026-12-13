#!/usr/bin/env node
'use strict';
/**
 * Asigna o retira el permiso de administrador (custom claim  admin: true).
 * Se ejecuta SOLO en tu computadora, con una clave de cuenta de servicio
 * que NUNCA se sube a GitHub (está en .gitignore).
 *
 * Uso:
 *   node set-admin.js grant  tu-correo@ejemplo.com
 *   node set-admin.js revoke otro-correo@ejemplo.com
 *   node set-admin.js list
 *
 * Requisitos:
 *   - npm install  (dentro de firebase/scripts)
 *   - Variable de entorno GOOGLE_APPLICATION_CREDENTIALS apuntando al JSON de la
 *     cuenta de servicio (Consola Firebase → Configuración → Cuentas de servicio).
 */
const { initializeApp, applicationDefault } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

async function main() {
  const [action, email] = process.argv.slice(2);
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error('Falta GOOGLE_APPLICATION_CREDENTIALS (ruta al JSON de la cuenta de servicio).');
    process.exit(1);
  }
  initializeApp({ credential: applicationDefault(), projectId: 'pangea-clasharch' });
  const auth = getAuth();

  if (action === 'list') {
    let token;
    const admins = [];
    do {
      const page = await auth.listUsers(1000, token);
      page.users.forEach(u => { if (u.customClaims && u.customClaims.admin === true) admins.push(u.email || u.uid); });
      token = page.pageToken;
    } while (token);
    console.log(admins.length ? 'Administradores:\n - ' + admins.join('\n - ') : 'No hay administradores.');
    return;
  }

  if (!['grant', 'revoke'].includes(action) || !email) {
    console.error('Uso: node set-admin.js grant|revoke correo@ejemplo.com   |   node set-admin.js list');
    process.exit(1);
  }
  const user = await auth.getUserByEmail(email);
  const claims = { ...(user.customClaims || {}) };
  if (action === 'grant') claims.admin = true; else delete claims.admin;
  await auth.setCustomUserClaims(user.uid, claims);
  // Obliga a renovar la sesión: los tokens anteriores dejan de servir en las Cloud Functions.
  await auth.revokeRefreshTokens(user.uid);
  console.log(`${action === 'grant' ? '✅ Permiso de administrador concedido' : '🚫 Permiso retirado'}: ${email} (uid ${user.uid})`);
  console.log('El usuario debe cerrar sesión y volver a entrar para que el cambio se aplique.');
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
