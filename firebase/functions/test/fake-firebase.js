'use strict';
/**
 * Simulador EN MEMORIA de firebase-functions / firebase-admin para probar
 * index.js sin red ni emulador. No reemplaza a las pruebas con el emulador
 * oficial: las transacciones se serializan con un mutex (equivale al
 * aislamiento serializable de Firestore para estas pruebas).
 */
const Module = require('node:module');
const crypto = require('node:crypto');

const SECRET = 'secreto-de-prueba-con-mas-de-32-caracteres!!';

class Timestamp {
  constructor(ms) { this._ms = ms; }
  static now() { return new Timestamp(Date.now()); }
  static fromMillis(ms) { return new Timestamp(ms); }
  toMillis() { return this._ms; }
  toDate() { return new Date(this._ms); }
}
const SERVER_TS = Symbol('serverTimestamp');
const FieldValue = { serverTimestamp: () => SERVER_TS };

const state = { docs: new Map(), files: new Map(), users: new Map(), tokens: new Map(), autoId: 0,
  failStorage: { exists: new Set(), delete: new Set(), all: false } }; // para simular fallos de Storage en las pruebas
const storageFail = (op, path) => { if (state.failStorage.all || state.failStorage[op].has(path)) throw Object.assign(new Error(`storage ${op} denegado: ${path}`), { code: 403 }); };
const resolve = (data) => {
  const out = {};
  for (const [k, v] of Object.entries(data)) out[k] = v === SERVER_TS ? Timestamp.now() : v;
  return out;
};
const clone = (o) => (o ? { ...o } : o);

function snapOf(path, data) {
  const id = path.split('/').pop();
  return { id, exists: data !== undefined, ref: new DocRef(path), data: () => clone(data), get: (k) => data ? data[k] : undefined };
}

class DocRef {
  constructor(path) { this.path = path; this.id = path.split('/').pop(); }
  async get() { return snapOf(this.path, state.docs.get(this.path)); }
  async set(data, opts) { state.docs.set(this.path, opts && opts.merge ? { ...(state.docs.get(this.path) || {}), ...resolve(data) } : resolve(data)); }
  async update(data) { if (!state.docs.has(this.path)) throw new Error('NOT_FOUND ' + this.path); state.docs.set(this.path, { ...state.docs.get(this.path), ...resolve(data) }); }
  async delete() { state.docs.delete(this.path); }
}

class Query {
  constructor(coll, filters = [], lim = null) { this.coll = coll; this.filters = filters; this.lim = lim; }
  where(f, op, v) { return new Query(this.coll, [...this.filters, [f, op, v]], this.lim); }
  orderBy() { return this; }
  limit(n) { return new Query(this.coll, this.filters, n); }
  _run() {
    let rows = [...state.docs.entries()].filter(([p]) => p.startsWith(this.coll + '/') && p.split('/').length === 2);
    for (const [f, op, v] of this.filters) {
      rows = rows.filter(([, d]) => {
        const x = d[f] === undefined ? null : d[f];
        const xv = x && x.toMillis ? x.toMillis() : x;
        const vv = v && v.toMillis ? v.toMillis() : v;
        if (op === '==') return xv === vv;
        if (op === '<=') return xv !== null && xv <= vv;
        throw new Error('op no soportado ' + op);
      });
    }
    if (this.lim) rows = rows.slice(0, this.lim);
    return rows.map(([p, d]) => snapOf(p, d));
  }
  async get() { const docs = this._run(); return { empty: !docs.length, size: docs.length, docs }; }
}

class CollRef extends Query {
  constructor(name) { super(name); }
  doc(id) { return new DocRef(`${this.coll}/${id || 'auto' + (++state.autoId).toString(36) + crypto.randomBytes(4).toString('hex')}`); }
  async add(data) { const r = this.doc(); await r.set(data); return r; }
}

let lock = Promise.resolve();
const db = {
  collection: (n) => new CollRef(n),
  async runTransaction(fn) {
    const run = async () => {
      const writes = [];
      const tx = {
        get: async (refOrQuery) => refOrQuery instanceof DocRef ? refOrQuery.get() : refOrQuery.get(),
        set: (r, d, o) => writes.push(() => r.set(d, o)),
        update: (r, d) => writes.push(() => r.update(d)),
        delete: (r) => writes.push(() => r.delete()),
        create: (r, d) => writes.push(async () => { if (state.docs.has(r.path)) throw new Error('ALREADY_EXISTS'); await r.set(d); })
      };
      const result = await fn(tx);
      for (const w of writes) await w();
      return result;
    };
    const p = lock.then(run, run);
    lock = p.catch(() => {});
    return p;
  },
  batch() {
    const ops = [];
    return { set: (r, d) => ops.push(() => r.set(d)), update: (r, d) => ops.push(() => r.update(d)), commit: async () => { for (const o of ops) await o(); } };
  }
};

class HttpsError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}

function file(path) {
  return {
    name: path,
    metadata: state.files.get(path) && state.files.get(path).meta,
    async exists() { storageFail('exists', path); return [state.files.has(path)]; },
    async getMetadata() { const f = state.files.get(path); return [{ size: String(f.buf.length), contentType: f.meta.contentType }]; },
    async download() { return [state.files.get(path).buf]; },
    async save(buf, opts = {}) { state.files.set(path, { buf: Buffer.from(buf), meta: { contentType: opts.contentType, ...((opts.metadata && opts.metadata.metadata) ? { metadata: opts.metadata.metadata } : {}) } }); },
    async copy(dest) { state.files.set(dest.name, { ...state.files.get(path) }); },
    async setMetadata(m) { const f = state.files.get(path); if (f) f.meta = { ...f.meta, ...m }; },
    async delete() { storageFail('delete', path); state.files.delete(path); }
  };
}

const fakes = {
  'firebase-functions/v2/https': { onCall: (opts, h) => (typeof opts === 'function' ? opts : h), HttpsError },
  'firebase-functions/v2/scheduler': { onSchedule: (opts, h) => h },
  'firebase-functions/v2': { setGlobalOptions: () => {} },
  'firebase-functions/params': { defineSecret: () => ({ value: () => SECRET }) },
  'firebase-functions/logger': { info() {}, error() {}, warn() {} },
  'firebase-admin/app': { initializeApp: () => ({}) },
  'firebase-admin/firestore': { getFirestore: () => db, FieldValue, Timestamp },
  'firebase-admin/auth': {
    getAuth: () => ({
      async verifyIdToken(tok, checkRevoked) {
        const t = state.tokens.get(tok);
        if (!t) throw Object.assign(new Error('bad token'), { code: 'auth/argument-error' });
        const u = state.users.get(t.uid);
        if (checkRevoked && (u.disabled || (u.revokedAt && u.revokedAt > t.iat))) throw Object.assign(new Error('revoked'), { code: u.disabled ? 'auth/user-disabled' : 'auth/id-token-revoked' });
        return { ...t, ...(u.customClaims || {}) };
      },
      async getUser(uid) { const u = state.users.get(uid); if (!u) throw new Error('not found'); return { uid, email: u.email, emailVerified: true, disabled: !!u.disabled, customClaims: u.customClaims || {}, metadata: { creationTime: 'x', lastSignInTime: 'y' } }; },
      async updateUser(uid, p) { Object.assign(state.users.get(uid), p); },
      async revokeRefreshTokens(uid) { state.users.get(uid).revokedAt = Date.now() + 1; }
    })
  },
  'firebase-admin/storage': {
    getStorage: () => ({ bucket: () => ({ name: 'demo', file, async getFiles({ prefix }) { return [[...state.files.keys()].filter(k => k.startsWith(prefix)).map(file)]; } }) })
  }
};

const origLoad = Module._load;
Module._load = function (req, parent, isMain) {
  if (fakes[req]) return fakes[req];
  return origLoad.apply(this, arguments);
};

/* ── Ayudantes para las pruebas ── */
function addUser(uid, { admin = false, email } = {}) {
  state.users.set(uid, { email: email || `${uid}@test.com`, customClaims: admin ? { admin: true } : {} });
  const tok = 'tok-' + uid + '-' + crypto.randomBytes(3).toString('hex');
  state.tokens.set(tok, { uid, email: email || `${uid}@test.com`, iat: Date.now() });
  return tok;
}
function req(tok, data) {
  const t = tok ? state.tokens.get(tok) : null;
  return {
    data,
    auth: t ? { uid: t.uid, token: { ...t, ...(state.users.get(t.uid).customClaims || {}) } } : undefined,
    rawRequest: { ip: '127.0.0.1', headers: tok ? { authorization: 'Bearer ' + tok } : {} }
  };
}
/** req() con un token FORJADO en el cliente: dice admin:true pero el servidor no lo emitió. */
function forgedReq(uid, data) {
  return { data, auth: { uid, token: { uid, admin: true } }, rawRequest: { ip: '6.6.6.6', headers: { authorization: 'Bearer forjado' } } };
}
function putImage(path, kind = 'png', size = 4096) {
  const buf = Buffer.alloc(size, 7);
  if (kind === 'png') buf.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  if (kind === 'html') buf.write('<html><script>alert(1)</script>');
  state.files.set(path, { buf, meta: { contentType: kind === 'html' ? 'image/png' : 'image/png', timeCreated: new Date().toISOString() } });
}
function reset() { state.docs.clear(); state.files.clear(); state.users.clear(); state.tokens.clear(); state.failStorage = { exists: new Set(), delete: new Set(), all: false }; }

module.exports = { state, Timestamp, SECRET, addUser, req, forgedReq, putImage, reset, HttpsError };
