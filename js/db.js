/**
 * db.js — Capa de acceso a datos (IndexedDB)
 * ------------------------------------------
 * Todos los montos se guardan en CENTAVOS (enteros) para evitar errores
 * de redondeo con decimales. 160.00 MXN se guarda como 16000.
 *
 * Esquema:
 *
 * accounts
 *   id            (autoIncrement)
 *   name          string            "Banamex Débito"
 *   type          "cash"|"debit"|"credit"|"savings"
 *   bank          string|null       "Banamex"
 *   balanceCents  integer           saldo actual en centavos
 *   currency      "MXN"
 *   // solo type === "credit"  (balanceCents = disponible - límite, o sea ≤ 0 = lo que se debe)
 *   cutDay        integer|null      día de corte (1-31)
 *   dueDay        integer|null      día límite de pago (1-31)
 *   cutRefDate    string|null       fecha ISO de corte de referencia elegida en el calendario
 *   dueRefDate    string|null       fecha ISO de pago de referencia
 *   creditLimitCents integer|null
 *   // solo type === "savings"
 *   annualRatePct number|null       tasa anual, ej. 11.5
 *   rateUpdatedAt string|null       ISO date de la última vez que se capitalizó
 *   createdAt     string ISO
 *   archived      boolean
 *
 * categories
 *   id            (autoIncrement)
 *   name          string
 *   parentId      integer|null      subcategoría si tiene parentId
 *   kind          "expense"|"income"
 *   icon          string            emoji
 *   isDefault     boolean
 *   autoRule      string|null       texto a matchear en comercio (ej. "oxxo")
 *
 * transactions
 *   id            (autoIncrement)
 *   type          "expense"|"income"|"transfer"
 *   amountCents   integer           siempre positivo; el signo lo da `type`
 *   accountId     integer           cuenta origen
 *   toAccountId   integer|null      solo en transfer
 *   categoryId    integer|null
 *   merchant      string
 *   note          string
 *   date          string ISO       fecha de la operación
 *   isRecurring   boolean           pago domiciliado
 *   recurringDay  integer|null      día del mes esperado
 *   attachment    blob|null         foto del ticket
 *   source        "manual"|"ocr"|"shortcut"|"import"
 *   createdAt     string ISO
 *
 * budgets
 *   id            (autoIncrement)
 *   categoryId    integer
 *   monthKey      string            "2026-10"
 *   limitCents    integer
 *
 * meta (key/value, para config general: nombre de usuario, etc.)
 *   key           string (keyPath)
 *   value         any
 */

const DB_NAME = "gastos_app_db";
const DB_VERSION = 2;
/** Los 7 almacenes de datos (en este orden se leen, se respaldan y se restauran) */
/** Versión de la API de respaldo entre db.js y backup.js: si no coinciden, los archivos son de versiones distintas */
const DB_API = 3;
const DB_STORES = ["accounts", "categories", "transactions", "budgets", "meta", "people", "collections"];

/**
 * Generación de los datos (fencing token). Vive en el almacén `meta` de la base principal, con una llave reservada
 * ("__gen") que NUNCA sale en los respaldos ni cuenta en las comparaciones y que ningún respaldo puede sobrescribir.
 * Valor: { n, id }. `n` solo sube (cada restauración, recuperación o borrado completo la incrementa DENTRO de su
 * transacción); `id` identifica esta base y cambia si la base se pierde y se vuelve a crear (así `n` nunca "vuelve" a un valor anterior).
 */
const GEN_KEY = "__gen";
/**
 * Marcador de restauración sin terminar (C2.5). Vive en `meta` de la base PRINCIPAL, así que se escribe en la MISMA
 * transacción que reemplaza los datos y toda escritura lo lee dentro de su propia transacción. Valor: { opId, at }.
 * Mientras exista, nada (esta pestaña, otras pestañas, formularios, tareas automáticas) puede modificar los datos
 * (error.code "locked"). Sobrevive si la app se cierra. Solo lo retira: la verificación completa, la vuelta atrás
 * (que reemplaza todo) o la decisión explícita de conservar lo que hay.
 */
const RESTORE_KEY = "__restore";
const AMBIENT = { ambient: true };
const SKIPGEN = { skip: true };   // "esta escritura lee el registro dentro de su propia transacción": la generación no importa, el bloqueo sí // "usa la generación conocida por esta pestaña (DB.knownGen), si hay una"
const isReservedMeta = (key) => typeof key === "string" && key.startsWith("__");
const genSame = (a, b) => (a ? a.n + ":" + a.id : "none") === (b ? b.n + ":" + b.id : "none");
const newGenId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const nextGenAfter = (cur) => ({ n: (cur ? cur.n : 0) + 1, id: cur ? cur.id : newGenId() });

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains("accounts")) {
        const store = db.createObjectStore("accounts", { keyPath: "id", autoIncrement: true });
        store.createIndex("type", "type");
        store.createIndex("archived", "archived");
      }

      if (!db.objectStoreNames.contains("categories")) {
        const store = db.createObjectStore("categories", { keyPath: "id", autoIncrement: true });
        store.createIndex("kind", "kind");
        store.createIndex("parentId", "parentId");
      }

      if (!db.objectStoreNames.contains("transactions")) {
        const store = db.createObjectStore("transactions", { keyPath: "id", autoIncrement: true });
        store.createIndex("date", "date");
        store.createIndex("accountId", "accountId");
        store.createIndex("categoryId", "categoryId");
        store.createIndex("type", "type");
        store.createIndex("isRecurring", "isRecurring");
      }

      if (!db.objectStoreNames.contains("budgets")) {
        const store = db.createObjectStore("budgets", { keyPath: "id", autoIncrement: true });
        store.createIndex("monthKey", "monthKey");
        store.createIndex("categoryId", "categoryId");
      }

      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }

      // v2: personas con quienes compartes gastos y cobros que te hacen
      if (!db.objectStoreNames.contains("people")) {
        db.createObjectStore("people", { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains("collections")) {
        const store = db.createObjectStore("collections", { keyPath: "id", autoIncrement: true });
        store.createIndex("personId", "personId");
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeName, mode = "readonly") {
  return openDB().then((db) => db.transaction(storeName, mode).objectStore(storeName));
}

function promisifyRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Una escritura que solo se confirma si, DENTRO de su propia transacción:
 *   - no hay una restauración sin terminar (marcador __restore): si la hay, falla con code "locked";
 *   - la generación guardada sigue siendo la esperada: `gen` explícita (tareas automáticas), o la que esta pestaña conocía
 *     (DB.knownGen, escrituras manuales); si cambió, falla con code "stale" y esta pestaña pasa a conocer la nueva.
 */
function guardedWrite(storeName, gen, run) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    let t, result, failure = null;
    const names = Array.isArray(storeName) ? storeName : [storeName];
    try { t = db.transaction(names.includes("meta") ? names : names.concat("meta"), "readwrite"); } catch (e) { reject(e); return; }
    const fail = (e) => { if (!failure) { failure = e; try { t.abort(); } catch (_) { /* ya abortada */ } } };
    t.oncomplete = () => resolve(result);
    t.onabort = () => reject(failure || t.error || new Error("abortado"));
    t.onerror = (ev) => fail((ev && ev.target && ev.target.error) || t.error);
    const meta = t.objectStore("meta");
    const m = meta.get(RESTORE_KEY);
    const g = meta.get(GEN_KEY);
    g.onsuccess = () => {
      try {
        const cur = g.result ? g.result.value : null;
        if (m.result) { fail(dbError("locked", "Hay una restauración sin terminar de comprobar: por seguridad no se puede guardar nada hasta resolverla")); return; }
        const want = gen === AMBIENT ? DB.knownGen : gen === SKIPGEN ? undefined : gen;
        // Un rechazo por "stale" NUNCA actualiza la generación que conocía quien intentó guardar: pasar a una generación nueva
        // solo ocurre de forma explícita (al navegar, o tras revisar el formulario: ver DB.openForm / FormGuard).
        if (want !== undefined && !genSame(cur, want)) {
          fail(dbError("stale", "Los datos cambiaron (se restauró o se borró información) mientras se preparaba esta operación"));
          return;
        }
        run(t.objectStore(names[0]), (v) => { result = v; }, fail, t);
      } catch (e) { fail(e); }
    };
  }));
}

/**
 * Fusión de 3 vías de un registro. original = lo que el formulario leyó al abrirse; edited = lo que quedó en el formulario;
 * current = lo que hay ahora. Por campo: si la persona no lo tocó, se queda el actual; si lo tocó y el actual no cambió (o ya es igual),
 * se aplica lo de la persona; si lo tocaron los dos con valores distintos, es un CONFLICTO (con prefer "mine" gana lo de la persona).
 */
function mergeRecord(original, edited, current, prefer) {
  const o = original || {}, e = edited || {}, c = current || {};
  const same = (a, b) => canonicalValue(a === undefined ? null : a) === canonicalValue(b === undefined ? null : b); // ausente == null
  const merged = { ...c }, conflicts = [], mine = [];
  const keys = new Set([...Object.keys(o), ...Object.keys(e), ...Object.keys(c)]);
  for (const k of keys) {
    if (k === "id") continue;
    const userChanged = !same(o[k], e[k]);
    if (!userChanged) continue;                                  // no lo tocó: queda lo que hay
    const otherChanged = !same(o[k], c[k]);
    if (otherChanged && !same(e[k], c[k])) {
      conflicts.push({ key: k, mine: e[k], current: c[k] });
      if (prefer !== "mine") continue;
    }
    mine.push(k);
    if (e[k] === undefined) delete merged[k]; else merged[k] = e[k];
  }
  return { merged, conflicts: prefer === "mine" ? [] : conflicts, mine, all: conflicts };
}

const DB = {
  apiVersion: DB_API,

  // ---------- Genéricos ----------
  /**
   * Escrituras. Con `opts.gen` (la generación que la operación leyó al empezar) la escritura se confirma SOLO si, dentro de
   * su propia transacción, la generación guardada sigue siendo esa; si no, falla con error.code === "stale".
   */
  async add(storeName, obj, opts) {
    return guardedWrite(storeName, opts && opts.gen !== undefined ? opts.gen : AMBIENT, (store, set) => { const r = store.add(obj); r.onsuccess = () => set(r.result); });
  },
  async put(storeName, obj, opts) {
    return guardedWrite(storeName, opts && opts.gen !== undefined ? opts.gen : AMBIENT, (store, set) => { const r = store.put(obj); r.onsuccess = () => set(r.result); });
  },
  /** Agrega varios registros en UNA sola transacción: o se guardan todos, o ninguno */
  async addMany(storeName, objs, opts) {
    return guardedWrite(storeName, opts && opts.gen !== undefined ? opts.gen : AMBIENT, (store, set) => { for (const obj of objs) store.add(obj); set(objs.length); });
  },
  async get(storeName, id) {
    const store = await tx(storeName);
    return promisifyRequest(store.get(id));
  },
  async getAll(storeName) {
    const store = await tx(storeName);
    let rows = await promisifyRequest(store.getAll());
    if (storeName === "meta") rows = rows.filter((r) => !isReservedMeta(r.key)); // la generación no es un dato del usuario
    if (storeName === "transactions") attachRefunds(rows);
    return rows;
  },
  async delete(storeName, id, opts) {
    return guardedWrite(storeName, opts && opts.gen !== undefined ? opts.gen : AMBIENT, (store, set) => { const r = store.delete(id); r.onsuccess = () => set(undefined); });
  },
  async getAllByIndex(storeName, indexName, value) {
    const store = await tx(storeName);
    const idx = store.index(indexName);
    return promisifyRequest(idx.getAll(value));
  },

  // ---------- Meta (config simple) ----------
  async getMeta(key, fallback = null) {
    const row = await DB.get("meta", key);
    return row ? row.value : fallback;
  },
  async setMeta(key, value, opts) {
    if (isReservedMeta(key)) throw new Error("Esa llave está reservada");
    return DB.put("meta", { key, value }, opts);
  },

  // ---------- Generación (fencing) y escrituras coordinadas con las restauraciones ----------
  /** Generación actual de los datos ({n,id}) o null si nunca hubo restauración ni borrado completo */
  async readGen() {
    const row = await DB.get("meta", GEN_KEY);
    return row ? row.value : null;
  },
  /**
   * Generación que ESTA pestaña conoce (undefined = aún no se sincronizó: solo se comprueba el bloqueo). Se sincroniza al abrir
   * la app y al cambiar de pantalla. Las escrituras manuales la comparan, dentro de su transacción, con la guardada.
   */
  knownGen: undefined,
  async syncGen() { DB.knownGen = await DB.readGen(); return DB.knownGen; },
  /** Marcador de restauración sin terminar ({opId, at}) o null */
  async readRestoreMarker() { const row = await DB.get("meta", RESTORE_KEY); return row ? row.value : null; },
  /** Retira el marcador (solo si es el de `opId`, o cualquiera si opId es null) en una transacción. Devuelve true si lo quitó. */
  async clearRestoreMarker(opId = null) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const t = db.transaction(["meta"], "readwrite");
      let removed = false;
      t.oncomplete = () => resolve(removed);
      t.onabort = () => reject(t.error || new Error("abortado"));
      const g = t.objectStore("meta").get(RESTORE_KEY);
      g.onsuccess = () => {
        if (g.result && (opId == null || g.result.value.opId === opId)) { t.objectStore("meta").delete(RESTORE_KEY); removed = true; }
      };
    });
  },
  // ---------- Formularios (R1): cada formulario conserva SU generación y resuelve los conflictos con una fusión de 3 vías ----------
  /**
   * Sesión de un formulario: `gen` es la generación que tenía cuando se abrió (se lee ANTES de leer los datos con que se arma).
   * Nunca se actualiza sola: solo `rebaseTo()`, que llama quien ya revisó que lo escrito sigue siendo válido.
   * `guard(fn)` hace que las escrituras "ambiente" que haga `fn` (p. ej. saveTransactionWithBalances) comparen contra ESTA generación.
   */
  /** Copia del registro tal como se abrió (para comparar después); los Blob se conservan */
  snapshot(v) { try { return structuredClone(v); } catch (_) { return JSON.parse(JSON.stringify(v)); } },
  async openForm() {
    const session = {
      // La generación con la que se dibujó la pantalla (se fija al navegar, ANTES de leer los datos): si la hoja se abre desde una
      // pantalla vieja, ya nace "vieja". Sin pantalla sincronizada (arranque, pruebas) se lee la actual.
      gen: DB.knownGen !== undefined ? DB.knownGen : await DB.readGen(), prefer: null,
      rebaseTo(g) { session.gen = g; },
      async guard(fn) {
        const prev = DB.knownGen;
        DB.knownGen = session.gen;
        try { return await fn(); } finally { DB.knownGen = prev; }
      },
    };
    return session;
  },
  /**
   * Compara lo que el formulario necesita con lo que hay AHORA. Solo lee. Devuelve { changed:false } si la generación sigue igual;
   * si no: { changed:true, gen (la actual, leída ya), missingRefs:[etiquetas], deleted, conflicts:[{key,mine,current}], mine:[campos] }.
   *   refs: [["accounts", id, "la cuenta"], ["meta-item", "debts", id, "la deuda"], …]
   *   edit: { store, id, original, edited } o { metaKey, id, original, edited } (3 vías: original / actual / editado)
   */
  async formStatus(session, { refs = [], edit = null } = {}) {
    const cur = await DB.readGen();
    if (genSame(cur, session.gen)) return { changed: false, gen: cur };
    const out = { changed: true, gen: cur, missingRefs: [], deleted: false, conflicts: [], mine: [], current: null };
    for (const r of refs) {
      const found = r[0] === "meta-item" ? (await DB.getMeta(r[1], [])).some((x) => x && x.id === r[2]) : !!(await DB.get(r[0], r[1]));
      if (!found) out.missingRefs.push(r[r.length - 1]);
    }
    if (edit) {
      const now = edit.metaKey ? (await DB.getMeta(edit.metaKey, [])).find((x) => x && x.id === edit.id) : await DB.get(edit.store, edit.id);
      if (!now) out.deleted = true;
      else {
        out.current = now;
        const m = mergeRecord(edit.original, edit.edited, now, null);
        out.conflicts = m.conflicts; out.mine = m.mine;
      }
    }
    return out;
  },
  /**
   * Guarda una EDICIÓN sin reutilizar el objeto viejo: dentro de UNA transacción relee el registro actual y fusiona
   * (original = lo que se abrió, editado = lo que escribió la persona, actual = lo que hay). Solo se aplican los campos que la
   * persona cambió; si el mismo campo cambió también en el registro actual, falla con code "conflict" (a menos que opts.prefer === "mine").
   * Si el registro ya no existe: code "missing" (NO se vuelve a crear). `opts.gen`: la generación de la sesión (code "stale").
   */
  editRecord(store, id, original, edited, opts = {}) {
    return guardedWrite(store, opts.gen !== undefined ? opts.gen : AMBIENT, (s, set, fail) => {
      const r = s.get(id);
      r.onsuccess = () => {
        try {
          const cur = r.result;
          if (!cur) { fail(dbError("missing", "El registro ya no existe")); return; }
          const m = mergeRecord(original, edited, cur, opts.prefer);
          if (m.conflicts.length) { fail(dbError("conflict", "Hay campos que cambiaron en los dos lados", { conflicts: m.conflicts })); return; }
          const w = s.put(m.merged); w.onsuccess = () => set(m.merged);
        } catch (e) { fail(e); }
      };
    });
  },
  /** Igual que editRecord, para un elemento (con `id`) de una lista guardada en meta (deudas, metas, préstamos…) */
  editItem(metaKey, id, original, edited, opts = {}) {
    return guardedWrite("meta", opts.gen !== undefined ? opts.gen : AMBIENT, (s, set, fail) => {
      const r = s.get(metaKey);
      r.onsuccess = () => {
        try {
          const list = r.result && Array.isArray(r.result.value) ? r.result.value : [];
          const i = list.findIndex((x) => x && x.id === id);
          if (i < 0) { fail(dbError("missing", "El registro ya no existe")); return; }
          const m = mergeRecord(original, edited, list[i], opts.prefer);
          if (m.conflicts.length) { fail(dbError("conflict", "Hay campos que cambiaron en los dos lados", { conflicts: m.conflicts })); return; }
          const next = list.slice(); next[i] = m.merged;
          const w = s.put({ key: metaKey, value: next }); w.onsuccess = () => set(m.merged);
        } catch (e) { fail(e); }
      };
    });
  },
  /** Agrega un elemento a una lista de meta leyéndola DENTRO de la transacción (no pisa lo que otra pestaña agregó) */
  appendItem(metaKey, item, opts = {}) {
    return guardedWrite("meta", opts.gen !== undefined ? opts.gen : AMBIENT, (s, set, fail) => {
      const r = s.get(metaKey);
      r.onsuccess = () => {
        try {
          const list = r.result && Array.isArray(r.result.value) ? r.result.value : [];
          const w = s.put({ key: metaKey, value: [...list, item] }); w.onsuccess = () => set(item);
        } catch (e) { fail(e); }
      };
    });
  },
  /**
   * Lote ATÓMICO: todas las operaciones se confirman juntas o no se guarda ninguna. Se ejecutan en UNA transacción de IndexedDB
   * (junto con la comprobación del bloqueo de restauración y de la generación, que se leen en esa misma transacción).
   *   { op:"put"|"add", store, obj }   { op:"delete", store, id }
   *   { op:"adjust", accountId, delta, gate? }  suma `delta` al saldo LEYENDO la cuenta dentro de la transacción (no hay lectura previa
   *       que otra pestaña pueda dejar vieja). Si la cuenta no existe se omite; con `gate` (otra cuenta) solo se aplica si esa cuenta existe.
   *       Varios ajustes a la misma cuenta se suman y se escriben una sola vez.
   *   { op:"expect", store, id, like, fields }  falla con code "txchanged" (y no se guarda nada) si el registro guardado ya no existe o sus
   *       `fields` difieren de `like` (así no se revierte dos veces el efecto de un movimiento que otra pestaña ya cambió).
   * Resuelve con un arreglo (la llave de cada put/add, en orden) solo en `oncomplete`. Solo usa peticiones y callbacks dentro de la
   * transacción (sin await ni promesas), como el resto de db.js: es lo que mejor se lleva con Safari.
   */
  batch(ops, opts = {}) {
    const stores = new Set();
    for (const o of ops) stores.add(o.op === "adjust" ? "accounts" : o.store);
    return guardedWrite([...stores], opts.gen !== undefined ? opts.gen : AMBIENT, (first, set, fail, t) => {
      const out = new Array(ops.length);
      const norm = (v) => canonicalValue(v === undefined ? null : v);
      const adjustments = [];
      for (let i = 0; i < ops.length; i++) {
        const o = ops[i];
        if (o.op === "put" || o.op === "add") { const r = t.objectStore(o.store)[o.op](o.obj); r.onsuccess = () => { out[i] = r.result; }; }
        else if (o.op === "delete") t.objectStore(o.store).delete(o.id);
        else if (o.op === "adjust") adjustments.push(o);
        else if (o.op === "expect") {
          const r = t.objectStore(o.store).get(o.id);
          r.onsuccess = () => {
            try {
              const cur = r.result;
              const differs = !cur || o.fields.some((f) => norm(cur[f]) !== norm(o.like[f]));
              if (differs) fail(dbError("txchanged", "El movimiento cambió en otra pestaña mientras se preparaba esta operación"));
            } catch (e) { fail(e); }
          };
        } else { fail(new Error("Operación desconocida: " + o.op)); return; }
      }
      if (adjustments.length) {
        const ids = [...new Set(adjustments.flatMap((a) => (a.gate != null ? [a.accountId, a.gate] : [a.accountId])))];
        const accounts = new Map(); let left = ids.length; const store = t.objectStore("accounts");
        for (const id of ids) {
          const r = store.get(id);
          r.onsuccess = () => {
            try {
              accounts.set(id, r.result || null);
              if (--left > 0) return;
              const sums = new Map();
              for (const a of adjustments) {
                if (!accounts.get(a.accountId)) continue;                       // cuenta inexistente: se omite
                if (a.gate != null && !accounts.get(a.gate)) continue;          // p. ej. transferencia sin cuenta de origen
                sums.set(a.accountId, (sums.get(a.accountId) || 0) + a.delta);
              }
              for (const [id2, delta] of sums) { const acc = accounts.get(id2); acc.balanceCents = (acc.balanceCents || 0) + delta; store.put(acc); }
            } catch (e) { fail(e); }
          };
        }
      }
      set(out);
    });
  },
  /** Cambia un registro leyéndolo dentro de la transacción (archivar, restaurar…): nunca escribe un objeto viejo. code "missing" si ya no existe. */
  update(store, id, mutate, opts = {}) {
    return guardedWrite(store, opts.gen !== undefined ? opts.gen : SKIPGEN, (s, set, fail) => {
      const r = s.get(id);
      r.onsuccess = () => {
        try {
          if (!r.result) { fail(dbError("missing", "El registro ya no existe")); return; }
          const next = mutate({ ...r.result });
          const w = s.put(next); w.onsuccess = () => set(next);
        } catch (e) { fail(e); }
      };
    });
  },
  /** Un "manejo" cuyas escrituras solo se confirman si la generación sigue siendo `gen` (las lecturas no cambian) */
  scope(gen) {
    return {
      gen,
      get: (s, id) => DB.get(s, id),
      getAll: (s) => DB.getAll(s),
      getMeta: (k, f) => DB.getMeta(k, f),
      add: (s, o) => DB.add(s, o, { gen }),
      put: (s, o) => DB.put(s, o, { gen }),
      delete: (s, id) => DB.delete(s, id, { gen }),
      addMany: (s, os) => DB.addMany(s, os, { gen }),
      setMeta: (k, v) => DB.setMeta(k, v, { gen }),
    };
  },
  /**
   * Ejecuta una tarea automática (registrar domiciliados, capitalizar rendimientos…) coordinada con las restauraciones:
   *  1. espera, sin que se note, a que termine una restauración/recuperación de ESTA pestaña (si tarda demasiado, se omite y corre la próxima vez);
   *  2. lee la generación y le entrega a la tarea un manejo `g` cuyas escrituras comprueban la generación DENTRO de su transacción;
   *  3. si otra operación (esta u otra pestaña) cambió la generación a mitad de camino, la tarea se descarta y se repite desde cero
   *     con los datos nuevos: nunca se aplica un cálculo hecho con los datos anteriores sobre datos restaurados.
   */
  async guarded(fn, { tries = 3, waitMs = 25000, fallback } = {}) {
    for (let i = 0; i < tries; i++) {
      if (typeof Backup !== "undefined") {
        if (Backup.whenIdle && !(await Backup.whenIdle(waitMs))) return fallback;
        if (Backup.hasPending && Backup.hasPending()) return fallback; // restauración sin terminar: no se escribe nada automático encima
      }
      const gen = await DB.readGen();
      try { return await fn(DB.scope(gen)); } catch (e) { if (e && e.code === "stale") continue; if (e && e.code === "locked") return fallback; throw e; }
    }
    return fallback;
  },

  // ---------- Export / Import de respaldo ----------
  async exportAll() {
    // Una sola transacción de lectura: el archivo es una foto coherente aunque otra pestaña esté guardando
    const { accounts, categories, transactions, budgets, meta: metaRows, people, collections } = await DB.readAllStores();
    // Los adjuntos (blobs) se convierten a base64 para que quepan en JSON.
    const txSerializable = await Promise.all(
      transactions.map(async (t) => {
        if (t.attachment instanceof Blob) {
          const base64 = await blobToBase64(t.attachment);
          return { ...t, attachment: { __blob: true, mime: t.attachment.type, base64 } };
        }
        return t;
      })
    );
    return {
      exportedAt: new Date().toISOString(),
      version: DB_VERSION,
      accounts,
      categories,
      transactions: txSerializable,
      budgets,
      meta: metaRows,
      people,
      collections,
    };
  },

  /**
   * Borra TODOS los datos (incluye meta, para que las categorías predeterminadas se vuelvan a crear) y sube la generación
   * dentro de la misma transacción. `expectedGen` (opcional): si la generación ya no es esa, no borra nada (error.code "changed").
   */
  async clearAll({ expectedGen } = {}) {
    const db = await openDB();
    const t = db.transaction(DB_STORES, "readwrite");
    return new Promise((resolve, reject) => {
      let failure = null, next = null;
      const fail = (e) => { if (!failure) { failure = e; try { t.abort(); } catch (_) { /* ya abortada */ } } };
      t.oncomplete = () => resolve(next);
      t.onabort = () => reject(failure || t.error || new Error("abortado"));
      t.onerror = (ev) => fail((ev && ev.target && ev.target.error) || t.error);
      const mk = t.objectStore("meta").get(RESTORE_KEY);
      const g = t.objectStore("meta").get(GEN_KEY);
      g.onsuccess = () => {
        try {
          const cur = g.result ? g.result.value : null;
          if (mk.result) { fail(dbError("locked", "Hay una restauración sin terminar de comprobar: no se puede borrar hasta resolverla")); return; }
          if (expectedGen !== undefined && !genSame(cur, expectedGen)) { fail(dbError("changed", "Los datos cambiaron desde que se preparó el borrado")); return; }
          for (const name of DB_STORES) t.objectStore(name).clear();
          next = nextGenAfter(cur);
          t.objectStore("meta").put({ key: GEN_KEY, value: next });
        } catch (e) { fail(e); }
      };
    });
  },
  /** Lee los 7 almacenes en UNA sola transacción de lectura (foto coherente). Los adjuntos quedan como Blob. Sin la generación. */
  async readAllStores() {
    return (await DB.readSnapshot()).stores;
  },
  /** Igual que readAllStores, y además la generación leída en la MISMA transacción: { stores, gen } */
  async readSnapshot() {
    const db = await openDB();
    const t = db.transaction(DB_STORES, "readonly");
    const out = {};
    const reqs = DB_STORES.map((name) => {
      const r = t.objectStore(name).getAll();
      r.onsuccess = () => { out[name] = r.result; };
      return r;
    });
    return new Promise((resolve, reject) => {
      t.oncomplete = () => {
        const row = out.meta.find((r) => r.key === GEN_KEY);
        out.meta = out.meta.filter((r) => !isReservedMeta(r.key));
        resolve({ stores: out, gen: row ? row.value : null });
      };
      t.onabort = () => reject(t.error || new Error("No se pudieron leer los datos"));
      t.onerror = () => reject(t.error || (reqs.find((r) => r.error) || {}).error);
    });
  },

  /**
   * Escribe los 7 almacenes en UNA sola transacción. Si cualquier cosa falla (un registro inválido,
   * falta de espacio, un error de escritura, un contenido que no coincide) la transacción se ABORTA y los
   * datos anteriores quedan exactamente como estaban: el vaciado previo (replace) también se deshace.
   * `stores` = { accounts: [...], ... } con registros ya validados y adjuntos ya convertidos a Blob.
   *
   * Dentro de la MISMA transacción (sin esperas externas, para que IndexedDB no la cierre sola):
   *  1. Lee los datos actuales y comprueba, si se pidió:
   *       - expectedGen: que la generación siga siendo la que la operación leyó al empezar (fencing; error.code "changed");
   *       - expectedCurrent (compare-and-swap de contenido): que los datos sean los mismos que se respaldaron ("changed").
   *  2. Vacía y escribe. Los registros de meta con llave reservada ("__…") del respaldo se IGNORAN: la generación no se puede
   *     sobrescribir con un respaldo. Después sube la generación (nextGen, o la siguiente a la actual); nunca retrocede.
   *  3. verify (por defecto): vuelve a leer lo escrito y compara el CONTENIDO completo, registro por registro;
   *     si algo no coincide, aborta con error.code === "verify".
   * Resuelve con la nueva generación, solo en `oncomplete` (el navegador ya confirmó el commit).
   *
   * Garantía real: lo ESTRUCTURADO (registros y campos) es atómico y se verifica antes del commit. Los BYTES de las fotos
   * no se pueden leer de forma síncrona dentro de la transacción: aquí solo se comparan tipo y tamaño; la comprobación
   * de bytes ocurre DESPUÉS del commit (ver Backup, diario de restauración).
   */
  async writeStoresAtomic(stores, { replace = true, expectedCurrent = null, expectedGen, nextGen = null, verify = true, setMarker = null, allowMarker = null } = {}) {
    const clean = {};
    for (const name of DB_STORES) clean[name] = name === "meta" ? (stores.meta || []).filter((r) => !(r && isReservedMeta(r.key))) : (stores[name] || []);
    const expected = verify ? canonicalStores(clean) : null; // síncrono y ANTES de abrir la transacción
    const db = await openDB();
    return new Promise((resolve, reject) => {
      let t, result = null;
      try { t = db.transaction(DB_STORES, "readwrite"); } catch (e) { reject(e); return; }
      let failure = null;
      const fail = (err) => {
        if (failure) return;
        failure = err || new Error("Error al escribir");
        try { t.abort(); } catch (_) { /* ya estaba abortada */ }
      };
      t.oncomplete = () => resolve(result);
      t.onabort = () => reject(failure || t.error || new Error("La transacción se canceló"));
      t.onerror = (ev) => fail((ev && ev.target && ev.target.error) || t.error);

      // Lee los 7 almacenes dentro de esta transacción y entrega el resultado cuando todos respondieron
      const readAll = (done) => {
        const out = {};
        let pending = DB_STORES.length;
        for (const name of DB_STORES) {
          const r = t.objectStore(name).getAll();
          r.onsuccess = () => {
            out[name] = r.result;
            if (--pending === 0) { try { done(out); } catch (e) { fail(e); } }
          };
        }
      };
      const markerIn = (rows) => { const r = rows.meta.find((x) => x.key === RESTORE_KEY); return r ? r.value : null; };
      const genIn = (rows) => { const r = rows.meta.find((x) => x.key === GEN_KEY); return r ? r.value : null; };
      const writeAndVerify = (curGen) => {
        const next = nextGen || nextGenAfter(curGen);
        if (curGen && !(next.n > curGen.n)) { fail(dbError("generation", "La generación no puede retroceder")); return; }
        if (replace) for (const name of DB_STORES) t.objectStore(name).clear();
        for (const name of DB_STORES) {
          const store = t.objectStore(name);
          for (const rec of clean[name]) store.put(rec);
        }
        t.objectStore("meta").put({ key: GEN_KEY, value: next });
        // Con setMarker, el bloqueo nace en esta MISMA transacción que reemplaza los datos (no hay ventana sin protección).
        // Sin él (y con replace), el marcador anterior desaparece junto con todo lo demás: así la vuelta atrás lo retira atómicamente.
        if (setMarker) t.objectStore("meta").put({ key: RESTORE_KEY, value: { opId: setMarker, at: new Date().toISOString() } });
        result = next;
        if (!verify) return;
        readAll((after) => {
          const diff = diffCanonical(expected, canonicalStores(after), { subset: !replace });
          if (diff) { fail(dbError("verify", "El contenido guardado no coincide con el respaldo", diff)); return; }
          if (!genSame(genIn(after), next)) fail(dbError("verify", "La generación no se guardó bien", { store: "meta", kind: "different", key: GEN_KEY }));
        });
      };
      try {
        readAll((now) => {
          const curGen = genIn(now);
          const mk = markerIn(now);
          if (mk && !(allowMarker && mk.opId === allowMarker)) { fail(dbError("locked", "Hay una restauración sin terminar de comprobar", { store: "meta", kind: "locked", key: RESTORE_KEY })); return; }
          if (expectedGen !== undefined && !genSame(curGen, expectedGen)) { fail(dbError("changed", "Otra operación cambió los datos desde que se preparó esta", { store: "meta", kind: "generation", key: GEN_KEY })); return; }
          if (expectedCurrent) {
            const diff = diffCanonical(expectedCurrent, canonicalStores(now));
            if (diff) { fail(dbError("changed", "Los datos cambiaron desde que se respaldaron", diff)); return; }
          }
          writeAndVerify(curGen);
        });
      } catch (e) {
        fail(e); // p. ej. DataError por una llave inválida: se aborta TODO, incluido el vaciado
      }
    });
  },

  /** Restaura desde un respaldo JSON: valida todo ANTES de tocar la base y escribe de forma atómica. */
  async importAll(data, { replace = true } = {}) {
    if (typeof Backup === "undefined") throw new Error("La app se actualizó a medias: cierra y vuelve a abrir la app e inténtalo de nuevo.");
    const check = Backup.validate(data);
    if (!check.ok) throw new Error("Respaldo no válido: " + check.errors[0]);
    const stores = Backup.prepare(data);
    return DB.writeStoresAtomic(stores, { replace });
  },
};

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64, mime) {
  const bytes = atob(base64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type: mime });
}


// ---------- Comparación canónica de registros ----------
// Convierte un valor a un texto que NO depende del orden de las propiedades. Sirve para decidir si dos registros
// son idénticos (campos, valores, estructuras anidadas). Las propiedades `undefined` cuentan como ausentes.

function dbError(code, message, detail) {
  return Object.assign(new Error(message), { code, detail });
}

function canonicalValue(v, seen = []) {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "undefined") return "undefined";
  if (t === "number") return Object.is(v, -0) ? "n:-0" : "n:" + String(v);
  if (t === "string") return "s:" + JSON.stringify(v);
  if (t === "boolean") return "b:" + v;
  if (t === "bigint") return "i:" + v;
  if (t === "function" || t === "symbol") throw new Error("Hay un valor que no se puede guardar en la base de datos");
  if (seen.includes(v)) throw new Error("Hay una referencia circular en un registro");
  const tag = Object.prototype.toString.call(v); // por etiqueta, no instanceof: funciona entre ventanas/contextos
  if (tag === "[object Date]") return "d:" + String(v.getTime());
  // Blob/File: los bytes no se pueden leer de forma síncrona dentro de una transacción; se comparan tipo y tamaño
  if (tag === "[object Blob]") return "blob:" + v.size + ":" + JSON.stringify(v.type);
  if (tag === "[object File]") return "file:" + v.size + ":" + JSON.stringify(v.type) + ":" + JSON.stringify(v.name) + ":" + v.lastModified;
  const hex = (u8) => { let o = ""; for (let i = 0; i < u8.length; i++) o += (u8[i] < 16 ? "0" : "") + u8[i].toString(16); return o; };
  if (tag === "[object ArrayBuffer]") return "ab:" + v.byteLength + ":" + hex(new Uint8Array(v));
  if (ArrayBuffer.isView(v)) return "view:" + tag + ":" + v.byteLength + ":" + hex(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  const next = seen.concat([v]);
  if (Array.isArray(v)) return "[" + Array.from(v, (x) => canonicalValue(x, next)).join(",") + "]";
  if (tag === "[object Map]") return "map{" + Array.from(v, ([k, x]) => canonicalValue(k, next) + "=>" + canonicalValue(x, next)).join(",") + "}";
  if (tag === "[object Set]") return "set{" + Array.from(v, (x) => canonicalValue(x, next)).join(",") + "}";
  if (tag === "[object Object]") {
    return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalValue(v[k], next)).join(",") + "}";
  }
  return "x:" + tag + ":" + String(v);
}

/** Llave primaria de un registro: `key` en meta; `id` en los demás almacenes */
function recordKey(storeName, rec) {
  const k = storeName === "meta" ? rec && rec.key : rec && rec.id;
  if (k === undefined || k === null) throw new Error("Hay un registro sin identificador en " + storeName);
  return k;
}

/** { almacén: Map(llave → texto canónico) } para los 7 almacenes */
function canonicalStores(stores) {
  const out = {};
  for (const name of DB_STORES) {
    const m = new Map();
    for (const rec of stores[name] || []) {
      if (name === "meta" && rec && isReservedMeta(rec.key)) continue; // la generación no forma parte de los datos
      const k = recordKey(name, rec);
      if (m.has(k)) throw new Error("Hay un identificador repetido en " + name);
      m.set(k, canonicalValue(rec));
    }
    out[name] = m;
  }
  return out;
}

/**
 * Compara dos resultados de canonicalStores. Devuelve null si son idénticos o, si no, un resumen SIN datos
 * personales: { store, kind: "missing"|"extra"|"different", key }.  subset: `actual` puede tener más registros.
 */
function diffCanonical(expected, actual, { subset = false } = {}) {
  for (const name of DB_STORES) {
    const e = expected[name], a = actual[name];
    for (const [k, v] of e) {
      if (!a.has(k)) return { store: name, kind: "missing", key: k };
      if (a.get(k) !== v) return { store: name, kind: "different", key: k };
    }
    if (!subset) for (const k of a.keys()) if (!e.has(k)) return { store: name, kind: "extra", key: k };
  }
  return null;
}

DB.canonicalStores = canonicalStores;
DB.diffCanonical = diffCanonical;
DB.canonicalValue = canonicalValue;
DB.mergeRecord = mergeRecord;
DB.genSame = genSame;
DB.GEN_KEY = GEN_KEY;

window.DB = DB;


/**
 * Reembolsos ligados a un gasto: cada gasto trae `refundedCents` (lo que ya te devolvieron).
 * Es solo para calcular (no se guarda ni sale en los respaldos) y lo usa myShareCents.
 */
function attachRefunds(rows) {
  const refunded = new Map();
  for (const t of rows) {
    if (t.type === "income" && t.reimbursement && t.reimbursesTxId) {
      refunded.set(t.reimbursesTxId, (refunded.get(t.reimbursesTxId) || 0) + t.amountCents);
    }
  }
  for (const t of rows) {
    if (t.type !== "expense") continue;
    const r = Math.min(refunded.get(t.id) || 0, t.amountCents);
    Object.defineProperty(t, "refundedCents", { value: r, enumerable: false, writable: true, configurable: true });
  }
}
