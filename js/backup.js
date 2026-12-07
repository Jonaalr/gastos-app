/**
 * backup.js — Restauración segura de respaldos
 * --------------------------------------------
 * GARANTÍAS REALES (qué es atómico y qué no):
 *   - Los datos ESTRUCTURADOS (los 7 almacenes, campo por campo) se reemplazan en UNA transacción de IndexedDB que antes de
 *     confirmar relee y compara todo el contenido: si algo no coincide se ABORTA y los datos anteriores quedan intactos.
 *   - Los BYTES de las fotos NO se pueden comprobar dentro de esa transacción (leer un Blob es asíncrono): dentro solo se
 *     comparan tipo y tamaño. Sus bytes (SHA-256) se comprueban DESPUÉS del commit. Por eso la operación COMPLETA no es atómica:
 *     entre el commit y esa comprobación los datos ya están reemplazados. Para que eso nunca deje la app en un estado dudoso
 *     existe el DIARIO (abajo): si la comprobación falla, la app vuelve sola a la copia anterior, y si se interrumpe, al volver
 *     a abrir detecta la operación pendiente y ofrece resolverla.
 *   - Una restauración solo está "completada y verificada" cuando datos Y fotos se comprobaron. Si no: "revertida" (se volvió al
 *     estado anterior y se comprobó) o "pendiente de recuperación" (no se pudo ni verificar ni volver; todo queda guardado para reintentar).
 *
 * Orden de una restauración (Backup.restore), siempre con un candado exclusivo:
 *   1. Validar TODO el respaldo en memoria y calcular la huella (SHA-256) de cada foto. No toca la base de datos.
 *   2. Leer los datos actuales (y su generación) de forma coherente y guardar una copia de seguridad en una base APARTE
 *      ("gastos_app_safety_db"). La copia se relee y se compara ANTES de confirmarla; solo aparece en la lista cuando está
 *      completa y verificada ("ready" = su ficha sigue siendo de esta operación Y su contenido existe, en la misma transacción).
 *   3. Anotar en el DIARIO (durable, una fila por operación): tipo, copia anterior, generaciones y huellas de las fotos.
 *   4. Escribir en UNA transacción (DB.writeStoresAtomic) que, antes de confirmar: a) comprueba que la generación y el contenido
 *      siguen siendo los respaldados (compare-and-swap), b) escribe y sube la generación, c) relee y compara el contenido.
 *   5. Comprobar los bytes de las fotos contra las huellas. Si hay diferencias, una foto ausente o un error de lectura: volver
 *      automáticamente a la copia anterior (misma escritura atómica, protegida por la generación) y comprobar.
 *   6. Solo entonces se retira el diario. La copia anterior no se poda mientras exista un diario que la necesite.
 *
 * Coordinación: una sola operación a la vez en la pestaña + un candado con caducidad guardado en IndexedDB (funciona igual en
 * cualquier navegador, incluido Safari de iPhone). La GENERACIÓN (DB.readGen, fencing token) protege la integridad aunque el
 * candado caduque o falle: una operación antigua que despierta tarde no puede confirmar si otra cambió la generación, ni
 * siquiera con contenido idéntico (caso ABA). Las tareas automáticas de la app usan DB.guarded con la misma generación.
 *
 * Los registros se validan contra el esquema real de js/db.js (los 7 almacenes). Los campos que la app
 * agrega con el tiempo (importKey, cycleId, shareIds…) no se validan: se conservan tal cual.
 */

const BACKUP_API = 3; // debe coincidir con DB.apiVersion (db.js)
const SAFETY_DB_NAME = "gastos_app_safety_db";
const SAFETY_DB_VERSION = 3;
/**
 * Política de conservación de copias:
 *  - Se conservan las `keep` más recientes (por id, nunca por fecha: el reloj del teléfono puede estar mal).
 *  - Las demás solo se borran si tienen más de `minAgeDays` días, para que unas cuantas importaciones seguidas
 *    no empujen fuera la copia con tus datos originales. Con más de `hardCap` copias se borran las más viejas igual.
 *  - Nunca se borra la copia recién creada ni la que se está recuperando.
 */
const SAFETY_POLICY = { keep: 5, hardCap: 12, minAgeDays: 14 };
const LEASE_KEY = "backup";
const LEASE_TTL_MS = 30000;   // el candado caduca solo si la pestaña muere
const LEASE_BEAT_MS = 10000;  // mientras se trabaja, se renueva cada tanto

const BACKUP_LABEL = {
  accounts: "Cuentas", categories: "Categorías", transactions: "Movimientos", budgets: "Presupuestos",
  meta: "Ajustes", people: "Personas", collections: "Cobros",
};
const BACKUP_ACCOUNT_TYPES = ["cash", "debit", "credit", "savings"];
const BACKUP_TX_TYPES = ["expense", "income", "transfer"];
const BACKUP_CATEGORY_KINDS = ["expense", "income"];
const BACKUP_MAX_ERRORS = 200;

class BackupError extends Error {
  /**
   * code: "parse" | "invalid" | "safety" | "write" | "verify" | "changed" | "busy" | "incompatible" | "missing" | "reverted" | "pending" | "unresolved".
   * dataState (cuando importa): "unchanged" (dataIntact) · "reverted" (se reemplazó y se volvió al estado anterior, verificado) ·
   * "replaced" (code "pending": se reemplazó y NO se pudo ni verificar ni volver).
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "BackupError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => Number.isSafeInteger(v);
const isNonEmptyStr = (v) => typeof v === "string" && v.trim() !== "";
const isBase64 = (s) => typeof s === "string" && s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);
const isBlob = (v) => { const t = Object.prototype.toString.call(v); return t === "[object Blob]" || t === "[object File]"; };
const isQuotaError = (e) => !!e && (e.name === "QuotaExceededError" || e.code === 22);

function isValidISODate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(s)) return false;
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** ¿El candado guardado sigue vigente? (si vence "demasiado lejos", el reloj cambió: se ignora) */
function leaseLive(lock, now) {
  return !!lock && lock.expiresAt > now && lock.expiresAt - now <= LEASE_TTL_MS * 2;
}

const hexOf = (u8) => { let o = ""; for (let i = 0; i < u8.length; i++) o += (u8[i] < 16 ? "0" : "") + u8[i].toString(16); return o; };
const SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
/** SHA-256 en JavaScript puro (respaldo para cuando crypto.subtle no existe, p. ej. en una página no segura) */
function sha256Hex(bytes) {
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const len = bytes.length, total = ((len + 9 + 63) >> 6) << 6;
  const msg = new Uint8Array(total);
  msg.set(bytes);
  msg[len] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(total - 8, Math.floor((len * 8) / 4294967296));
  dv.setUint32(total - 4, (len * 8) >>> 0);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32), odv = new DataView(out.buffer);
  H.forEach((x, i) => odv.setUint32(i * 4, x));
  return hexOf(out);
}
/** Huella SHA-256 (hex) de unos bytes: con Web Crypto si existe y, si no, en JavaScript */
async function digestBytes(buf) {
  const subtle = typeof crypto !== "undefined" && crypto && crypto.subtle ? crypto.subtle : null;
  if (subtle) { try { return hexOf(new Uint8Array(await subtle.digest("SHA-256", buf))); } catch (_) { /* cae al respaldo */ } }
  return sha256Hex(new Uint8Array(buf));
}

function backupCounts(stores) {
  const out = {};
  for (const name of DB_STORES) out[name] = Array.isArray(stores[name]) ? stores[name].length : 0;
  return out;
}
const backupTotal = (counts) => DB_STORES.reduce((n, k) => n + (counts[k] || 0), 0);

/** Compara los bytes de dos Blob (fuera de cualquier transacción) */
async function sameBlobBytes(a, b) {
  if (a.size !== b.size || a.type !== b.type) return false;
  const [x, y] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  for (let i = 0; i < u.length; i++) if (u[i] !== v[i]) return false;
  return true;
}

/** Ejecuta una transacción de la base de copias; `body(t, setResult, fail)` solo emite solicitudes (síncrono). */
function safetyTx(sdb, names, mode, body) {
  return new Promise((resolve, reject) => {
    let t, result, failure = null;
    try { t = sdb.transaction(names, mode); } catch (e) { reject(e); return; }
    const fail = (e) => { if (!failure) { failure = e; try { t.abort(); } catch (_) { /* ya abortada */ } } };
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(failure || t.error || new Error("No se pudo completar la operación en la base de copias"));
    t.onerror = (ev) => fail((ev && ev.target && ev.target.error) || t.error);
    try { body(t, (v) => { result = v; }, fail); } catch (e) { fail(e); }
  });
}

const Backup = {
  apiVersion: BACKUP_API,
  policy: SAFETY_POLICY,
  leaseTtlMs: LEASE_TTL_MS,
  _active: null,
  _leaseLost: false,
  _pendingFlag: false,
  _listeners: [],

  // ---------- Compatibilidad entre archivos (el service worker puede entregar versiones mezcladas) ----------
  compat() {
    const ok = typeof DB !== "undefined" && DB && DB.apiVersion === BACKUP_API && typeof DB_STORES !== "undefined"
      && typeof DB.writeStoresAtomic === "function" && typeof DB.readAllStores === "function" && typeof DB.canonicalStores === "function"
      && typeof DB.readSnapshot === "function" && typeof DB.readGen === "function" && typeof DB.guarded === "function" && typeof DB.genSame === "function";
    return ok ? { ok: true } : {
      ok: false,
      message: "Los archivos de la app son de versiones distintas (la actualización se descargó a medias). Cierra la app por completo y vuelve a abrirla para terminar de actualizar. No se cambió ningún dato.",
    };
  },

  // ---------- 0. Leer el archivo ----------
  parseFile(text) {
    if (typeof text !== "string" || text.trim() === "") {
      throw new BackupError("parse", "El archivo está vacío.");
    }
    try {
      return JSON.parse(text.replace(/^﻿/, ""));
    } catch (e) {
      throw new BackupError("parse", "El archivo no es un respaldo válido: no se pudo leer como JSON (puede estar incompleto o dañado).");
    }
  },

  // ---------- 1. Validación completa (solo lectura, no toca la base) ----------
  validate(data) {
    const errors = [];
    const warnings = [];
    const err = (m) => { if (errors.length < BACKUP_MAX_ERRORS) errors.push(m); };
    const result = (extra = {}) => ({ ok: errors.length === 0, errors, warnings, version: null, exportedAt: null, counts: {}, ...extra });

    if (!isPlainObject(data)) {
      err("El archivo no tiene el formato de un respaldo de Mis Gastos.");
      return result();
    }

    let version = null;
    if (data.version === undefined) {
      warnings.push("El respaldo no indica su versión; se revisará con el formato más antiguo.");
      version = 1;
    } else if (!isInt(data.version) || data.version < 1) {
      err("La versión del respaldo no es válida.");
    } else if (data.version > DB_VERSION) {
      err(`Este respaldo es de una versión más nueva de la app (${data.version}) que la instalada (${DB_VERSION}). Actualiza la app antes de importarlo.`);
    } else {
      version = data.version;
    }

    // Listas: las 5 originales son obligatorias; personas y cobros existen desde la v2
    const lists = {};
    for (const name of DB_STORES) {
      const optional = (name === "people" || name === "collections") && (version === null || version < 2);
      const v = data[name];
      if (v === undefined || v === null) {
        if (!optional) err(`Falta la lista de ${BACKUP_LABEL[name].toLowerCase()} en el respaldo.`);
        lists[name] = [];
      } else if (!Array.isArray(v)) {
        err(`La lista de ${BACKUP_LABEL[name].toLowerCase()} no tiene el formato correcto.`);
        lists[name] = [];
      } else {
        lists[name] = v;
      }
    }

    const ids = {};
    const checkRecord = (name, i, r, fn) => {
      const where = `${BACKUP_LABEL[name]}, registro ${i + 1}`;
      if (!isPlainObject(r)) { err(`${where}: no es un registro válido.`); return; }
      const bad = (m) => err(`${where}: ${m}`);
      // llave primaria
      if (name === "meta") {
        if (!isNonEmptyStr(r.key)) bad("falta el nombre del ajuste (key).");
        else { (ids.meta ||= new Set()); if (ids.meta.has(r.key)) bad(`el ajuste "${r.key}" está repetido.`); ids.meta.add(r.key); }
      } else {
        if (!isInt(r.id) || r.id < 1) bad("el identificador (id) no es un número entero positivo.");
        else { (ids[name] ||= new Set()); if (ids[name].has(r.id)) bad(`el identificador ${r.id} está repetido.`); ids[name].add(r.id); }
      }
      fn(r, bad);
    };
    const needInt = (r, f, bad, label) => { if (!isInt(r[f])) bad(`${label || f} no es un número entero.`); };
    const optInt = (r, f, bad, label) => { if (r[f] !== undefined && r[f] !== null && !isInt(r[f])) bad(`${label || f} no es un número entero.`); };

    lists.accounts.forEach((r, i) => checkRecord("accounts", i, r, (a, bad) => {
      if (!isNonEmptyStr(a.name)) bad("falta el nombre de la cuenta.");
      if (!BACKUP_ACCOUNT_TYPES.includes(a.type)) bad("el tipo de cuenta no es válido.");
      needInt(a, "balanceCents", bad, "el saldo");
      optInt(a, "creditLimitCents", bad, "el límite de crédito");
      for (const f of ["cutDay", "dueDay"]) {
        if (a[f] !== undefined && a[f] !== null && !(isInt(a[f]) && a[f] >= 1 && a[f] <= 31)) bad(`${f} debe ser un día entre 1 y 31.`);
      }
    }));

    lists.categories.forEach((r, i) => checkRecord("categories", i, r, (c, bad) => {
      if (!isNonEmptyStr(c.name)) bad("falta el nombre de la categoría.");
      if (!BACKUP_CATEGORY_KINDS.includes(c.kind)) bad("el tipo de categoría no es válido.");
      optInt(c, "parentId", bad, "la categoría padre");
    }));

    let negatives = 0;
    lists.transactions.forEach((r, i) => checkRecord("transactions", i, r, (t, bad) => {
      if (!BACKUP_TX_TYPES.includes(t.type)) bad("el tipo de movimiento no es válido.");
      needInt(t, "amountCents", bad, "el monto");
      if (isInt(t.amountCents) && t.amountCents < 0) negatives++;
      needInt(t, "accountId", bad, "la cuenta");
      if (t.type === "transfer") needInt(t, "toAccountId", bad, "la cuenta destino");
      else optInt(t, "toAccountId", bad, "la cuenta destino");
      optInt(t, "categoryId", bad, "la categoría");
      if (!isValidISODate(t.date)) bad("la fecha no es válida (se esperaba AAAA-MM-DD).");
      for (const f of ["merchant", "note"]) {
        if (t[f] !== undefined && t[f] !== null && typeof t[f] !== "string") bad(`${f} debe ser texto.`);
      }
      const att = t.attachment;
      if (att !== undefined && att !== null) {
        if (!isPlainObject(att) || att.__blob !== true) bad("la foto adjunta no tiene el formato correcto.");
        else if (typeof att.mime !== "string") bad("la foto adjunta no indica su tipo de archivo.");
        else if (!isBase64(att.base64)) bad("la foto adjunta está dañada.");
      }
    }));

    lists.budgets.forEach((r, i) => checkRecord("budgets", i, r, (b, bad) => {
      needInt(b, "categoryId", bad, "la categoría");
      if (typeof b.monthKey !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(b.monthKey)) bad("el mes no es válido (se esperaba AAAA-MM).");
      needInt(b, "limitCents", bad, "el límite");
    }));

    lists.meta.forEach((r, i) => checkRecord("meta", i, r, () => {}));

    lists.people.forEach((r, i) => checkRecord("people", i, r, (p, bad) => {
      if (!isNonEmptyStr(p.name)) bad("falta el nombre de la persona.");
    }));

    lists.collections.forEach((r, i) => checkRecord("collections", i, r, (c, bad) => {
      needInt(c, "personId", bad, "la persona");
      needInt(c, "amountCents", bad, "el monto");
      if (isInt(c.amountCents) && c.amountCents < 0) negatives++;
    }));

    // Referencias. Reglas según lo que la app realmente permite:
    //  - Una cuenta con movimientos no se puede eliminar (accounts.js) → un movimiento sin su cuenta no existe en una app sana.
    //  - Las personas no se pueden eliminar → un cobro sin su persona tampoco.
    //  - Las categorías SÍ se pueden eliminar y los movimientos conservan su categoryId (categories.js): es normal, no se avisa.
    const has = (name, id) => !!(ids[name] && ids[name].has(id));
    const orphanAcc = lists.transactions.filter((t) => isPlainObject(t) &&
      ((isInt(t.accountId) && !has("accounts", t.accountId)) || (isInt(t.toAccountId) && !has("accounts", t.toAccountId))));
    if (orphanAcc.length) {
      err(`${orphanAcc.length} movimiento(s) apuntan a una cuenta que no está en el respaldo (por ejemplo, el movimiento ${orphanAcc[0].id}). El respaldo parece incompleto o dañado.`);
    }
    const orphanPerson = lists.collections.filter((c) => isPlainObject(c) && isInt(c.personId) && !has("people", c.personId));
    if (orphanPerson.length) {
      err(`${orphanPerson.length} cobro(s) apuntan a una persona que no está en el respaldo (por ejemplo, el cobro ${orphanPerson[0].id}). El respaldo parece incompleto o dañado.`);
    }
    if (negatives) warnings.push(`${negatives} monto(s) vienen en negativo.`);
    if (lists.accounts.length === 0 && lists.transactions.length === 0) {
      warnings.push("El respaldo no tiene cuentas ni movimientos: al restaurarlo tu app quedaría vacía.");
    }

    return result({
      version,
      exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : null,
      counts: backupCounts(lists),
    });
  },

  // ---------- 2. Preparar los registros (adjuntos base64 → Blob), todavía sin tocar la base ----------
  prepare(data) {
    const stores = {};
    for (const name of DB_STORES) stores[name] = Array.isArray(data[name]) ? data[name] : [];
    // La generación (llaves reservadas "__…") es de esta base: un respaldo, por antiguo o nuevo que sea, nunca la toca
    stores.meta = stores.meta.filter((r) => !(r && isPlainObject(r) && typeof r.key === "string" && r.key.startsWith("__")));
    try {
      stores.transactions = stores.transactions.map((t) => {
        if (t && t.attachment && t.attachment.__blob) {
          return { ...t, attachment: base64ToBlob(t.attachment.base64, t.attachment.mime) };
        }
        return t;
      });
    } catch (e) {
      throw new BackupError("invalid", "No se pudo leer una foto adjunta del respaldo (está dañada).");
    }
    return stores;
  },

  // ---------- Coordinación: una operación a la vez (pestaña) + candado con caducidad (entre pestañas) ----------
  isBusy() { return !!Backup._active; },
  onBusyChange(fn) { Backup._listeners.push(fn); },
  /** Espera a que termine la operación de respaldo de ESTA pestaña. Resuelve true al quedar libre, false si pasó `ms` sin liberarse. */
  whenIdle(ms = 25000) {
    if (!Backup._active) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false, timer = null;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        Backup._listeners = Backup._listeners.filter((f) => f !== cb);
        resolve(v);
      };
      const cb = (busy) => { if (!busy) finish(true); };
      timer = setTimeout(() => finish(false), ms);
      Backup._listeners.push(cb);
    });
  },
  _notify() { for (const fn of Backup._listeners) { try { fn(Backup.isBusy()); } catch (_) { /* la interfaz no debe romper la operación */ } } },

  /** Ejecuta `fn` con el candado exclusivo. Úsalo para cualquier operación que reemplace o borre datos. */
  async runExclusive(label, fn) {
    const compat = Backup.compat();
    if (!compat.ok) throw new BackupError("incompatible", compat.message, { dataIntact: true });
    if (Backup._active) {
      throw new BackupError("busy", "Ya hay una operación de respaldo en curso. Espera a que termine; no se cambió ningún dato.", { dataIntact: true });
    }
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    Backup._active = { label, token };
    Backup._leaseLost = false;
    Backup._notify();
    let beat = null;
    try {
      try {
        await Backup._lease("acquire", token, label);
      } catch (e) {
        if (e instanceof BackupError) throw e;
        throw new BackupError("safety", "No se pudo preparar la protección de tus datos (la base de copias no responde). Por seguridad no se cambió nada y tus datos siguen intactos.", { cause: e, dataIntact: true });
      }
      beat = setInterval(() => {
        Backup._lease("renew", token).then((ok) => { if (!ok) Backup._leaseLost = true; }, () => {});
      }, LEASE_BEAT_MS);
      return await fn(token);
    } finally {
      if (beat) clearInterval(beat);
      try { await Backup._lease("release", token); } catch (_) { /* si no se pudo soltar, caduca sola */ }
      Backup._active = null;
      Backup._notify();
    }
  },

  /** Operaciones sobre el candado guardado en IndexedDB (cada una es una transacción: atómica entre pestañas) */
  _lease(op, token, label) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["locks"], "readwrite", (t, setResult, fail) => {
      const store = t.objectStore("locks");
      const g = store.get(LEASE_KEY);
      g.onsuccess = () => {
        const cur = g.result, now = Date.now();
        // Si el candado vence "demasiado lejos", el reloj cambió: se ignora para no quedar bloqueado por horas
        const held = !!cur && cur.owner !== token && cur.expiresAt > now && cur.expiresAt - now <= LEASE_TTL_MS * 2;
        if (op === "acquire") {
          if (held) { fail(new BackupError("busy", "Otra pestaña o ventana de la app está restaurando o recuperando datos. Espera a que termine e inténtalo de nuevo; no se cambió ningún dato.", { dataIntact: true })); return; }
          store.put({ key: LEASE_KEY, owner: token, label, expiresAt: now + LEASE_TTL_MS });
          setResult(true);
        } else if (op === "renew") {
          if (cur && cur.owner === token) { store.put({ ...cur, expiresAt: now + LEASE_TTL_MS }); setResult(true); } else setResult(false);
        } else if (op === "check") {
          setResult(!!(cur && cur.owner === token));
        } else if (op === "release") {
          if (cur && cur.owner === token) store.delete(LEASE_KEY);
          setResult(true);
        }
      };
    }));
  },

  /** Justo antes de escribir: confirma que seguimos siendo dueños del candado */
  async _ensureLease(token) {
    const ok = !Backup._leaseLost && (await Backup._lease("check", token));
    if (!ok) throw new BackupError("busy", "Se perdió la coordinación con otra pestaña. No se cambió ningún dato; inténtalo de nuevo.", { dataIntact: true });
  },

  // ---------- Base de copias de seguridad (aparte de la base principal) ----------
  _openSafety() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(SAFETY_DB_NAME, SAFETY_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("snapshots")) db.createObjectStore("snapshots", { keyPath: "id", autoIncrement: true }); // contenido
        if (!db.objectStoreNames.contains("copies")) db.createObjectStore("copies", { keyPath: "id" });                        // ficha (resumen y estado)
        if (!db.objectStoreNames.contains("locks")) db.createObjectStore("locks", { keyPath: "key" });                          // candado entre pestañas
        if (!db.objectStoreNames.contains("journal")) db.createObjectStore("journal", { keyPath: "opId" });                      // diario de cada operación (una fila por operación)
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("La base de copias está bloqueada por otra pestaña."));
    });
  },
  async _withSafety(fn) {
    const sdb = await Backup._openSafety();
    try { return await fn(sdb); } finally { sdb.close(); }
  },

  /** Lectura coherente de los 7 almacenes + su huella de contenido + la generación (para copia, compare-and-swap y fencing) */
  async _captureState() {
    const { stores, gen } = await DB.readSnapshot();
    return { data: stores, canon: DB.canonicalStores(stores), gen };
  },

  // ---------- Diario de restauración (base de copias, almacén "journal": UNA fila por operación) ----------
  // Cada operación solo toca SU fila: una operación antigua que despierta tarde nunca puede pisar el diario de otra.
  _journalList() {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["journal"], "readonly", (t, setResult) => {
      const g = t.objectStore("journal").getAll();
      g.onsuccess = () => setResult((g.result || []).sort((x, y) => String(x.startedAt).localeCompare(String(y.startedAt))));
    }));
  },
  _journalPut(rec) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["journal"], "readwrite", (t) => {
      t.objectStore("journal").put({ ...rec, updatedAt: new Date().toISOString() });
    }));
  },
  _journalDelete(opId) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["journal"], "readwrite", (t) => { t.objectStore("journal").delete(opId); }));
  },

  /**
   * Guarda una copia completa de los datos actuales. Devuelve null SOLO si no había nada que proteger.
   * Solo devuelve una copia si quedó verificada y visible (estado "ready"); si no, lanza error y no deja rastro.
   * La ficha nace "pending" con su dueño (`token`) y solo pasa a "ready" si, en la MISMA transacción, la ficha sigue
   * siendo suya y su contenido sigue existiendo: así una copia que otra pestaña limpió jamás aparece como lista.
   */
  async createSafetyCopy(reason, state, { protect = [], token = null } = {}) {
    state = state || (await Backup._captureState());
    const { data, canon } = state;
    const counts = backupCounts(data);
    if (backupTotal(counts) === 0) return null;
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (_) { /* mejor esfuerzo */ }
    const owner = token || "suelta-" + Math.random().toString(36).slice(2);
    await Backup._cleanPending(owner); // restos de copias interrumpidas de dueños que ya no tienen el candado

    const createdAt = new Date().toISOString();
    let id = null;
    try {
      id = await Backup._withSafety((sdb) => safetyTx(sdb, ["snapshots", "copies"], "readwrite", (t, setResult, fail) => {
        // Contenido + ficha "pending", y se relee y compara DENTRO de la misma transacción: si no coincide, no se confirma nada
        const add = t.objectStore("snapshots").add({ createdAt, reason, data, owner });
        add.onsuccess = () => {
          const newId = add.result;
          setResult(newId);
          t.objectStore("copies").put({ id: newId, createdAt, reason, counts, status: "pending", owner });
          const back = t.objectStore("snapshots").get(newId);
          back.onsuccess = () => {
            try {
              const diff = DB.diffCanonical(canon, DB.canonicalStores(back.result.data));
              if (diff) fail(Object.assign(new Error("La copia no coincide con los datos"), { code: "verify", detail: diff }));
            } catch (e) { fail(e); }
          };
        };
      }));
      // Las fotos se comparan byte a byte fuera de la transacción (antes de dar la copia por buena)
      const raw = await Backup._withSafety((sdb) => safetyTx(sdb, ["snapshots"], "readonly", (t, setResult) => {
        const g = t.objectStore("snapshots").get(id);
        g.onsuccess = () => setResult(g.result);
      }));
      if (!raw) throw Object.assign(new Error("La copia no quedó guardada"), { code: "lost" });
      const photos = await Backup._verifyPhotos(data.transactions, async (txRec) => raw.data.transactions.find((x) => x.id === txRec.id) || null);
      if (photos.mismatched.length || photos.unchecked) {
        throw Object.assign(new Error("Una foto de la copia no coincide"), { code: "verify", detail: { store: "transactions", kind: "different", key: (photos.mismatched[0] !== undefined ? photos.mismatched[0] : "?") } });
      }
      // "ready" solo si la ficha sigue siendo MÍA (pending + mi dueño) y el contenido sigue existiendo, todo en una transacción
      await Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readwrite", (t, setResult, fail) => {
        const f = t.objectStore("copies").get(id);
        f.onsuccess = () => {
          const k = t.objectStore("snapshots").getKey(id);
          k.onsuccess = () => {
            const ficha = f.result;
            if (!ficha || ficha.status !== "pending" || ficha.owner !== owner || k.result === undefined) {
              fail(Object.assign(new Error("La copia dejó de ser de esta operación"), { code: "lost" }));
              return;
            }
            t.objectStore("copies").put({ ...ficha, status: "ready", verifiedAt: new Date().toISOString() });
          };
        };
      }));
      // Que de verdad exista y esté lista antes de entregarla
      const listed = (await Backup.listSafetyCopies()).find((c) => c.id === id);
      if (!listed) throw Object.assign(new Error("La copia no quedó disponible"), { code: "lost" });
    } catch (e) {
      if (id !== null) await Backup._deleteCopyIfMine(id, owner).catch(() => {}); // sin rastro de una copia a medias
      throw e;
    }
    await Backup._prune(id, protect);
    return { id, createdAt, reason, counts };
  },

  /** Compara las fotos de una copia con las guardadas (bytes completos). `getStored(txRec)` devuelve el registro guardado. */
  async _verifyPhotos(expectedTxs, getStored) {
    const out = { checked: 0, unchecked: 0, mismatched: [] };
    for (const t of expectedTxs) {
      if (!t || !isBlob(t.attachment)) continue;
      const row = await getStored(t);
      if (!row || !isBlob(row.attachment)) { out.unchecked++; continue; }
      out.checked++;
      if (!(await sameBlobBytes(t.attachment, row.attachment))) out.mismatched.push(t.id);
    }
    return out;
  },

  /**
   * Plan de fotos de un conjunto de movimientos: tipo, tamaño y SHA-256 de los bytes de cada foto, calculado ANTES de escribir.
   * Es lo que, después del commit, permite comprobar los bytes (incluso si la app se cerró y se vuelve a abrir).
   */
  async _photoPlan(txs) {
    const plan = [];
    for (const t of txs) {
      if (!t || !isBlob(t.attachment)) continue;
      plan.push({ id: t.id, size: t.attachment.size, type: t.attachment.type, sha256: await digestBytes(await t.attachment.arrayBuffer()) });
    }
    return plan;
  },

  /** Comprueba en la base principal que cada foto del plan existe y tiene exactamente esos bytes. Lanza si no puede leer. */
  async _checkPhotos(plan, getRow) {
    getRow = getRow || ((id) => DB.get("transactions", id));
    const out = { checked: 0, missing: [], mismatched: [] };
    for (const p of plan || []) {
      const row = await getRow(p.id);
      if (!row || !isBlob(row.attachment)) { out.missing.push(p.id); continue; }
      out.checked++;
      if (row.attachment.size !== p.size || row.attachment.type !== p.type || (await digestBytes(await row.attachment.arrayBuffer())) !== p.sha256) out.mismatched.push(p.id);
    }
    return out;
  },

  /** Copias listas (ficha "ready" Y contenido existente), de la más reciente a la más antigua (por id, no por fecha). */
  async listSafetyCopies() {
    const { rows, keys } = await Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readonly", (t, setResult) => {
      const out = {};
      const r = t.objectStore("copies").getAll();
      r.onsuccess = () => { out.rows = r.result; };
      const k = t.objectStore("snapshots").getAllKeys();
      k.onsuccess = () => { out.keys = k.result; setResult(out); };
    }));
    const have = new Set(keys);
    return rows.filter((c) => c.status === "ready" && have.has(c.id)).map(({ id, createdAt, reason, counts, pinned, pinnedReason }) => ({ id, createdAt, reason, counts, pinned: !!pinned, pinnedReason: pinnedReason || null })).sort((a, b) => b.id - a.id);
  },

  async _getSafetyCopy(id) {
    const rec = await Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readonly", (t, setResult) => {
      const g = t.objectStore("copies").get(id);
      g.onsuccess = () => {
        if (!g.result || g.result.status !== "ready") { setResult(null); return; }
        const p = t.objectStore("snapshots").get(id);
        p.onsuccess = () => setResult(p.result ? { ...g.result, data: p.result.data } : null);
      };
    }));
    if (!rec) throw new BackupError("missing", "Esa copia de seguridad ya no existe.", { dataIntact: true });
    return rec;
  },

  /** Fija una copia (pinned): la poda no la borra jamás. Devuelve su id. Falla si la copia ya no existe. */
  async _pinCopy(id, j) {
    const ok = await Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readwrite", (t, setResult) => {
      const g = t.objectStore("copies").get(id);
      g.onsuccess = () => {
        const sn = t.objectStore("snapshots").getKey(id);
        sn.onsuccess = () => {
          if (!g.result || g.result.status !== "ready" || sn.result === undefined) { setResult(false); return; }
          t.objectStore("copies").put({ ...g.result, pinned: true, pinnedAt: new Date().toISOString(), pinnedReason: j && j.kind === "recover" ? "Antes de una recuperación que se conservó sin comprobar" : "Antes de una importación que se conservó sin comprobar" });
          setResult(true);
        };
      };
    }));
    if (!ok) throw new BackupError("missing", "La copia anterior ya no existe, así que no se puede conservar lo que hay de forma segura. Sigue pendiente: puedes comprobar de nuevo o descargar tus datos.", { dataIntact: false, pending: true });
    return id;
  },

  _deleteCopy(id) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readwrite", (t) => {
      t.objectStore("copies").delete(id);
      t.objectStore("snapshots").delete(id);
    }));
  },
  /** Borra una copia a medias SOLO si sigue siendo de este dueño y no está lista (nunca la de otra operación) */
  _deleteCopyIfMine(id, owner) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots"], "readwrite", (t) => {
      const g = t.objectStore("copies").get(id);
      g.onsuccess = () => {
        const f = g.result;
        if (f && (f.owner !== owner || f.status === "ready")) return; // de otro o ya lista: no es un resto mío
        if (f) t.objectStore("copies").delete(id);
        t.objectStore("snapshots").delete(id);
      };
    }));
  },

  /**
   * Borra restos de copias interrumpidas (fichas "pending" y contenidos sin ficha). Solo lo hace quien tiene el candado
   * (o si nadie lo tiene vigente) y NUNCA toca la operación de un propietario vigente ni la del propio `token`.
   */
  _cleanPending(token) {
    return Backup._withSafety((sdb) => safetyTx(sdb, ["copies", "snapshots", "locks"], "readwrite", (t) => {
      const copies = t.objectStore("copies"), snaps = t.objectStore("snapshots");
      const lk = t.objectStore("locks").get(LEASE_KEY);
      lk.onsuccess = () => {
        const lock = lk.result || null, now = Date.now();
        const live = leaseLive(lock, now);
        if (live && lock.owner !== token) return; // otra operación vigente tiene el candado: no se limpia nada
        const all = copies.getAll();
        all.onsuccess = () => {
          const keep = new Set();
          for (const c of all.result) {
            const mine = token && c.owner === token;
            const ownerAlive = live && lock.owner === c.owner;
            if (c.status === "ready" || mine || ownerAlive) keep.add(c.id);
            else { copies.delete(c.id); snaps.delete(c.id); }
          }
          const keys = snaps.getAllKeys();
          keys.onsuccess = () => { for (const k of keys.result) if (!keep.has(k)) snaps.delete(k); };
        };
      };
    }));
  },

  /** Poda según SAFETY_POLICY. Nunca lanza: si falla, las copias (la nueva y las anteriores) quedan como estaban. */
  async _prune(newId, protect = []) {
    try {
      const all = await Backup.listSafetyCopies(); // por id, de la más reciente a la más antigua
      const keep = new Set(all.slice(0, SAFETY_POLICY.keep).map((c) => c.id));
      keep.add(newId);
      for (const p of protect) keep.add(p);
      for (const c of all) if (c.pinned) keep.add(c.id); // fijadas (se conservó lo restaurado sin comprobar): nunca se podan
      const js = await Backup._journalList().catch(() => []); // las copias que un diario necesita para volver atrás no se tocan
      for (const j of js) { if (j.copyId != null) keep.add(j.copyId); if (j.sourceCopyId != null) keep.add(j.sourceCopyId); }
      const now = Date.now(), minAge = SAFETY_POLICY.minAgeDays * 86400000;
      const extras = all.filter((c) => !keep.has(c.id));                         // por id descendente
      const old = extras.filter((c) => now - Date.parse(c.createdAt) > minAge);  // fecha rara/futura = "joven": no se borra
      const young = extras.filter((c) => !old.includes(c));
      let toDelete = old.map((c) => c.id);
      const overCap = keep.size + young.length - SAFETY_POLICY.hardCap;
      if (overCap > 0) toDelete.push(...young.slice(-overCap).map((c) => c.id)); // las más viejas por id
      toDelete = toDelete.filter((id) => !keep.has(id));
      if (all.length - toDelete.length < 1) toDelete = []; // jamás se deja sin ninguna copia recuperable
      for (const id of toDelete) {
        try { await Backup._deleteCopy(id); } catch (e) { console.warn("No se pudo borrar una copia antigua", e); }
      }
    } catch (e) {
      console.warn("No se pudo revisar la poda de copias", e);
    }
  },

  // ---------- 4. Escribir con diario ----------
  _writeError(e, what) {
    if (e && e.code === "changed") {
      return new BackupError("changed", "Tus datos cambiaron mientras se preparaba la operación (otra pestaña o la propia app guardó algo, o hubo otra restauración). No se cambió nada y tus datos siguen intactos. Vuelve a intentarlo.", { dataIntact: true, retry: true, cause: e });
    }
    if (e && e.code === "verify") {
      return new BackupError("verify", "La comprobación del contenido falló antes de confirmar los cambios, así que se canceló todo. Tus datos siguen intactos.", { dataIntact: true, cause: e });
    }
    if (isQuotaError(e)) {
      return new BackupError("write", `No hay espacio suficiente en el almacenamiento del dispositivo para ${what}. Se canceló y tus datos siguen intactos. Libera espacio e inténtalo de nuevo.`, { dataIntact: true, cause: e });
    }
    return new BackupError("write", `No se pudo ${what}. Se canceló y tus datos siguen como estaban.`, { dataIntact: true, cause: e });
  },

  async _safetyCopyOrFail(reason, state, opts) {
    try {
      return await Backup.createSafetyCopy(reason, state, opts);
    } catch (e) {
      if (e instanceof BackupError) throw e;
      const msg = isQuotaError(e)
        ? "No hay espacio suficiente para guardar la copia de seguridad de tus datos actuales. Por seguridad no se cambió nada y tus datos siguen intactos. Libera espacio e inténtalo de nuevo."
        : e && e.code === "lost"
          ? "La copia de seguridad de tus datos actuales se perdió porque otra ventana de la app tomó el control. Por seguridad no se cambió nada y tus datos siguen intactos. Vuelve a intentarlo."
          : "No se pudo guardar y comprobar la copia de seguridad de tus datos actuales. Por seguridad no se cambió nada y tus datos siguen intactos.";
      throw new BackupError("safety", msg, { cause: e, dataIntact: true });
    }
  },

  /** Texto corto de lo que falló en la comprobación de fotos */
  _describePhotoProblem(r) {
    const parts = [];
    if (r.mismatched && r.mismatched.length) parts.push(`${r.mismatched.length} foto(s) con contenido distinto`);
    if (r.missing && r.missing.length) parts.push(`${r.missing.length} foto(s) ausente(s)`);
    return parts.join(" y ") || "una foto no se pudo comprobar";
  },
  _problemText(cause) {
    if (cause && cause.photoResult) return Backup._describePhotoProblem(cause.photoResult);
    return "no se pudieron leer las fotos para comprobarlas";
  },

  /**
   * Reemplaza los datos con `stores` siguiendo el DIARIO. Se llama con el candado, ya con la copia del estado anterior hecha.
   *   1. Diario "writing" (durable) con la copia anterior, las generaciones y el plan de fotos.
   *   2. Transacción atómica (generación + contenido, ver DB.writeStoresAtomic). Si falla ANTES del commit nada cambió: se borra el diario.
   *   3. Desde el commit los datos YA están reemplazados: se comprueban las fotos (bytes) contra el plan.
   *      Todo error o diferencia aquí → se vuelve automáticamente a la copia anterior (revertir).
   *   4. Solo con las fotos verificadas se borra el diario. La copia anterior se conserva siempre (la poda la protege mientras haya diario).
   * Garantía real: atómico y verificado = datos estructurados; fotos = verificadas DESPUÉS del commit, con vuelta atrás.
   */
  async _applyWithJournal({ kind, token, stores, state, safety, plan, sourceCopyId = null, onStatus: report, what, summary }) {
    const onStatus = (text) => { try { report(text); } catch (_) { /* la interfaz no debe romper la operación */ } };
    const opId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const genAfter = nextGenAfter(state.gen);
    let journal = {
      opId, kind, state: "writing", owner: token, copyId: safety ? safety.id : null, sourceCopyId,
      genBefore: state.gen, genAfter, photoPlan: plan, startedAt: new Date().toISOString(), attempts: 0, error: null,
    };
    try {
      await Backup._journalPut(journal);
    } catch (e) {
      throw new BackupError("safety", isQuotaError(e)
        ? "No hay espacio suficiente para registrar la operación. Por seguridad no se cambió nada y tus datos siguen intactos. Libera espacio e inténtalo de nuevo."
        : "No se pudo registrar la operación en el diario de seguridad. Por seguridad no se cambió nada y tus datos siguen intactos.", { cause: e, dataIntact: true });
    }
    try {
      await Backup._ensureLease(token);
      await DB.writeStoresAtomic(stores, { replace: true, expectedCurrent: state.canon, expectedGen: state.gen, nextGen: genAfter, verify: true, setMarker: opId });
    } catch (e) {
      // La transacción se abortó: no hubo commit, los datos siguen como estaban
      await Backup._journalDelete(opId).catch(() => { /* si queda, la generación (sin cambio) lo descarta al abrir */ });
      throw e instanceof BackupError ? e : Backup._writeError(e, what);
    }

    // ---- A PARTIR DE AQUÍ LOS DATOS YA SE REEMPLAZARON ----
    onStatus("Comprobando las fotos…");
    let photoCheck;
    try {
      journal = { ...journal, state: "verifying", committedAt: new Date().toISOString() };
      await Backup._journalPut(journal);
      photoCheck = await Backup._checkPhotos(plan);
      if (photoCheck.missing.length || photoCheck.mismatched.length) {
        throw Object.assign(new Error("Las fotos no coinciden con lo esperado"), { photoResult: photoCheck });
      }
    } catch (cause) {
      onStatus("Las fotos no coinciden: volviendo al estado anterior…");
      return Backup._revert({ ...journal, state: "verifying", committed: true }, cause);
    }
    // Verificado: se retira primero el bloqueo y luego el diario (si se corta entre ambos, al abrir se vuelve a comprobar sin riesgo)
    await Backup._finishJournal(opId);
    return { ...summary, status: "verified", safetyCopy: safety, photoCheck: { checked: photoCheck.checked, missing: [], mismatched: [] }, emptyBefore: !safety };
  },

  /**
   * Vuelve a los datos de ANTES (la copia del diario, o vacío si no había nada) con una escritura atómica protegida por la
   * generación, y comprueba sus fotos. Siempre lanza: "reverted" si volvió y se verificó; "pending" si no se pudo
   * (el diario se conserva con todo lo necesario para reintentar).
   */
  async _revert(j, cause) {
    const opId = j.opId;
    let cur = j;
    const save = async (patch) => { cur = { ...cur, ...patch }; await Backup._journalPut(cur); };
    Backup._pendingFlag = true;
    try { await save({ state: "reverting", error: Backup._problemText(cause), attempts: (j.attempts || 0) + 1 }); } catch (_) { /* el diario anterior ya dice que hay una operación sin terminar */ }
    try {
      let target;
      if (j.copyId != null) target = (await Backup._getSafetyCopy(j.copyId)).data;
      else target = Object.fromEntries(DB_STORES.map((n) => [n, []]));
      const plan = await Backup._photoPlan(target.transactions);
      const genNow = await DB.readGen();
      const genRevert = j.genRevert || nextGenAfter(j.genAfter);
      if (!(j.genRevert && DB.genSame(genNow, j.genRevert))) { // si la vuelta ya se había confirmado antes, solo falta comprobar
        await save({ genRevert }).catch(() => {});
        await DB.writeStoresAtomic(target, { replace: true, expectedGen: j.genAfter, nextGen: genRevert, verify: true, allowMarker: opId }); // reemplaza TODO: el bloqueo se retira en la misma transacción
      }
      const r = await Backup._checkPhotos(plan);
      if (r.missing.length || r.mismatched.length) throw Object.assign(new Error("Las fotos de la copia no coinciden tras volver"), { photoResult: r });
      await Backup._finishJournal(opId);
      Backup._pendingFlag = false;
    } catch (e2) {
      await save({ state: "pending", error: "No se pudo volver al estado anterior" }).catch(() => {});
      throw new BackupError("pending",
        "La restauración reemplazó tus datos, pero NO se pudo comprobar del todo ni volver automáticamente al estado anterior. " +
        "Tus datos actuales pueden ser distintos de los de antes y de los del respaldo. No pierdes nada: la copia de lo que tenías se conserva. " +
        "Abre Ajustes y usa «Reintentar» (o «Descargar copia anterior») antes de seguir usando la app.",
        { dataIntact: false, dataState: "replaced", pending: true, cause: e2, original: cause });
    }
    throw new BackupError("reverted",
      `La restauración se hizo, pero al comprobar las fotos hubo diferencias (${Backup._problemText(cause)}). ` +
      "Por seguridad la app volvió sola al estado anterior y lo comprobó: tus datos son los de antes de importar. Puedes volver a intentarlo.",
      { dataIntact: true, dataState: "reverted", cause });
  },

  // ---------- 5. Restaurar ----------
  /**
   * Restaura `data` (el JSON ya leído). `onStatus(texto)` recibe el avance paso a paso.
   * Resultados posibles:
   *   - Resuelve con status "verified": datos reemplazados Y fotos comprobadas (bytes) — la única forma de "completada".
   *   - Lanza BackupError con dataState: "unchanged" (dataIntact) si nada cambió; "reverted" si se reemplazó, no pasó la
   *     comprobación de fotos y se volvió al estado anterior; "replaced" (code "pending") si no se pudo ni verificar ni volver.
   */
  restore(data, { onStatus = () => {} } = {}) {
    return Backup.runExclusive("restore", async (token) => {
      onStatus("Revisando el respaldo…");
      const check = Backup.validate(data);
      if (!check.ok) throw new BackupError("invalid", "El respaldo tiene errores y no se importó. No se cambió ningún dato.", { errors: check.errors, dataIntact: true });
      const stores = Backup.prepare(data);
      await Backup._requireNoPending();
      let plan;
      try { plan = await Backup._photoPlan(stores.transactions); } catch (e) {
        throw new BackupError("invalid", "No se pudo leer una foto del respaldo. No se cambió ningún dato.", { dataIntact: true, cause: e });
      }

      onStatus("Guardando una copia de seguridad de tus datos actuales…");
      const state = await Backup._captureState();
      const safety = await Backup._safetyCopyOrFail("Antes de importar un respaldo", state, { token });

      onStatus("Restaurando tus datos…");
      return Backup._applyWithJournal({
        kind: "restore", token, stores, state, safety, plan, onStatus, what: "escribir el respaldo",
        summary: { counts: backupCounts(stores), warnings: check.warnings },
      });
    });
  },

  // ---------- 6. Recuperar desde una copia automática ----------
  recoverSafetyCopy(id, { onStatus = () => {} } = {}) {
    return Backup.runExclusive("recover", async (token) => {
      await Backup._requireNoPending();
      onStatus("Leyendo la copia de seguridad…");
      const rec = await Backup._getSafetyCopy(id);
      let plan;
      try { plan = await Backup._photoPlan(rec.data.transactions); } catch (e) {
        throw new BackupError("safety", "No se pudo leer una foto de la copia. No se cambió ningún dato.", { dataIntact: true, cause: e });
      }

      onStatus("Guardando una copia de lo que tienes ahora…");
      const state = await Backup._captureState();
      // La copia elegida va protegida: la poda nunca la borra mientras se recupera (ni después de un fallo)
      const safety = await Backup._safetyCopyOrFail("Antes de recuperar una copia", state, { protect: [id], token });

      onStatus("Recuperando tus datos…");
      return Backup._applyWithJournal({
        kind: "recover", token, stores: rec.data, state, safety, plan, sourceCopyId: id, onStatus, what: "recuperar la copia",
        summary: { counts: backupCounts(rec.data), createdAt: rec.createdAt },
      });
    });
  },

  // ---------- 7. Operaciones sin terminar (la app se cerró o falló la vuelta atrás) ----------
  hasPending() { return !!Backup._pendingFlag; },

  /** ¿Esta operación la está ejecutando alguien con el candado vigente (esta u otra ventana)? */
  async _isLive(j) {
    if (Backup._active && Backup._active.token === j.owner) return true;
    const lock = await Backup._withSafety((sdb) => safetyTx(sdb, ["locks"], "readonly", (t, setResult) => {
      const g = t.objectStore("locks").get(LEASE_KEY);
      g.onsuccess = () => setResult(g.result || null);
    }));
    return leaseLive(lock, Date.now()) && lock.owner === j.owner;
  },

  /**
   * Resumen de la operación que quedó sin terminar (la más antigua), o null. Solo lee (no necesita candado).
   * `active`: otra ventana la está ejecutando ahora mismo (no se debe ofrecer nada).
   */
  async pendingOperation() {
    const list = await Backup._journalList();
    if (!list.length) { Backup._pendingFlag = false; return null; }
    const j = list[0];
    const copy = j.copyId != null ? (await Backup.listSafetyCopies()).some((c) => c.id === j.copyId) : null;
    return {
      opId: j.opId, kind: j.kind, state: j.state, startedAt: j.startedAt, error: j.error || null, attempts: j.attempts || 0,
      copyId: j.copyId, canRevert: j.copyId == null || copy === true, emptyBefore: j.copyId == null, active: await Backup._isLive(j), total: list.length,
    };
  },

  /**
   * Al abrir la app: decide qué pasó con cada operación que quedó en el diario.
   *   "none" | "active" (otra ventana la ejecuta) | "discarded" (nunca llegó a confirmarse: nada cambió) |
   *   "completed" (los datos estaban bien: se terminó de comprobar y se retiró el diario) | "pending" (hay que decidir: ver pendingOperation()).
   */
  resolveOnOpen() {
    return Backup.runExclusive("resume", async () => {
      const r = await Backup._resolveJournals();
      return { status: r.pending ? "pending" : r.outcome };
    }).catch((e) => {
      if (e && e.code === "busy") return { status: "active" };
      throw e;
    });
  },

  /** Termina una operación: primero se retira el bloqueo de escrituras (solo si es el suyo) y luego el diario */
  async _finishJournal(opId) {
    try { await DB.clearRestoreMarker(opId); } catch (e) { console.warn("No se pudo retirar el bloqueo de escrituras", e); return; } // sin retirarlo, el diario se queda y se reintenta al abrir
    await Backup._journalDelete(opId).catch(() => {});
  },

  /** (Con el candado) Resuelve lo que se pueda de cada diario; lo que requiere decisión queda "pending". */
  async _resolveJournals() {
    const list = await Backup._journalList();
    let outcome = "none", pending = false;
    for (const j of list) {
      const mark = async (error) => { await Backup._journalPut({ ...j, state: "pending", error }); pending = true; };
      if (j.state === "writing") {
        const gen = await DB.readGen();
        if (DB.genSame(gen, j.genBefore)) { await Backup._finishJournal(j.opId); if (outcome === "none") outcome = "discarded"; continue; } // nunca se confirmó
        if (!DB.genSame(gen, j.genAfter)) { await mark("Los datos cambiaron por otra operación"); continue; }                                    // otra cosa pasó entre medias
      }
      if (j.state === "writing" || j.state === "verifying") {
        let r = null;
        try { r = await Backup._checkPhotos(j.photoPlan); } catch (e) { r = null; }
        if (r && !r.missing.length && !r.mismatched.length) { await Backup._finishJournal(j.opId); outcome = "completed"; continue; }
        await mark(r ? Backup._describePhotoProblem(r) : "No se pudieron leer las fotos");
        continue;
      }
      pending = true; // "reverting" / "pending": la persona decide
    }
    // Bloqueo huérfano (sin ningún diario que lo respalde): no puede haber nada que resolver, se retira para no dejar la app bloqueada
    if (!list.length) { try { if (await DB.clearRestoreMarker(null)) outcome = outcome === "none" ? "completed" : outcome; } catch (_) { pending = true; } }
    Backup._pendingFlag = pending;
    return { pending, outcome };
  },

  /** Antes de empezar otra restauración: si una anterior quedó sin resolver, no se empieza (su vuelta atrás dependería de la generación) */
  async _requireNoPending() {
    const r = await Backup._resolveJournals();
    if (r.pending) {
      throw new BackupError("unresolved", "Hay una restauración anterior que no se terminó de comprobar. Resuélvela primero en Ajustes (comprobar de nuevo o volver al estado anterior). No se cambió ningún dato.", { dataIntact: true, dataState: "unchanged" });
    }
  },

  /**
   * La persona decide qué hacer con la operación pendiente (la más antigua, o `opId`). action:
   *   "verify": volver a comprobar las fotos (si están bien, se termina; si no, queda pendiente) ·
   *   "revert": volver al estado anterior (reintenta cuantas veces haga falta) ·
   *   "accept": conservar lo que hay ahora y olvidar el diario (la copia anterior se queda en la lista).
   */
  resumePending(action, opId) {
    return Backup.runExclusive("resume", async () => {
      const list = await Backup._journalList();
      const j = opId ? list.find((x) => x.opId === opId) : list[0];
      if (!j) { Backup._pendingFlag = false; return { status: "none" }; }
      const left = async () => { Backup._pendingFlag = (await Backup._journalList()).length > 0; };
      if (action === "accept") {
        // Conservar lo que hay NO borra la única copia que permitiría volver: se FIJA (la poda nunca la toca) y queda a la vista.
        // Si no se puede fijar, no se acepta (el diario sigue protegiéndola y la persona puede reintentar o volver atrás).
        const pinned = j.copyId != null ? await Backup._pinCopy(j.copyId, j) : null;
        await Backup._finishJournal(j.opId); await left();
        return { status: "accepted", pinnedCopyId: pinned };
      }
      if (action === "verify") {
        let r = null, err = null;
        try { r = await Backup._checkPhotos(j.photoPlan); } catch (e) { err = e; }
        if (r && !r.missing.length && !r.mismatched.length) { await Backup._finishJournal(j.opId); await left(); return { status: "completed" }; }
        const problem = r ? Backup._describePhotoProblem(r) : "no se pudieron leer las fotos";
        await Backup._journalPut({ ...j, state: "pending", error: problem }).catch(() => {});
        Backup._pendingFlag = true;
        return { status: "pending", problem, cause: err };
      }
      if (action === "revert") {
        try {
          await Backup._revert(j, { photoResult: null, message: "revertir a petición" });
        } catch (e) {
          if (e && e.code === "reverted") { await left(); return { status: "reverted" }; } // pedido por la persona: volver ES el resultado esperado
          throw e;
        }
        await left();
        return { status: "reverted" };
      }
      throw new Error("Acción desconocida");
    });
  },

  /** La copia como archivo JSON del mismo formato que "Exportar respaldo" (se puede volver a importar). */
  async safetyCopyToJSON(id) {
    const rec = await Backup._getSafetyCopy(id);
    const transactions = await Promise.all(rec.data.transactions.map(async (t) => {
      if (isBlob(t.attachment)) {
        return { ...t, attachment: { __blob: true, mime: t.attachment.type, base64: await blobToBase64(t.attachment) } };
      }
      return t;
    }));
    return { exportedAt: rec.createdAt, version: DB_VERSION, ...rec.data, transactions };
  },

  /** Resumen legible de lo que trae un respaldo: "3 cuentas, 120 movimientos…" */
  describeCounts(counts) {
    const parts = [
      [counts.accounts, "cuenta", "cuentas"], [counts.transactions, "movimiento", "movimientos"],
      [counts.categories, "categoría", "categorías"], [counts.budgets, "presupuesto", "presupuestos"],
      [counts.people, "persona", "personas"], [counts.collections, "cobro", "cobros"],
    ];
    return parts.filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(", ") || "sin datos";
  },
};

Backup._sha256Hex = sha256Hex; // expuestas para las pruebas
Backup._digestBytes = digestBytes;
window.Backup = Backup;
window.BackupError = BackupError;
