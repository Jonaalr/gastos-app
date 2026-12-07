/**
 * Pruebas de la restauración segura de respaldos (js/db.js + js/backup.js).
 * Usan una base de datos IndexedDB simulada (fake-indexeddb) y SOLO datos inventados.
 *   Uso:  NODE_PATH=/ruta/a/node_modules node tests/backup.js
 * Es opcional: si falta fake-indexeddb se omite.
 */
let fdb;
try { fdb = require("fake-indexeddb"); } catch (e) { console.log("fake-indexeddb no está instalado: prueba omitida"); process.exit(0); }
const fs = require("fs"), path = require("path"), vm = require("vm");
const root = path.join(__dirname, "..");

// ---------- Entorno: carga db.js y backup.js tal cual, con una base nueva por prueba ----------
const CLOCK = { t: null }; // reloj simulado compartido (null = reloj real)
function newApp({ indexedDB } = {}) {
  const FileReaderShim = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((ab) => { this.result = `data:${blob.type};base64,${Buffer.from(ab).toString("base64")}`; this.onloadend(); }, (e) => this.onerror(e));
    }
  };
  const RealDate = Date;
  const FakeDate = class extends RealDate {
    constructor(...a) { if (a.length === 0 && CLOCK.t != null) super(CLOCK.t); else super(...a); }
    static now() { return CLOCK.t != null ? CLOCK.t : RealDate.now(); }
  };
  const ctx = {
    console, window: {}, navigator: {}, crypto: require('crypto').webcrypto, Blob, atob, btoa, FileReader: FileReaderShim, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, DOMException, Date: FakeDate,
    indexedDB: indexedDB || new fdb.IDBFactory(), IDBKeyRange: fdb.IDBKeyRange,
  };
  // Interfaz simulada para form-guard.js: avisos recogidos y respuesta de los cuadros de confirmación controlada por la prueba
  ctx.toasts = []; ctx.confirms = []; ctx.confirmAnswer = true;
  ctx.toast = (m, t) => { ctx.toasts.push(m); };
  ctx.confirm = (m) => { ctx.confirms.push(m); return ctx.confirmAnswer; };
  ctx.Money = { format: (c) => "$" + (c / 100).toFixed(2) };
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const f of ["js/db.js", "js/backup.js"]) {
    const src = fs.readFileSync(path.join(root, f), "utf8") + "\ntry{globalThis.DB=DB;globalThis.DB_STORES=DB_STORES;globalThis.DB_VERSION=DB_VERSION;globalThis.Backup=Backup;globalThis.BackupError=BackupError;}catch(e){}";
    vm.runInContext(src, ctx, { filename: f });
  }
  vm.runInContext(fs.readFileSync(path.join(root, "js/form-guard.js"), "utf8") + "\ntry{globalThis.FormGuard=FormGuard;}catch(e){}", ctx, { filename: "js/form-guard.js" });
  return ctx;
}

// ---------- Datos ficticios ----------
const b64 = (s) => Buffer.from(s).toString("base64");
function backupFixture() {
  return {
    exportedAt: "2026-01-15T10:00:00.000Z", version: 2,
    accounts: [
      { id: 1, name: "Cuenta Ejemplo", type: "debit", bank: "Banco Ejemplo", balanceCents: 150000, currency: "MXN", archived: false, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: 2, name: "Tarjeta Ejemplo", type: "credit", balanceCents: -30000, cutDay: 5, dueDay: 25, creditLimitCents: 500000, archived: false },
    ],
    categories: [{ id: 1, name: "Comida", kind: "expense", parentId: null, icon: "🍔", isDefault: true }, { id: 2, name: "Sueldo", kind: "income" }],
    transactions: [
      { id: 1, type: "expense", amountCents: 12000, accountId: 1, toAccountId: null, categoryId: 1, merchant: "Tienda Ejemplo", note: "", date: "2026-01-10", attachment: { __blob: true, mime: "image/png", base64: b64("foto-ficticia-1") } },
      { id: 2, type: "income", amountCents: 500000, accountId: 1, categoryId: 2, merchant: "Empresa Ejemplo", date: "2026-01-12", importKey: "k#1", cycleId: "c1" },
      { id: 3, type: "transfer", amountCents: 10000, accountId: 1, toAccountId: 2, categoryId: null, merchant: "", date: "2026-01-13" },
    ],
    budgets: [{ id: 1, categoryId: 1, monthKey: "2026-01", limitCents: 300000 }],
    meta: [{ key: "userName", value: "Usuario Ejemplo" }, { key: "lastBackupAt", value: "2026-01-14T00:00:00.000Z" }],
    people: [{ id: 1, name: "Persona A", createdAt: "2026-01-01T00:00:00.000Z" }],
    collections: [{ id: 1, personId: 1, amountCents: 5000, method: "transfer", date: "2026-01-13", accountId: 1, cycleId: "c1" }],
  };
}
const clone = (o) => JSON.parse(JSON.stringify(o));

/** Datos "actuales" del usuario (distintos al respaldo) para comprobar que no se pierden */
async function seedCurrent(ctx) {
  const png = new Blob([Buffer.from("foto-actual-ficticia")], { type: "image/png" });
  await ctx.DB.add("accounts", { name: "Cuenta Actual", type: "cash", balanceCents: 777, archived: false });
  await ctx.DB.add("accounts", { name: "Cuenta Actual 2", type: "debit", balanceCents: 888, archived: false });
  await ctx.DB.add("categories", { name: "Categoría Actual", kind: "expense" });
  await ctx.DB.add("transactions", { type: "expense", amountCents: 4321, accountId: 1, categoryId: 1, merchant: "Comercio Actual", date: "2026-02-01", attachment: png });
  await ctx.DB.add("transactions", { type: "expense", amountCents: 1111, accountId: 2, categoryId: 1, merchant: "Comercio Actual 2", date: "2026-02-02" });
  await ctx.DB.add("budgets", { categoryId: 1, monthKey: "2026-02", limitCents: 1000 });
  await ctx.DB.setMeta("userName", "Nombre Actual");
  await ctx.DB.setMeta("marcaActual", "x");
  await ctx.DB.add("people", { name: "Persona Actual" });
  await ctx.DB.add("collections", { personId: 1, amountCents: 99, date: "2026-02-03" });
}

/** Foto comparable de TODA la base (los Blob se comparan por sus bytes) */
async function dump(ctx) {
  const all = await ctx.DB.readAllStores();
  const out = {};
  for (const name of ctx.DB_STORES) {
    out[name] = await Promise.all(all[name].map(async (r) => {
      if (r && r.attachment instanceof Blob) return { ...r, attachment: { bytes: Buffer.from(await r.attachment.arrayBuffer()).toString("base64"), type: r.attachment.type } };
      return r;
    }));
    out[name].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return JSON.stringify(out);
}

// ---------- Mini corredor ----------
let ok = 0, bad = 0;
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
async function test(name, fn) {
  if (ONLY && !ONLY.test(name)) return;
  try { await fn(); ok++; console.log("  ✓", name); } catch (e) { bad++; console.log("  ✗", name, "\n     ", e && e.message); }
}
/** Parchea temporalmente un método (prototipo de fake-indexeddb o un objeto) y lo restaura siempre */
async function patched(obj, key, make, fn) {
  const orig = obj[key];
  obj[key] = make(orig);
  try { return await fn(); } finally { obj[key] = orig; }
}
const OS = fdb.IDBObjectStore.prototype;
function assert(cond, msg) { if (!cond) throw new Error(msg || "falló la comprobación"); }
const same = (a, b, msg) => assert(a === b, `${msg || "no coincide"}\n      esperado: ${String(b).slice(0, 200)}\n      obtenido: ${String(a).slice(0, 200)}`);
async function rejects(promise, code) {
  try { await promise; } catch (e) { if (code) assert(e.code === code, `se esperaba el código "${code}" y llegó "${e.code}": ${e.message}`); return e; }
  throw new Error("debía fallar y no falló");
}

// ---------- Respaldos inválidos: cada uno rompe UNA regla ----------
const INVALID = [
  ["no es un objeto (arreglo)", () => []],
  ["es null", () => null],
  ["es texto", () => "hola"],
  ["versión más nueva que la app", (b) => { b.version = 99; return b; }],
  ["versión no entera", (b) => { b.version = "2"; return b; }],
  ["falta la lista de cuentas", (b) => { delete b.accounts; return b; }],
  ["falta la lista de movimientos", (b) => { delete b.transactions; return b; }],
  ["movimientos no es una lista", (b) => { b.transactions = {}; return b; }],
  ["falta la lista de personas en v2", (b) => { delete b.people; return b; }],
  ["cuenta con tipo desconocido", (b) => { b.accounts[0].type = "magia"; return b; }],
  ["cuenta sin nombre", (b) => { b.accounts[0].name = " "; return b; }],
  ["saldo no entero", (b) => { b.accounts[0].balanceCents = 10.5; return b; }],
  ["id repetido", (b) => { b.accounts[1].id = 1; return b; }],
  ["id de texto", (b) => { b.transactions[0].id = "1"; return b; }],
  ["id cero o negativo", (b) => { b.transactions[0].id = 0; return b; }],
  ["registro que no es objeto", (b) => { b.transactions[1] = 5; return b; }],
  ["movimiento con tipo inválido", (b) => { b.transactions[0].type = "regalo"; return b; }],
  ["monto con decimales", (b) => { b.transactions[0].amountCents = 120.5; return b; }],
  ["monto como texto", (b) => { b.transactions[0].amountCents = "12000"; return b; }],
  ["fecha imposible", (b) => { b.transactions[0].date = "2026-02-30"; return b; }],
  ["fecha con formato libre", (b) => { b.transactions[0].date = "10/01/2026"; return b; }],
  ["transferencia sin cuenta destino", (b) => { b.transactions[2].toAccountId = null; return b; }],
  ["adjunto con base64 dañado", (b) => { b.transactions[0].attachment.base64 = "esto no es base64!!"; return b; }],
  ["adjunto con formato raro", (b) => { b.transactions[0].attachment = { foo: 1 }; return b; }],
  ["presupuesto con mes inválido", (b) => { b.budgets[0].monthKey = "2026-13"; return b; }],
  ["ajuste sin key", (b) => { b.meta[0] = { value: 1 }; return b; }],
  ["ajuste repetido", (b) => { b.meta[1].key = "userName"; return b; }],
  ["persona sin nombre", (b) => { b.people[0].name = ""; return b; }],
  ["cobro sin persona", (b) => { delete b.collections[0].personId; return b; }],
];

(async () => {
  console.log("Validación del respaldo");
  await test("un respaldo correcto pasa sin errores", async () => {
    const { Backup } = newApp();
    const v = Backup.validate(backupFixture());
    assert(v.ok, v.errors.join(" | "));
    same(v.counts.transactions, 3);
    same(v.warnings.length, 0, "no debía haber avisos");
  });
  await test("un respaldo v1 (sin personas ni cobros) sigue siendo válido", async () => {
    const { Backup } = newApp();
    const b = backupFixture(); b.version = 1; delete b.people; delete b.collections;
    assert(Backup.validate(b).ok);
  });
  await test("campos nuevos que agrega la app (importKey, cycleId…) no se rechazan", async () => {
    const { Backup } = newApp();
    const b = backupFixture(); b.transactions[0].campoFuturo = { a: 1 };
    assert(Backup.validate(b).ok);
  });
  await test("sin versión: válido pero con aviso", async () => {
    const { Backup } = newApp();
    const b = backupFixture(); delete b.version;
    const v = Backup.validate(b);
    assert(v.ok && v.warnings.length >= 1);
  });
  await test("categorías inexistentes: sin aviso; cuenta inexistente: error (ver pruebas [C2.2])", async () => {
    const { Backup } = newApp();
    const b = backupFixture(); b.transactions[1].categoryId = 88;
    const v = Backup.validate(b);
    assert(v.ok && v.warnings.length === 0, JSON.stringify(v));
    const b2 = backupFixture(); b2.transactions[0].accountId = 77;
    assert(!Backup.validate(b2).ok);
  });
  await test("respaldo sin cuentas ni movimientos: aviso de que la app quedaría vacía", async () => {
    const { Backup } = newApp();
    const b = backupFixture(); b.accounts = []; b.transactions = [];
    const v = Backup.validate(b);
    assert(v.ok && v.warnings.some((w) => /vacía/.test(w)));
  });
  for (const [name, mutate] of INVALID) {
    await test(`rechaza: ${name}`, async () => {
      const { Backup } = newApp();
      const v = Backup.validate(mutate(backupFixture()));
      assert(!v.ok && v.errors.length > 0, "debía rechazarlo");
      assert(v.errors.every((e) => typeof e === "string" && e.length > 10), "mensajes poco claros");
    });
  }
  await test("parseFile: vacío, JSON roto y BOM", async () => {
    const { Backup } = newApp();
    await rejects(Promise.resolve().then(() => Backup.parseFile("")), "parse");
    await rejects(Promise.resolve().then(() => Backup.parseFile("{no es json")), "parse");
    assert(Backup.parseFile("﻿" + JSON.stringify({ a: 1 })).a === 1);
  });

  console.log("\nUn respaldo inválido NUNCA destruye los datos existentes");
  for (const [name, mutate] of INVALID) {
    await test(`restore() con respaldo inválido (${name}) deja todo igual y sin copias`, async () => {
      const app = newApp();
      await seedCurrent(app);
      const before = await dump(app);
      const e = await rejects(app.Backup.restore(mutate(backupFixture())), "invalid");
      assert(e.dataIntact === true && e.errors.length > 0);
      same(await dump(app), before, "los datos cambiaron");
      same((await app.Backup.listSafetyCopies()).length, 0, "no debía crear copia para un respaldo inválido");
    });
  }
  await test("importAll() directo con respaldo inválido tampoco toca nada", async () => {
    for (const [, mutate] of INVALID.slice(3)) {
      const app = newApp();
      await seedCurrent(app);
      const before = await dump(app);
      await rejects(app.DB.importAll(mutate(backupFixture())));
      same(await dump(app), before);
    }
  });

  console.log("\nAtomicidad de la escritura (aunque el respaldo pase la validación)");
  const poisoned = () => {
    const s = {}; for (const n of ["accounts", "categories", "transactions", "budgets", "meta", "people", "collections"]) s[n] = [];
    s.accounts = [{ id: 1, name: "Cuenta Ejemplo", type: "debit", balanceCents: 1 }];
    s.transactions = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, type: "expense", amountCents: 1, accountId: 1, date: "2026-01-01" }));
    s.transactions.push({ id: { roto: true }, type: "expense" }); // llave inválida: put() lanza DataError al FINAL
    return s;
  };
  // Escritura CRUDA en la base principal (IGNORA el bloqueo y la generación): solo para fabricar daños que la app no permite
  const rawMainPut = async (app, store, obj) => {
    const db = await new Promise((res, rej) => { const r = app.indexedDB.open("gastos_app_db"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    try { await new Promise((res, rej) => { const t = db.transaction(store, "readwrite"); t.objectStore(store).put(obj); t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); } finally { db.close(); }
  };
  await test("CONTROL: el importAll anterior SÍ perdía los datos con un registro inválido", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const db = await new Promise((res, rej) => { const r = app.indexedDB.open("gastos_app_db"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    // Copia fiel de la lógica anterior: clear() + put() en la misma transacción, sin abortar si put() lanza
    const t = db.transaction(app.DB_STORES, "readwrite");
    for (const n of app.DB_STORES) t.objectStore(n).clear();
    let threw = false;
    try { for (const r of poisoned().transactions) t.objectStore("transactions").put(r); } catch (e) { threw = true; }
    await new Promise((res) => { t.oncomplete = res; t.onabort = res; });
    assert(threw, "el registro roto debía lanzar");
    assert((await dump(app)) !== before, "el método anterior debía haber perdido datos (si no, esta prueba no detecta el fallo)");
    assert((await app.DB.getAll("accounts")).length === 0, "las cuentas debían haberse borrado con el método anterior");
  });
  await test("writeStoresAtomic: un registro inválido al final aborta TODO y los datos quedan intactos", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    await rejects(app.DB.writeStoresAtomic(poisoned(), { replace: true }));
    same(await dump(app), before);
  });
  await test("writeStoresAtomic: un registro inválido al principio también", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const s = poisoned(); s.accounts.unshift({ id: { x: 1 }, name: "x" });
    await rejects(app.DB.writeStoresAtomic(s, { replace: true }));
    same(await dump(app), before);
  });
  await test("writeStoresAtomic: un error de escritura (cuota) a la mitad aborta todo", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const s = poisoned(); s.transactions.pop();
    // Un objeto con getter que lanza simula un fallo de escritura/cuota a mitad de la operación
    s.transactions[25] = { id: 26, get type() { throw new Error("DOMException: QuotaExceededError (simulado)"); } };
    await rejects(app.DB.writeStoresAtomic(s, { replace: true }));
    same(await dump(app), before);
  });
  await test("writeStoresAtomic: un respaldo bueno se escribe completo", async () => {
    const app = newApp();
    await seedCurrent(app);
    const stores = app.Backup.prepare(backupFixture());
    await app.DB.writeStoresAtomic(stores, { replace: true });
    same((await app.DB.getAll("transactions")).length, 3);
    same((await app.DB.getAll("accounts")).length, 2);
  });

  console.log("\nRestauración completa con copia de seguridad");
  await test("restore() reemplaza los datos, conserva ids y fotos, y guarda la copia previa", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const res = await app.Backup.restore(backupFixture());
    same(res.counts.transactions, 3);
    assert(res.safetyCopy && res.safetyCopy.id, "debía crear copia");
    const tx = await app.DB.getAll("transactions");
    same(tx.map((t) => t.id).sort().join(), "1,2,3");
    assert(tx.find((t) => t.id === 1).attachment instanceof Blob, "la foto debía volver como Blob");
    same(Buffer.from(await tx.find((t) => t.id === 1).attachment.arrayBuffer()).toString(), "foto-ficticia-1");
    same(await app.DB.getMeta("userName"), "Usuario Ejemplo");
    same(await app.DB.getMeta("marcaActual"), null, "el ajuste anterior debía desaparecer (reemplazo total)");
    // La copia previa contiene EXACTAMENTE lo que había antes
    const copy = await app.Backup._getSafetyCopy(res.safetyCopy.id);
    same(copy.counts.transactions, 2);
    const t2 = Object.fromEntries(app.DB_STORES.map((n) => [n, copy.data[n]]));
    same(t2.accounts.length, 2); same(t2.people.length, 1);
    assert(before.length > 0);
  });
  await test("el avance se informa paso a paso", async () => {
    const app = newApp(); await seedCurrent(app);
    const msgs = [];
    await app.Backup.restore(backupFixture(), { onStatus: (m) => msgs.push(m) });
    assert(msgs.length >= 4 && msgs.every((m) => m.length > 5), msgs.join(" | "));
  });
  await test("con la base vacía no hace falta copia y la restauración funciona", async () => {
    const app = newApp();
    const res = await app.Backup.restore(backupFixture());
    same(res.safetyCopy, null);
    same((await app.DB.getAll("accounts")).length, 2);
  });
  await test("si NO se puede guardar la copia, no se importa nada", async () => {
    const real = new fdb.IDBFactory();
    const blocking = { open: (name, v) => { if (name === "gastos_app_safety_db") throw new Error("sin espacio (simulado)"); return real.open(name, v); }, deleteDatabase: (n) => real.deleteDatabase(n) };
    const app = newApp({ indexedDB: blocking });
    await seedCurrent(app);
    const before = await dump(app);
    const e = await rejects(app.Backup.restore(backupFixture()), "safety");
    assert(e.dataIntact === true);
    same(await dump(app), before);
  });
  await test("si falla la escritura después de la copia: datos intactos y copia disponible", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    app.Backup.prepare = () => poisoned(); // pasa la validación, pero la escritura falla
    const e = await rejects(app.Backup.restore(backupFixture()), "write");
    assert(e.dataIntact === true);
    same(await dump(app), before);
    same((await app.Backup.listSafetyCopies()).length, 1);
  });
  console.log("\nRecuperación desde la copia automática");
  await test("recoverSafetyCopy devuelve exactamente los datos de antes (con fotos)", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const res = await app.Backup.restore(backupFixture());
    assert((await dump(app)) !== before);
    await app.Backup.recoverSafetyCopy(res.safetyCopy.id);
    same(await dump(app), before);
  });
  await test("recuperar también deja una copia de lo que había (se puede deshacer)", async () => {
    const app = newApp();
    await seedCurrent(app);
    const first = await app.Backup.restore(backupFixture());
    const afterRestore = await dump(app);
    await app.Backup.recoverSafetyCopy(first.safetyCopy.id);
    const copies = await app.Backup.listSafetyCopies();
    const latest = copies[0];
    assert(/recuperar/i.test(latest.reason), latest.reason);
    await app.Backup.recoverSafetyCopy(latest.id);
    same(await dump(app), afterRestore);
  });
  await test("copias recientes: se conservan todas hasta el límite y nunca se pierde la última", async () => {
    const app = newApp();
    await seedCurrent(app);
    for (let i = 0; i < 4; i++) { const b = backupFixture(); b.meta.push({ key: "n", value: i }); await app.Backup.restore(b); }
    same((await app.Backup.listSafetyCopies()).length, 4, "ninguna copia reciente debía podarse");
  });
  await test("recuperar una copia que no existe falla sin tocar nada", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    await rejects(app.Backup.recoverSafetyCopy(9999), "missing");
    same(await dump(app), before);
  });
  await test("la copia descargable se puede volver a importar y da lo mismo", async () => {
    const app = newApp();
    await seedCurrent(app);
    const before = await dump(app);
    const res = await app.Backup.restore(backupFixture());
    const json = await app.Backup.safetyCopyToJSON(res.safetyCopy.id);
    const text = JSON.stringify(json);
    assert(app.Backup.validate(app.Backup.parseFile(text)).ok, "la copia descargada no pasa la validación");
    await app.Backup.restore(app.Backup.parseFile(text));
    same(await dump(app), before);
  });
  await test("exportar → importar en otra base reproduce los datos (ida y vuelta)", async () => {
    const a = newApp(); await seedCurrent(a);
    const exported = JSON.parse(JSON.stringify(await a.DB.exportAll()));
    const b = newApp();
    await b.Backup.restore(exported);
    same(await dump(b), await dump(a));
  });
  await test("una restauración grande (3000 movimientos) es atómica y completa", async () => {
    const app = newApp(); await seedCurrent(app);
    const b = backupFixture();
    b.transactions = Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, type: "expense", amountCents: 100 + i, accountId: 1, categoryId: 1, date: "2026-01-10", merchant: "Comercio " + i }));
    await app.Backup.restore(b);
    same((await app.DB.getAll("transactions")).length, 3000);
  });


  // =====================================================================================
  console.log("\n[C2.2] Integridad real del contenido (verificación dentro de la transacción)");
  /** Simula un almacenamiento defectuoso: altera lo que se guarda en `transactions` sin cambiar cuántos registros hay */
  const corruptTx = (mutate, targetId = 2) => (orig) => function (value, ...rest) {
    if (this.name === "transactions" && value && value.id === targetId) value = mutate({ ...value });
    return orig.call(this, value, ...rest);
  };
  await test("[C2.2] mismo número de registros pero contenido alterado: se aborta y los datos quedan intactos", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const e = await patched(OS, "put", corruptTx((v) => ({ ...v, amountCents: v.amountCents + 1 })), () => rejects(app.Backup.restore(backupFixture()), "verify"));
    assert(e.dataIntact === true, "debía declarar los datos intactos");
    same(await dump(app), before, "los datos cambiaron");
  });
  await test("[C2.2] alteración en un campo anidado de otro almacén también se detecta", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const nested = (orig) => function (value, ...rest) {
      if (this.name === "meta" && value && value.key === "userName") value = { ...value, value: value.value + "!" };
      return orig.call(this, value, ...rest);
    };
    await patched(OS, "put", nested, () => rejects(app.Backup.restore(backupFixture()), "verify"));
    same(await dump(app), before);
  });
  await test("[C2.2] una foto con distinto tamaño se detecta antes del commit y se cancela todo", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const swap = corruptTx((v) => ({ ...v, attachment: new Blob([Buffer.from("otra-cosa-mas-larga-que-la-foto")], { type: "image/png" }) }), 1);
    await patched(OS, "put", swap, () => rejects(app.Backup.restore(backupFixture()), "verify"));
    same(await dump(app), before);
  });
  await test("[C2.2] la escritura directa (DB.writeStoresAtomic) también aborta si lo leído no coincide", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const stores = app.Backup.prepare(backupFixture());
    await patched(OS, "put", corruptTx((v) => ({ ...v, merchant: "otro" })), () => rejects(app.DB.writeStoresAtomic(stores, { replace: true })));
    same(await dump(app), before);
  });
  await test("[C2.2] no hay rollback posterior al commit: lo que otra función guarde después se conserva", async () => {
    const app = newApp(); await seedCurrent(app);
    let extraId = null;
    const realCheck = app.Backup._checkPhotos.bind(app.Backup);
    app.Backup._checkPhotos = async (...a) => { // comprobación de fotos DESPUÉS del commit: otra función escribe justo antes
      try { extraId = await app.DB.add("transactions", { type: "expense", amountCents: 5, accountId: 1, date: "2026-03-01", merchant: "Escrito justo después" }); } catch (e) { extraId = e.code; }
      return realCheck(...a);
    };
    const res = await app.Backup.restore(backupFixture());
    same(res.status, "verified");
    assert(res.counts.transactions === 3);
    same(extraId, "locked", "[C2.5] durante la verificación el bloqueo rechaza la escritura (ya no puede perderse por una vuelta atrás)");
    same((await app.DB.getAll("transactions")).length, 3);
    same(await app.DB.readRestoreMarker(), null, "al verificar, el bloqueo se retira");
    await app.DB.add("transactions", { type: "expense", amountCents: 5, accountId: 1, date: "2026-03-01", merchant: "Después" }); // y ya se puede guardar
  });

  console.log("\n[C2.2] Operaciones simultáneas y entre pestañas");
  await test("[C2.2] dos restauraciones simultáneas: una gana y la otra se rechaza (nadie informa éxito falso)", async () => {
    const app = newApp(); await seedCurrent(app);
    const r = await Promise.allSettled([app.Backup.restore(backupFixture()), app.Backup.restore({ ...backupFixture(), meta: [{ key: "userName", value: "OTRO" }] })]);
    const okN = r.filter((x) => x.status === "fulfilled").length;
    same(okN, 1, "debía haber exactamente un éxito");
    const rej = r.find((x) => x.status === "rejected").reason;
    same(rej.code, "busy");
    const winner = r[0].status === "fulfilled" ? "Usuario Ejemplo" : "OTRO";
    same(await app.DB.getMeta("userName"), winner, "el estado final no es el del que informó éxito");
    same((await app.Backup.listSafetyCopies()).length, 1, "solo el ganador crea copia");
  });
  await test("[C2.2] isBusy() refleja la operación en curso y el rechazo distingue la misma pestaña de otra pestaña", async () => {
    const shared = new fdb.IDBFactory();
    const a = newApp({ indexedDB: shared }), b = newApp({ indexedDB: shared });
    await seedCurrent(a);
    let release; const gate = new Promise((r) => { release = r; });
    const real = a.Backup.createSafetyCopy.bind(a.Backup);
    a.Backup.createSafetyCopy = async (...x) => { const out = await real(...x); await gate; return out; };
    const changes = []; a.Backup.onBusyChange((v) => changes.push(v));
    same(a.Backup.isBusy(), false);
    const pa = a.Backup.restore(backupFixture());
    await new Promise((r) => setTimeout(r, 30));
    same(a.Backup.isBusy(), true, "debía indicar que hay una operación en curso");
    const sameTab = await rejects(a.Backup.restore(backupFixture()), "busy");
    assert(/operación de respaldo en curso/i.test(sameTab.message), sameTab.message);
    const otherTab = await rejects(b.Backup.restore(backupFixture()), "busy");
    assert(/otra pestaña/i.test(otherTab.message), otherTab.message);
    release(); await pa;
    same(a.Backup.isBusy(), false);
    same(JSON.stringify(changes), "[true,false]", "la interfaz debía enterarse de cuándo empieza y termina");
  });
  await test("[C2.2] dos recuperaciones simultáneas: una gana y la otra se rechaza", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.Backup.restore(backupFixture());
    const [c1] = await app.Backup.listSafetyCopies();
    const r = await Promise.allSettled([app.Backup.recoverSafetyCopy(c1.id), app.Backup.recoverSafetyCopy(c1.id)]);
    same(r.filter((x) => x.status === "fulfilled").length, 1);
    same(r.find((x) => x.status === "rejected").reason.code, "busy");
    same(await app.DB.getMeta("userName"), "Nombre Actual");
  });
  await test("[C2.2] dos pestañas: la segunda espera (busy) mientras la primera restaura, y después puede hacerlo", async () => {
    const shared = new fdb.IDBFactory();
    const a = newApp({ indexedDB: shared }), b = newApp({ indexedDB: shared });
    await seedCurrent(a);
    let release; const gate = new Promise((r) => { release = r; });
    const realCopy = a.Backup.createSafetyCopy.bind(a.Backup);
    a.Backup.createSafetyCopy = async (...args) => { const out = await realCopy(...args); await gate; return out; };
    const pa = a.Backup.restore(backupFixture());
    await new Promise((r) => setTimeout(r, 50));
    const before = await dump(b);
    await rejects(b.Backup.restore({ ...backupFixture(), meta: [{ key: "userName", value: "PESTAÑA B" }] }), "busy");
    same(await dump(b), before, "la pestaña B no debía tocar nada");
    release();
    await pa;
    same(await a.DB.getMeta("userName"), "Usuario Ejemplo");
    await b.Backup.restore({ ...backupFixture(), meta: [{ key: "userName", value: "PESTAÑA B" }] });
    same(await a.DB.getMeta("userName"), "PESTAÑA B");
  });
  await test("[C2.2] si una pestaña muere sin soltar el candado, caduca y se puede volver a restaurar", async () => {
    const shared = new fdb.IDBFactory();
    const a = newApp({ indexedDB: shared }), b = newApp({ indexedDB: shared });
    await seedCurrent(a);
    CLOCK.t = Date.parse("2026-06-01T12:00:00Z");
    try {
      await a.Backup._lease("acquire", "pestana-muerta", "restore"); // quedó tomado y nunca se soltó
      await rejects(b.Backup.restore(backupFixture()), "busy");
      CLOCK.t += 60 * 1000; // pasa más que la vigencia del candado
      await b.Backup.restore(backupFixture());
      same(await b.DB.getMeta("userName"), "Usuario Ejemplo");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.2] si otra función escribe mientras se prepara la restauración, se aborta y se pide reintentar", async () => {
    const app = newApp(); await seedCurrent(app);
    const real = app.Backup.createSafetyCopy.bind(app.Backup);
    let added = null;
    app.Backup.createSafetyCopy = async (...a) => { const out = await real(...a); added = await app.DB.add("transactions", { type: "expense", amountCents: 7, accountId: 1, date: "2026-03-02", merchant: "Domiciliado automático" }); return out; };
    const before = JSON.stringify((await app.DB.getAll("transactions")).map((t) => t.id));
    const e = await rejects(app.Backup.restore(backupFixture()), "changed");
    assert(e.dataIntact === true && /vuelve a intentar/i.test(e.message), e.message);
    const after = (await app.DB.getAll("transactions")).map((t) => t.id);
    assert(after.includes(added), "el registro nuevo debía seguir existiendo");
    same(after.length, JSON.parse(before).length + 1);
    app.Backup.createSafetyCopy = real; // reintento
    const res = await app.Backup.restore(backupFixture());
    same(res.counts.transactions, 3);
    const copy = await app.Backup._getSafetyCopy(res.safetyCopy.id);
    assert(copy.data.transactions.some((t) => t.id === added), "la copia del reintento debía incluir el registro nuevo");
  });

  console.log("\n[C2.2] Copias: orden, poda y recuperación");
  const POLICY = (app) => app.Backup.policy || { keep: 3, hardCap: 3, minAgeDays: 0 };
  await test("[C2.2] reloj atrasado: la copia nueva nunca se poda y su id existe", async () => {
    const app = newApp(); await seedCurrent(app);
    CLOCK.t = Date.parse("2026-06-01T00:00:00Z");
    try {
      for (let i = 0; i < POLICY(app).keep; i++) { CLOCK.t += 60000; await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] }); }
      CLOCK.t = Date.parse("2026-01-01T00:00:00Z"); // reloj muy atrasado
      const res = await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: "nueva" }] });
      const ids = (await app.Backup.listSafetyCopies()).map((c) => c.id);
      assert(ids.includes(res.safetyCopy.id), `la copia recién creada (${res.safetyCopy.id}) no está en la lista: ${ids}`);
      same(ids[0], res.safetyCopy.id, "la más reciente debía ir primero (por id)");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.2] recuperar la copia más antigua con el límite lleno: la copia elegida sigue disponible", async () => {
    const app = newApp(); await seedCurrent(app);
    for (let i = 0; i < POLICY(app).keep; i++) await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] });
    const copies = await app.Backup.listSafetyCopies();
    const oldest = copies[copies.length - 1];
    await app.Backup.recoverSafetyCopy(oldest.id);
    assert((await app.Backup.listSafetyCopies()).some((c) => c.id === oldest.id), "la copia elegida desapareció");
  });
  await test("[C2.2] error durante la recuperación: la copia elegida sigue disponible y se puede reintentar", async () => {
    const app = newApp(); await seedCurrent(app);
    for (let i = 0; i < POLICY(app).keep; i++) await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] });
    const copies = await app.Backup.listSafetyCopies();
    const oldest = copies[copies.length - 1];
    const stateBefore = await dump(app);
    const orig = app.DB.writeStoresAtomic.bind(app.DB);
    app.DB.writeStoresAtomic = () => Promise.reject(new Error("fallo simulado"));
    const e = await rejects(app.Backup.recoverSafetyCopy(oldest.id), "write");
    assert(e.dataIntact === true);
    same(await dump(app), stateBefore, "los datos cambiaron");
    assert((await app.Backup.listSafetyCopies()).some((c) => c.id === oldest.id), "la copia elegida se perdió tras el fallo");
    app.DB.writeStoresAtomic = orig;
    await app.Backup.recoverSafetyCopy(oldest.id); // reintento
    same(await app.DB.getMeta("n"), null, "tras reintentar debía tener los datos de la copia más antigua (sin el ajuste n)");
    same(await app.DB.getMeta("userName"), "Nombre Actual");
  });

  console.log("\n[C2.2] Validación acorde a la app real");
  await test("[C2.2] respaldo legítimo con categorías eliminadas antes: sin avisos y se restaura", async () => {
    const app = newApp();
    const b = backupFixture();
    b.transactions[0].categoryId = 99;          // categoría borrada: la app lo permite (categories.js)
    b.budgets[0].categoryId = 99;
    b.categories[0].parentId = 77;              // padre borrado
    const v = app.Backup.validate(b);
    assert(v.ok, v.errors.join(" | "));
    same(v.warnings.length, 0, "no debía avisar: " + v.warnings.join(" | "));
    await app.Backup.restore(b);
    same((await app.DB.getAll("transactions")).length, 3);
  });
  await test("[C2.2] cuenta o persona huérfana (imposible por el flujo normal) se rechaza con mensaje claro", async () => {
    const { Backup } = newApp();
    const b1 = backupFixture(); b1.transactions[0].accountId = 77;
    const v1 = Backup.validate(b1); assert(!v1.ok && /cuenta/i.test(v1.errors.join(" ")), v1.errors.join(" | "));
    const b2 = backupFixture(); b2.transactions[2].toAccountId = 88;
    assert(!Backup.validate(b2).ok);
    const b3 = backupFixture(); b3.collections[0].personId = 55;
    const v3 = Backup.validate(b3); assert(!v3.ok && /persona/i.test(v3.errors.join(" ")), v3.errors.join(" | "));
  });


  // =====================================================================================
  const rawCounts = async (app) => { // contenido real de la base de copias: { snapshots, copies, locks }
    const db = await new Promise((res, rej) => { const r = app.indexedDB.open("gastos_app_safety_db"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    try {
      const out = {};
      for (const n of ["snapshots", "copies", "locks"]) out[n] = await new Promise((res) => { const q = db.transaction(n).objectStore(n).count(); q.onsuccess = () => res(q.result); });
      return out;
    } finally { db.close(); }
  };
  const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

  console.log("\n[C2.2] Copias: poda, errores y recuperación (más escenarios)");
  await test("[C2.2] recuperar la copia más antigua cuando existen tres devuelve exactamente los datos originales", async () => {
    const app = newApp(); await seedCurrent(app);
    const original = await dump(app);
    for (let i = 0; i < 3; i++) await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] });
    const copies = await app.Backup.listSafetyCopies();
    same(copies.length, 3);
    const oldest = copies[copies.length - 1];
    await app.Backup.recoverSafetyCopy(oldest.id);
    same(await dump(app), original, "los datos recuperados no son los originales");
    assert((await app.Backup.listSafetyCopies()).some((c) => c.id === oldest.id), "la copia elegida debía seguir disponible");
  });
  await test("[C2.2] error de verificación durante la recuperación: datos intactos y la copia elegida sigue disponible", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.Backup.restore(backupFixture());
    const [c] = await app.Backup.listSafetyCopies();
    const before = await dump(app);
    await patched(OS, "put", corruptTx((v) => ({ ...v, amountCents: v.amountCents + 1 }), 1), async () => {
      // los datos de la copia (seedCurrent) no traen id 2; se corrompe el id 1
      const e = await rejects(app.Backup.recoverSafetyCopy(c.id), "verify"); assert(e.dataIntact);
    });
    same(await dump(app), before);
    assert((await app.Backup.listSafetyCopies()).some((x) => x.id === c.id));
    await app.Backup.recoverSafetyCopy(c.id); // reintento sin fallo
  });
  await test("[C2.2] error durante la poda: la restauración sigue y ninguna copia (nueva ni anteriores) se pierde", async () => {
    const app = newApp(); await seedCurrent(app);
    CLOCK.t = Date.parse("2026-06-01T00:00:00Z");
    try {
      for (let i = 0; i < 6; i++) { CLOCK.t += 1000; await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] }); }
      CLOCK.t += 30 * 86400000; // pasan 30 días: las copias fuera del límite ya son podables
      const idsBefore = (await app.Backup.listSafetyCopies()).map((c) => c.id);
      const realDel = app.Backup._deleteCopy.bind(app.Backup);
      app.Backup._deleteCopy = async () => { throw new Error("fallo de poda simulado"); };
      const res = await quiet(() => app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: "poda" }] }));
      const idsAfter = (await app.Backup.listSafetyCopies()).map((c) => c.id);
      assert(idsAfter.includes(res.safetyCopy.id), "la copia nueva debía existir");
      assert(idsBefore.every((i) => idsAfter.includes(i)), "ninguna copia anterior debía perderse por el fallo de poda");
      app.Backup._deleteCopy = realDel;
      await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: "otra" }] }); // ahora sí poda
      assert((await app.Backup.listSafetyCopies()).length < idsAfter.length + 1, "con la poda funcionando debía borrar las viejas");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.2] política: las copias de menos de 14 días no se borran aunque pasen del límite (hasta el tope)", async () => {
    const app = newApp(); await seedCurrent(app);
    const P = app.Backup.policy;
    for (let i = 0; i < P.keep + 3; i++) await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] });
    same((await app.Backup.listSafetyCopies()).length, P.keep + 3, "las recientes debían conservarse todas");
    for (let i = 0; i < P.hardCap; i++) await app.Backup.restore({ ...backupFixture(), meta: [{ key: "m", value: i }] });
    const ids = (await app.Backup.listSafetyCopies()).map((c) => c.id);
    assert(ids.length <= P.hardCap, "no debía pasar del tope: " + ids.length);
    same(ids[0], Math.max(...ids), "la más reciente debía ir primero");
  });
  await test("[C2.2] política: pasadas 2 semanas se podan las que sobran, sin tocar la nueva ni las más recientes", async () => {
    const app = newApp(); await seedCurrent(app);
    const P = app.Backup.policy;
    CLOCK.t = Date.parse("2026-06-01T00:00:00Z");
    try {
      for (let i = 0; i < P.keep + 3; i++) { CLOCK.t += 1000; await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] }); }
      CLOCK.t += 20 * 86400000;
      const res = await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: "x" }] });
      const ids = (await app.Backup.listSafetyCopies()).map((c) => c.id);
      same(ids.length, P.keep, "debían quedar solo las " + P.keep + " más recientes");
      assert(ids.includes(res.safetyCopy.id));
    } finally { CLOCK.t = null; }
  });
  await test("[C2.2] la copia que se está recuperando está protegida de la poda aunque sea vieja", async () => {
    const app = newApp(); await seedCurrent(app);
    const P = app.Backup.policy;
    CLOCK.t = Date.parse("2026-06-01T00:00:00Z");
    try {
      for (let i = 0; i < P.keep + 2; i++) { CLOCK.t += 1000; await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: i }] }); }
      const oldest = (await app.Backup.listSafetyCopies()).pop();
      CLOCK.t += 40 * 86400000; // todas son viejas
      await app.Backup.recoverSafetyCopy(oldest.id);
      assert((await app.Backup.listSafetyCopies()).some((c) => c.id === oldest.id), "la copia elegida fue podada");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.2] copia completa: los 7 almacenes y las fotos, con contenido idéntico", async () => {
    const app = newApp(); await seedCurrent(app);
    const c = await app.Backup.createSafetyCopy("prueba");
    for (const n of app.DB_STORES) assert(c.counts[n] > 0, "la copia no tiene " + n);
    const payload = await app.Backup._getSafetyCopy(c.id);
    const live = app.DB.canonicalStores(await app.DB.readAllStores());
    same(app.DB.diffCanonical(live, app.DB.canonicalStores(payload.data)), null, "la copia difiere de los datos");
    const withPhoto = payload.data.transactions.find((x) => x.attachment);
    same(Buffer.from(await withPhoto.attachment.arrayBuffer()).toString(), "foto-actual-ficticia");
  });
  await test("[C2.2] una copia que no se relee igual al guardarla no se confirma ni aparece", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const bad = (orig) => function (value, ...rest) { if (this.name === "snapshots") value = { ...value, data: { ...value.data, accounts: value.data.accounts.map((a) => ({ ...a, balanceCents: a.balanceCents + 1 })) } }; return orig.call(this, value, ...rest); };
    const e = await patched(OS, "add", bad, () => rejects(app.Backup.restore(backupFixture()), "safety"));
    assert(e.dataIntact === true);
    same(await dump(app), before, "no debía cambiar nada si la copia no es fiable");
    same((await app.Backup.listSafetyCopies()).length, 0);
    same((await rawCounts(app)).snapshots, 0, "no debía quedar contenido huérfano");
  });
  await test("[C2.2] copia interrumpida: no se lista como recuperable y se limpia después", async () => {
    const app = newApp(); await seedCurrent(app);
    // La pestaña "muere" después de confirmar el contenido y antes de marcar la copia como lista (y sin limpiar)
    const realDel = app.Backup._deleteCopyIfMine, realVerify = app.Backup._verifyPhotos.bind(app.Backup);
    app.Backup._deleteCopyIfMine = async () => {};
    app.Backup._verifyPhotos = async () => { throw new Error("pestaña cerrada (simulado)"); };
    await rejects(app.Backup.restore(backupFixture()), "safety");
    const raw = await rawCounts(app);
    same(raw.snapshots, 1, "debía quedar el contenido a medias"); same(raw.copies, 1);
    same((await app.Backup.listSafetyCopies()).length, 0, "una copia a medias no debe listarse");
    await rejects(app.Backup._getSafetyCopy(1), "missing");
    app.Backup._deleteCopyIfMine = realDel; app.Backup._verifyPhotos = realVerify;
    CLOCK.t = Date.now() + 60000; // el dueño de la copia a medias ya no tiene el candado vigente (pestaña muerta)
    try { await app.Backup.restore(backupFixture()); } finally { CLOCK.t = null; }
    const after = await rawCounts(app);
    same(after.snapshots, 1, "los restos debían limpiarse y quedar solo la copia buena"); same(after.copies, 1);
    same((await app.Backup.listSafetyCopies()).length, 1);
  });
  await test("[C2.2] base vacía: se restaura, no hay copia y se informa que no había nada que proteger", async () => {
    const app = newApp();
    const res = await app.Backup.restore(backupFixture());
    same(res.safetyCopy, null); same(res.emptyBefore, true);
    same((await app.Backup.listSafetyCopies()).length, 0);
  });
  await test("[C2.2] el candado se suelta siempre (éxito, respaldo inválido y fallo de escritura)", async () => {
    const app = newApp(); await seedCurrent(app);
    await rejects(app.Backup.restore([]), "invalid");
    same(app.Backup.isBusy(), false); same((await rawCounts(app)).locks, 0);
    await patched(OS, "put", corruptTx((v) => ({ ...v, amountCents: 0 })), () => rejects(app.Backup.restore(backupFixture()), "verify"));
    same(app.Backup.isBusy(), false); same((await rawCounts(app)).locks, 0);
    await app.Backup.restore(backupFixture());
    same(app.Backup.isBusy(), false); same((await rawCounts(app)).locks, 0);
  });
  await test("[C2.2] otra pestaña escribe mientras se prepara: también se aborta (compare-and-swap entre pestañas)", async () => {
    const shared = new fdb.IDBFactory();
    const a = newApp({ indexedDB: shared }), b = newApp({ indexedDB: shared });
    await seedCurrent(a);
    const real = a.Backup.createSafetyCopy.bind(a.Backup);
    a.Backup.createSafetyCopy = async (...x) => { const out = await real(...x); await b.DB.setMeta("userName", "Cambiado en otra pestaña"); return out; };
    const e = await rejects(a.Backup.restore(backupFixture()), "changed");
    assert(e.dataIntact === true && e.retry === true);
    same(await a.DB.getMeta("userName"), "Cambiado en otra pestaña", "el cambio de la otra pestaña debía conservarse");
  });
  await test("[C2.2] si el candado se pierde justo antes de escribir, no se escribe nada", async () => {
    const shared = new fdb.IDBFactory();
    const a = newApp({ indexedDB: shared }), b = newApp({ indexedDB: shared });
    await seedCurrent(a);
    const before = await dump(a);
    const real = a.Backup.createSafetyCopy.bind(a.Backup);
    a.Backup.createSafetyCopy = async (...x) => { const out = await real(...x); // otra pestaña "roba" el candado vencido
      await b.Backup._withSafety((sdb) => new Promise((res) => { const t = sdb.transaction("locks", "readwrite"); t.objectStore("locks").put({ key: "backup", owner: "otra", label: "x", expiresAt: Date.now() + 20000 }); t.oncomplete = res; })); return out; };
    await rejects(a.Backup.restore(backupFixture()), "busy");
    same(await dump(a), before);
  });
  await test("[C2.2] fotos con bytes distintos (mismo tamaño): ya no es \"éxito con aviso\", se revierte solo y se comprueba", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const realGet = app.DB.get.bind(app.DB); let bad = true;
    app.DB.get = async (store, id) => { const row = await realGet(store, id); if (bad && store === "transactions" && id === 1 && row && row.attachment) return { ...row, attachment: new Blob([Buffer.from("XXXXXXXXXXXXXXX")], { type: "image/png" }) }; return row; };
    const w = app.DB.writeStoresAtomic.bind(app.DB); let writes = 0;
    app.DB.writeStoresAtomic = async (...x) => { const r = await w(...x); if (++writes === 2) bad = false; return r; }; // la lectura "mala" dura hasta que se revierte
    const e = await rejects(app.Backup.restore(backupFixture()), "reverted");
    assert(e.dataIntact === true && e.dataState === "reverted" && /volvió sola al estado anterior/.test(e.message), e.message);
    same(await dump(app), before, "debía quedar exactamente el estado anterior");
    same(await app.Backup.pendingOperation(), null, "el diario debía retirarse tras revertir y comprobar");
  });

  console.log("\n[C2.2] Almacenamiento lleno (QuotaExceededError) y navegador que aborta");
  const quota = () => new DOMException("simulado", "QuotaExceededError");
  await test("[C2.2] cuota al escribir los datos: se cancela, datos intactos y mensaje de espacio", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const e = await patched(OS, "put", (orig) => function (v, ...r) { if (this.name === "transactions") throw quota(); return orig.call(this, v, ...r); }, () => rejects(app.Backup.restore(backupFixture()), "write"));
    assert(e.dataIntact && /espacio/i.test(e.message), e.message);
    same(await dump(app), before);
  });
  await test("[C2.2] cuota al guardar la copia de seguridad: no se importa nada y se explica", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const e = await patched(OS, "add", (orig) => function (v, ...r) { if (this.name === "snapshots") throw quota(); return orig.call(this, v, ...r); }, () => rejects(app.Backup.restore(backupFixture()), "safety"));
    assert(e.dataIntact && /espacio/i.test(e.message), e.message);
    same(await dump(app), before); same((await app.Backup.listSafetyCopies()).length, 0);
  });
  await test("[C2.2] el navegador aborta la transacción al confirmar (cuota): datos intactos", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    await patched(OS, "put", (orig) => function (v, ...r) { const out = orig.call(this, v, ...r); if (this.name === "transactions" && v && v.id === 3) this.transaction.abort(); return out; }, () => rejects(app.Backup.restore(backupFixture()), "write"));
    same(await dump(app), before);
    same(app.Backup.isBusy(), false);
  });

  console.log("\n[C2.2] Compatibilidad de datos");
  await test("[C2.2] campos desconocidos (anidados) se conservan idénticos en los 7 almacenes", async () => {
    const app = newApp();
    const b = backupFixture();
    const extra = () => ({ futuro: { lista: [1, { a: null, b: "x" }], flag: true }, z: 0 });
    for (const n of ["accounts", "categories", "transactions", "budgets", "meta", "people", "collections"]) b[n] = b[n].map((r) => ({ ...r, extra: extra() }));
    await app.Backup.restore(b);
    for (const n of app.DB_STORES) {
      const stored = await app.DB.getAll(n);
      for (const exp of b[n]) {
        const got = stored.find((r) => (n === "meta" ? r.key === exp.key : r.id === exp.id));
        const strip = (r) => { const c = { ...r }; delete c.attachment; return c; };
        same(app.DB.canonicalValue(strip(got)), app.DB.canonicalValue(strip(exp)), `${n} ${exp.id || exp.key}`);
      }
    }
  });
  await test("[C2.2] respaldo de una versión anterior (v1, sin personas ni cobros) se restaura y la app sigue creando ids", async () => {
    const app = newApp(); await seedCurrent(app);
    const v1 = backupFixture(); v1.version = 1; delete v1.people; delete v1.collections;
    assert(app.Backup.validate(v1).ok);
    const res = await app.Backup.restore(v1);
    same(res.counts.transactions, 3);
    same((await app.DB.getAll("people")).length, 0); same((await app.DB.getAll("collections")).length, 0);
    same((await app.DB.getAll("accounts")).length, 2);
    same(await app.DB.add("transactions", { type: "expense", amountCents: 1, accountId: 1, date: "2026-03-01" }), 4, "el siguiente id debía ser 4");
  });
  await test("[C2.2] la comparación canónica no depende del orden de propiedades y distingue lo importante", async () => {
    const { DB } = newApp();
    const c = (v) => DB.canonicalValue(v);
    same(c({ a: 1, b: { x: [1, 2], y: "z" } }), c({ b: { y: "z", x: [1, 2] }, a: 1 }), "el orden de propiedades no debe importar");
    assert(c([1, 2]) !== c([2, 1]), "el orden de un arreglo sí importa");
    same(c({ a: 1, b: undefined }), c({ a: 1 }), "undefined cuenta como ausente");
    assert(c({ a: 1 }) !== c({ a: "1" }), "1 y '1' son distintos");
    assert(c({ a: 0 }) !== c({ a: -0 }), "0 y -0 son distintos");
    assert(c({ a: null }) !== c({}), "null no es ausente");
    same(c(new Date(5)), c(new Date(5))); assert(c(new Date(5)) !== c(new Date(6)));
    same(c(new Blob(["abc"], { type: "image/png" })), c(new Blob(["xyz"], { type: "image/png" })), "los Blob se comparan por tipo y tamaño dentro de la transacción");
    assert(c(new Blob(["abc"], { type: "image/png" })) !== c(new Blob(["abcd"], { type: "image/png" })));
    assert(c(new Blob(["abc"], { type: "image/png" })) !== c(new Blob(["abc"], { type: "image/jpeg" })));
    same(c(new Uint8Array([1, 2, 3]).buffer), c(new Uint8Array([1, 2, 3]).buffer)); assert(c(new Uint8Array([1, 2, 3]).buffer) !== c(new Uint8Array([1, 2, 4]).buffer));
    assert(c(new Map([[1, "a"]])) !== c(new Map([[1, "b"]])));
    const cyc = {}; cyc.me = cyc; let threw = false; try { c(cyc); } catch (e) { threw = true; } assert(threw, "una referencia circular debía lanzar");
  });
  await test("[C2.2] lo restaurado coincide campo por campo con el respaldo preparado (diff vacío)", async () => {
    const app = newApp(); await seedCurrent(app);
    const b = backupFixture();
    await app.Backup.restore(b);
    const expected = app.DB.canonicalStores(app.Backup.prepare(b));
    same(app.DB.diffCanonical(expected, app.DB.canonicalStores(await app.DB.readAllStores())), null);
  });

  console.log("\n[C2.2] Compatibilidad de versiones y Ajustes (jsdom)");
  await test("[C2.2] compat(): detecta archivos de versiones distintas y bloquea sin tocar nada", async () => {
    const app = newApp(); await seedCurrent(app);
    assert(app.Backup.compat().ok);
    const before = await dump(app);
    const apiOk = app.DB.apiVersion; app.DB.apiVersion = 1; // db.js "viejo" con backup.js nuevo
    const c = app.Backup.compat(); assert(!c.ok && /cierra la app/i.test(c.message), c.message);
    const e = await rejects(app.Backup.restore(backupFixture()), "incompatible"); assert(e.dataIntact);
    app.DB.apiVersion = apiOk;
    same(await dump(app), before);
  });
  let JSDOM = null, VirtualConsole = null; try { ({ JSDOM, VirtualConsole } = require("jsdom")); } catch (e) { console.log("  (jsdom no está instalado: pruebas de Ajustes omitidas)"); }
  if (JSDOM) {
    const newSettings = ({ withBackup = true, apiVersion, extra = [] } = {}) => {
      const dom = new JSDOM("<!doctype html><html><body><div id='toast-container'></div></body></html>", { runScripts: "outside-only", url: "https://example.test/", pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
      const w = dom.window;
      w.indexedDB = new fdb.IDBFactory(); w.confirm = () => true;
      const files = ["js/utils.js", "js/icons.js", "js/db.js"].concat(withBackup ? ["js/backup.js"] : []).concat(extra).concat(["js/views/settings.js"]);
      const code = "var Router = { renders: 0, navigate(h) { this.last = h; }, render() { this.renders++; } };\n" + files.map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n;\n");
      vm.runInContext(code, dom.getInternalVMContext());
      if (apiVersion !== undefined) w.DB.apiVersion = apiVersion;
      return { dom, w, run: (src) => vm.runInContext(src, dom.getInternalVMContext()) };
    };
    const uiFixture = () => { const b = backupFixture(); delete b.transactions[0].attachment; return b; }; // jsdom: su Blob no se clona en fake-indexeddb
    const mount = async (S) => { const root = S.w.document.createElement("div"); S.w.document.body.appendChild(root); await S.w.renderSettings(root); return root; };
    const fileOf = (text) => ({ files: [{ text: async () => text }], value: "x" });
    const state = async (S) => S.run("(async()=>JSON.stringify([(await DB.getAll('accounts')).length,(await DB.getAll('transactions')).length]))()");

    await test("[C2.2] Ajustes sigue funcionando si falta backup.js (versión incompatible) y pide recargar", async () => {
      const S = newSettings({ withBackup: false });
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      const r = await mount(S);
      assert(r.querySelector("#btn-import") && r.querySelector("#btn-export"), "Ajustes no se dibujó completo");
      assert(/cierra la app/i.test(r.querySelector("#restore-status").textContent), "debía explicar que hay que recargar");
      const before = await state(S);
      const ev = fileOf(JSON.stringify(uiFixture()));
      await S.w.importBackup({ target: ev });
      same(await state(S), before, "no debía importar nada");
      assert(/cierra la app/i.test(r.querySelector("#restore-status").textContent));
    });
    await test("[C2.2] Ajustes con db.js y backup.js de versiones distintas: mensaje claro y sin importar", async () => {
      const S = newSettings({ apiVersion: 1 });
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      const r = await mount(S);
      assert(/versiones distintas/i.test(r.querySelector("#restore-status").textContent), r.querySelector("#restore-status").textContent);
      const before = await state(S);
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      same(await state(S), before);
    });
    await test("[C2.2] importar un respaldo inválido desde Ajustes muestra el error y no pide confirmar ni cambia nada", async () => {
      const S = newSettings();
      let asked = 0; S.w.confirm = () => { asked++; return true; };
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      const r = await mount(S);
      const bad = uiFixture(); bad.transactions[0].date = "2026-02-30";
      await S.w.importBackup({ target: fileOf(JSON.stringify(bad)) });
      same(asked, 0, "no debía ofrecer reemplazar");
      assert(/no se importó|errores/i.test(r.querySelector("#restore-status").textContent));
      same(await state(S), "[1,0]");
      assert(!r.querySelector("#btn-import").disabled, "los controles debían quedar activos tras el error");
    });
    await test("[C2.2] durante una operación TODOS los controles se bloquean y se rechaza una segunda operación", async () => {
      const S = newSettings();
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      const r = await mount(S);
      let release; const gate = new Promise((x) => { release = x; });
      const first = S.w.importBackup({ target: { files: [{ text: async () => { await gate; return JSON.stringify(uiFixture()); } }], value: "x" } });
      await new Promise((x) => setTimeout(x, 20));
      const ops = [...r.querySelectorAll(".js-backup-op")];
      assert(ops.length >= 3 && ops.every((b) => b.disabled), "importar, exportar y borrar debían estar bloqueados: " + ops.map((b) => b.id + ":" + b.disabled));
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) }); // segundo intento mientras el primero sigue
      assert(/en curso/i.test(r.querySelector("#restore-status").textContent), r.querySelector("#restore-status").textContent);
      release(); await first;
      assert(ops.every((b) => !b.disabled), "al terminar debían desbloquearse");
      assert(/Listo/.test(r.querySelector("#restore-status").textContent), r.querySelector("#restore-status").textContent);
      same(await state(S), "[2,3]");
    });
    await test("[C2.2] \"Listo\" solo aparece tras confirmar; Recuperar y Descargar existen y se bloquean/desbloquean", async () => {
      const S = newSettings();
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      const r = await mount(S);
      const seen = [];
      const iv = setInterval(() => seen.push(r.querySelector("#restore-status").textContent), 1);
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      clearInterval(iv);
      const firstListo = seen.findIndex((t) => /^Listo/.test(t));
      assert(seen.slice(0, Math.max(firstListo, 0)).every((t) => !/^Listo/.test(t)), "apareció «Listo» antes de terminar");
      const box = r.querySelector("#safety-copies");
      assert(box.style.display !== "none", "debía mostrarse la copia automática");
      const btns = [...box.querySelectorAll("button")].map((b) => b.textContent);
      same(btns.join(","), "Recuperar,Descargar");
      assert([...box.querySelectorAll("button")].every((b) => !b.disabled), "los botones debían estar activos");
      // Recuperar desde la interfaz
      const copies = await S.run("Backup.listSafetyCopies()");
      await S.w.recoverCopy(copies[0]);
      same(await state(S), "[1,0]", "recuperar debía devolver los datos anteriores");
      assert(/Listo: se recuperaron/.test(r.querySelector("#restore-status").textContent));
    });
    await test("[C2.2] borrar todos los datos usa el mismo candado y no corre durante una restauración", async () => {
      const S = newSettings();
      await S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
      await mount(S);
      S.w.prompt = () => "BORRAR";
      let release; const gate = new Promise((x) => { release = x; });
      const first = S.w.importBackup({ target: { files: [{ text: async () => { await gate; return JSON.stringify(uiFixture()); } }], value: "x" } });
      await new Promise((x) => setTimeout(x, 20));
      await S.w.wipeAllData();                       // intento de borrar mientras se importa
      assert(Number((JSON.parse(await state(S)))[0]) >= 1, "el borrado no debía ejecutarse durante la restauración");
      release(); await first;
      same(await state(S), "[2,3]");
    });

    // ---------- C2.4: los tres desenlaces se distinguen en la interfaz ----------
    const seedUi = (S) => S.run("DB.add('accounts', { name: 'Cuenta Actual', type: 'cash', balanceCents: 5, archived: false })");
    const clickByText = (root, text) => { const b = [...root.querySelectorAll("button")].find((x) => x.textContent.trim() === text); assert(b, "no existe el botón «" + text + "»"); b.click(); };
    const waitFor = async (cond, what) => { for (let i = 0; i < 100; i++) { if (cond()) return; await new Promise((x) => setTimeout(x, 20)); } throw new Error("no ocurrió a tiempo: " + what); };
    const failFirstCheck = "(()=>{const o=Backup._checkPhotos.bind(Backup);let n=0;Backup._checkPhotos=async(...a)=>{if(++n===1)throw Object.assign(new Error('x'),{photoResult:{mismatched:[1],missing:[]}});return o(...a);};})()";

    await test("[C2.4] UI 1/3: restauración completada y verificada dice «Listo» y que se comprobó", async () => {
      const S = newSettings(); await seedUi(S); const r = await mount(S);
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      const txt = r.querySelector("#restore-status").textContent;
      assert(/^Listo: se restauraron/.test(txt) && /Se comprobaron los datos y las fotos/.test(txt), txt);
      assert(r.querySelector("#pending-restore").style.display === "none");
    });
    await test("[C2.4] UI 2/3: restauración REVERTIDA al estado anterior no dice «Listo» y explica que los datos son los de antes", async () => {
      const S = newSettings(); await seedUi(S); const r = await mount(S);
      S.run(failFirstCheck);
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      const box = r.querySelector("#restore-status"), txt = box.textContent;
      assert(!/^Listo/.test(txt) && /volvió sola al estado anterior/.test(txt) && /datos son los de antes/.test(txt), txt);
      assert(/warning/.test(box.style.color), "debía verse como aviso, no como éxito ni como error: " + box.style.color);
      same(await state(S), "[1,0]", "los datos debían ser los anteriores");
      assert(r.querySelector("#pending-restore").style.display === "none", "revertida y comprobada: no queda nada pendiente");
      assert(!r.querySelector("#btn-import").disabled);
    });
    await test("[C2.4] UI 3/3: restauración PENDIENTE de recuperación: mensaje explícito, tarjeta con acciones y reintento", async () => {
      const S = newSettings(); await seedUi(S); const r = await mount(S);
      S.run(failFirstCheck);
      S.run("(()=>{const o=Backup._getSafetyCopy.bind(Backup);Backup._getSafetyCopy=async()=>{throw new Error('copia ilegible (simulado)');};Backup.__orig=o;})()");
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      const box = r.querySelector("#restore-status"), txt = box.textContent;
      assert(/NO se pudo/.test(txt) && /pueden ser distintos/.test(txt) && !/siguen intactos/.test(txt), txt);
      assert(/danger/.test(box.style.color));
      const card = r.querySelector("#pending-restore");
      assert(card.style.display === "block" && /pendiente de recuperación/i.test(card.textContent));
      same([...card.querySelectorAll("button")].map((b) => b.textContent).join("|"), "Comprobar de nuevo|Volver al estado anterior|Descargar copia anterior|Conservar lo que hay");
      assert(JSON.parse(await state(S))[0] === 2, "los datos siguen siendo los del respaldo hasta que se resuelva");
      // no se puede borrar todo ni importar otro respaldo encima
      S.w.prompt = () => "BORRAR"; await S.w.wipeAllData();
      assert(JSON.parse(await state(S))[0] === 2, "el borrado no debía ejecutarse con una restauración pendiente");
      await S.w.importBackup({ target: fileOf(JSON.stringify(uiFixture())) });
      assert(/Resuélvela primero/.test(r.querySelector("#restore-status").textContent), r.querySelector("#restore-status").textContent);
      // reintento: la copia vuelve a poderse leer
      S.run("Backup._getSafetyCopy = Backup.__orig");
      clickByText(card, "Volver al estado anterior");
      await waitFor(() => /^Listo: volvió al estado anterior/.test(r.querySelector("#restore-status").textContent), "volver al estado anterior");
      same(await state(S), "[1,0]");
      same(S.run("Router.renders"), 0, "no debía redibujar Ajustes: se perdería el mensaje de resultado");
      assert(card.style.display === "none", "ya no hay nada pendiente");
      same(S.run("Backup.hasPending()"), false);
    });
    await test("[C2.4] UI: copias sin contenido no muestran botones de recuperar ni de descargar", async () => {
      const S = newSettings(); await seedUi(S);
      await S.run("Backup._withSafety((sdb)=>new Promise((res)=>{const t=sdb.transaction('copies','readwrite');t.objectStore('copies').put({id:5,createdAt:'2026-01-01T00:00:00.000Z',reason:'fantasma',counts:{accounts:1},status:'ready',owner:'x'});t.oncomplete=res;}))");
      const r = await mount(S);
      await waitFor(() => true);
      await new Promise((x) => setTimeout(x, 80));
      const box = r.querySelector("#safety-copies");
      assert(box.style.display === "none" && ![...box.querySelectorAll("button")].length, "no debía ofrecer recuperar una copia inexistente");
    });
    // ---------- C2.4: las tareas automáticas REALES de la app (rendimientos y domiciliados) ----------
    const REAL = ["js/views/accounts.js", "js/recurring.js"];
    const interleaveRestore = (S) => S.run(`(()=>{ const real = DB.add.bind(DB), put = DB.put.bind(DB); let done = false;
      const first = async () => { if (!done) { done = true; await Backup.restore(${JSON.stringify(uiFixture())}); } };
      DB.add = async (s, o, opts) => { if (opts && opts.gen !== undefined) await first(); return real(s, o, opts); };
      DB.put = async (s, o, opts) => { if (opts && opts.gen !== undefined) await first(); return put(s, o, opts); }; })()`);
    await test("[C2.4] #12 capitalizeSavings (real): sin restauración aplica los rendimientos; con una restauración a medias no pisa lo restaurado", async () => {
      // línea base: sin restauración registra los intereses y sube el saldo
      { const S = newSettings({ extra: REAL });
        await S.run("DB.add('accounts', { name: 'Ahorro', type: 'savings', balanceCents: 100000, annualRatePct: 10, archived: false, rateUpdatedAt: DateUtil.toISO(new Date(Date.now() - 3 * 86400000)) })");
        await S.run("capitalizeSavings()");
        same(JSON.stringify(await S.run("(async()=>(await DB.getAll('transactions')).filter(t=>t.source==='interest').length)()")), "3", "3 días de interés");
        assert((await S.run("(async()=>(await DB.getAll('accounts'))[0].balanceCents)()")) > 100000); }
      // con una restauración a mitad de la tarea
      { const S = newSettings({ extra: REAL });
        await S.run("DB.add('accounts', { name: 'Ahorro', type: 'savings', balanceCents: 100000, annualRatePct: 10, archived: false, rateUpdatedAt: DateUtil.toISO(new Date(Date.now() - 3 * 86400000)) })");
        await interleaveRestore(S);
        await S.run("capitalizeSavings()");
        same(await state(S), "[2,3]", "debían quedar EXACTAMENTE los datos restaurados");
        same(await S.run("(async()=>(await DB.getAll('transactions')).filter(t=>t.source==='interest').length)()"), 0, "ningún interés calculado con el estado anterior");
        same(await S.run("(async()=>(await DB.getAll('accounts')).map(a=>a.name).sort().join('|'))()"), "Cuenta Ejemplo|Tarjeta Ejemplo"); }
    });
    await test("[C2.4] #12 autoRegisterRecurring (real): con una restauración a medias no registra un domiciliado calculado con datos anteriores", async () => {
      const seedRecurring = (S) => S.run(`(async()=>{ const id = await DB.add('accounts', { name: 'Cuenta Actual', type: 'debit', balanceCents: 50000, archived: false });
        const d = new Date(); d.setMonth(d.getMonth() - 1); d.setDate(1);
        await DB.add('transactions', { type: 'expense', amountCents: 1000, accountId: id, categoryId: null, merchant: 'Servicio Ejemplo', note: '', date: DateUtil.toISO(d), isRecurring: true, recurringDay: 1, split: null, source: 'manual' }); })()`);
      { const S = newSettings({ extra: REAL }); await seedRecurring(S);
        const n = await S.run("autoRegisterRecurring()");
        same(n, 1, "línea base: debía registrar el domiciliado del mes");
        same(await S.run("(async()=>(await DB.getAll('accounts'))[0].balanceCents)()"), 49000, "y descontar el saldo"); }
      { const S = newSettings({ extra: REAL }); await seedRecurring(S);
        await interleaveRestore(S);
        const n = await S.run("autoRegisterRecurring()");
        same(n, 0, "tras la restauración no había nada que registrar");
        same(await state(S), "[2,3]"); 
        same(await S.run("(async()=>(await DB.getAll('transactions')).filter(t=>t.note==='Domiciliado automático').length)()"), 0); }
    });
    await test("[C2.4] UI: al abrir la app una restauración interrumpida se resuelve ANTES de cualquier escritura automática", async () => {
      for (const quiereVolver of [true, false]) {
        const S = newSettings(); await seedUi(S);
        await S.run("(async()=>{const g=await DB.clearAll(); await DB.add('accounts',{name:'Dato posterior',type:'cash',balanceCents:1,archived:false}); await Backup._journalPut({opId:'abierta',kind:'restore',state:'pending',owner:'muerta',copyId:null,genBefore:null,genAfter:g,photoPlan:[],startedAt:new Date().toISOString(),error:'1 foto(s) con contenido distinto',attempts:1});})()");
        let preguntas = 0; S.w.confirm = (m) => { preguntas++; assert(/no se terminó de comprobar/.test(m), m); return quiereVolver; };
        await S.w.checkPendingRestoreAtBoot();
        same(preguntas, 1);
        if (quiereVolver) { same(await state(S), "[0,0]", "debía volver al estado anterior (la app estaba vacía)"); same(await S.run("Backup.pendingOperation()"), null); }
        else { assert(JSON.parse(await state(S))[0] === 1, "sin confirmar no se toca nada"); assert(S.run("Backup.hasPending()") === true);
          same(await S.run("DB.guarded(async()=>'corrió',{fallback:'omitida'})"), "omitida", "mientras esté pendiente las tareas automáticas no escriben"); }
      }
    });
  }


  // =====================================================================================
  // C2.4 — Diario de restauración, generación (fencing), copias fantasma y escrituras coordinadas
  // =====================================================================================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const NEVER = () => new Promise(() => {}); // simula un proceso que muere: la promesa jamás se resuelve
  const accountNames = async (app) => (await app.DB.getAll("accounts")).map((a) => a.name).sort().join("|");
  const rawSafety = async (app, store, mode, fn) => { // acceso directo a la base de copias (para fabricar situaciones raras)
    const sdb = await app.Backup._openSafety();
    try { return await new Promise((res, rej) => { const t = sdb.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined); t.onerror = () => rej(t.error); }); } finally { sdb.close(); }
  };
  const bytesBlob = (s) => new Blob([Buffer.from(s)], { type: "image/png" });
  const makeShared = () => { const shared = new fdb.IDBFactory(); return { A: newApp({ indexedDB: shared }), B: newApp({ indexedDB: shared }), shared }; };

  console.log("\n[C2.4] Fotografías: diario, verificación de bytes y vuelta atrás");
  await test("[C2.4] #1 error de lectura de un Blob después del commit: se revierte solo y los datos anteriores vuelven", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const w = app.DB.writeStoresAtomic.bind(app.DB); let armed = false;
    app.DB.writeStoresAtomic = async (...x) => { const r = await w(...x); armed = true; return r; };
    const orig = Blob.prototype.arrayBuffer; let failed = 0;
    Blob.prototype.arrayBuffer = function () { if (armed && failed++ === 0) return Promise.reject(new Error("lectura del Blob falló (simulada)")); return orig.call(this); };
    let e;
    try { e = await rejects(app.Backup.restore(backupFixture()), "reverted"); } finally { Blob.prototype.arrayBuffer = orig; }
    assert(e.dataIntact === true && e.dataState === "reverted" && /no se pudieron leer las fotos/.test(e.message), e.message);
    same(await dump(app), before);
    same(await app.Backup.pendingOperation(), null);
    assert(failed >= 1, "el error simulado no se disparó");
  });
  await test("[C2.4] #2 fotografía ausente después del commit: se detecta y se revierte", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const w = app.DB.writeStoresAtomic.bind(app.DB); let n = 0;
    app.DB.writeStoresAtomic = async (...x) => {
      const r = await w(...x);
      if (++n === 1) { const row = await app.DB.get("transactions", 1); await rawMainPut(app, "transactions", { ...row, attachment: null }); } // la foto "desaparece"
      return r;
    };
    const e = await rejects(app.Backup.restore(backupFixture()), "reverted");
    assert(/ausente/.test(e.message), e.message);
    same(await dump(app), before);
  });
  await test("[C2.4] #3 dos fotografías distintas con el mismo tipo y tamaño: la transacción no lo ve, los bytes sí", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    same(app.DB.canonicalValue(bytesBlob("AAAAAAAAAAAAAAA")), app.DB.canonicalValue(bytesBlob("BBBBBBBBBBBBBBB")), "limitación documentada: dentro de la transacción solo hay tipo y tamaño");
    const swap = (orig) => function (v, ...r) { if (this.name === "transactions" && v && v.id === 1 && v.attachment) v = { ...v, attachment: bytesBlob("XXXXXXXXXXXXXXX") }; return orig.call(this, v, ...r); };
    let swapped = true;
    const e = await patched(OS, "put", (orig) => function (v, ...r) { return (swapped ? swap(orig) : orig).call(this, v, ...r); }, async () => {
      const w = app.DB.writeStoresAtomic.bind(app.DB); let n = 0;
      app.DB.writeStoresAtomic = async (...x) => { const r = await w(...x); if (++n === 1) swapped = false; return r; }; // el defecto solo afecta a la primera escritura
      return rejects(app.Backup.restore(backupFixture()), "reverted");
    });
    assert(/contenido distinto/.test(e.message), e.message);
    same(await dump(app), before, "con un solo byte distinto NO es una restauración exitosa: debía volver al estado anterior");
  });
  await test("[C2.4] #4 interrupción entre el commit y la verificación: el diario queda y la app al abrir lo detecta", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    A.Backup._checkPhotos = NEVER; // "la app se cierra" justo después del commit
    A.Backup.restore(backupFixture()).catch(() => {});
    await sleep(200);
    assert((await B.DB.getAll("accounts")).some((a) => a.name === "Cuenta Ejemplo"), "el commit debía haberse hecho");
    CLOCK.t = Date.now() + 45000; // la pestaña "muerta" ya no tiene el candado
    try {
      const p = await B.Backup.pendingOperation();
      assert(p && p.state === "verifying" && p.kind === "restore" && p.canRevert && !p.active, JSON.stringify(p));
      assert((await B.Backup.listSafetyCopies()).some((c) => c.id === p.copyId), "la copia anterior debía seguir disponible");
      same(B.Backup.hasPending(), false, "aún no se ha resuelto al abrir");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] #5 recuperación del diario al volver a abrir la app (completar, revertir y descartar)", async () => {
    // (a) commit hecho y fotos bien: al abrir se termina de comprobar sin molestar
    { const { A, B } = makeShared(); await seedCurrent(A);
      A.Backup._checkPhotos = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      CLOCK.t = Date.now() + 45000;
      try {
        const r = await B.Backup.resolveOnOpen();
        same(r.status, "completed"); same(await B.Backup.pendingOperation(), null);
        assert((await B.DB.getAll("accounts")).some((a) => a.name === "Cuenta Ejemplo"), "los datos restaurados debían conservarse");
      } finally { CLOCK.t = null; } }
    // (b) commit hecho pero una foto no coincide: queda pendiente y la persona puede volver al estado anterior
    { const { A, B } = makeShared(); await seedCurrent(A); const before = await dump(A);
      A.Backup._checkPhotos = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
      CLOCK.t = Date.now() + 45000;
      try {
        const r = await B.Backup.resolveOnOpen();
        same(r.status, "pending"); same(B.Backup.hasPending(), true);
        const p = await B.Backup.pendingOperation(); assert(p.canRevert && /contenido distinto/.test(p.error), JSON.stringify(p));
        same((await B.Backup.resumePending("revert")).status, "reverted");
        same(await dump(B), before, "debían volver los datos de antes");
        same(await B.Backup.pendingOperation(), null); same(B.Backup.hasPending(), false);
      } finally { CLOCK.t = null; } }
    // (c) se cerró ANTES del commit: la generación no cambió → se descarta, nada cambió
    { const { A, B } = makeShared(); await seedCurrent(A); const before = await dump(A);
      A.DB.writeStoresAtomic = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      assert((await B.Backup.pendingOperation()).state === "writing");
      CLOCK.t = Date.now() + 45000;
      try { same((await B.Backup.resolveOnOpen()).status, "discarded"); } finally { CLOCK.t = null; }
      same(await dump(B), before); same(await B.Backup.pendingOperation(), null); }
    // (d) se cerró justo DESPUÉS del commit y antes de anotarlo: la generación lo delata
    { const { A, B } = makeShared(); await seedCurrent(A);
      const w = A.DB.writeStoresAtomic.bind(A.DB);
      A.DB.writeStoresAtomic = async (...x) => { await w(...x); return NEVER(); };
      A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      same((await B.Backup.pendingOperation()).state, "writing");
      CLOCK.t = Date.now() + 45000;
      try { same((await B.Backup.resolveOnOpen()).status, "completed"); } finally { CLOCK.t = null; }
      assert((await accountNames(B)).includes("Cuenta Ejemplo")); }
    // (e) pasó otra cosa entre medias (otra generación): no se adivina, se pregunta
    { const { A, B } = makeShared(); await seedCurrent(A);
      A.DB.writeStoresAtomic = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      await B.DB.clearAll();
      CLOCK.t = Date.now() + 45000;
      try { same((await B.Backup.resolveOnOpen()).status, "pending"); } finally { CLOCK.t = null; } }
    // (f) otra ventana la está ejecutando AHORA: no se toca
    { const { A, B } = makeShared(); await seedCurrent(A);
      A.Backup._checkPhotos = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
      same((await B.Backup.resolveOnOpen()).status, "active");
      assert((await B.Backup.pendingOperation()).active === true); }
  });
  await test("[C2.4] #6 falla la recuperación automática: se conserva todo, mensaje explícito y el reintento funciona", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app);
    const chk = app.Backup._checkPhotos.bind(app.Backup), get = app.Backup._getSafetyCopy.bind(app.Backup); let n = 0, g = 0;
    app.Backup._checkPhotos = async (...a) => { if (++n === 1) throw Object.assign(new Error("x"), { photoResult: { mismatched: [1], missing: [] } }); return chk(...a); };
    app.Backup._getSafetyCopy = async (...a) => { if (++g <= 2) throw new Error("no se puede leer la copia (simulado)"); return get(...a); };
    const e = await rejects(app.Backup.restore(backupFixture()), "pending");
    assert(e.dataIntact === false && e.dataState === "replaced" && /NO se pudo/.test(e.message) && /Reintentar/.test(e.message), e.message);
    assert((await accountNames(app)).includes("Cuenta Ejemplo"), "los datos siguen siendo los del respaldo");
    const p = await app.Backup.pendingOperation();
    assert(p && p.state === "pending" && p.canRevert && p.attempts === 1, JSON.stringify(p));
    same(app.Backup.hasPending(), true);
    same(await app.DB.guarded(async () => "corrió", { fallback: "omitida" }), "omitida", "con una restauración pendiente no se escribe nada automático encima");
    await rejects(app.Backup.resumePending("revert"), "pending"); // segundo intento: la copia aún no se puede leer
    same((await app.Backup.pendingOperation()).attempts, 2);
    same((await app.Backup.resumePending("revert")).status, "reverted"); // tercer intento: ya se puede
    same(await dump(app), before);
    same(await app.Backup.pendingOperation(), null); same(app.Backup.hasPending(), false);
    same(await app.DB.guarded(async () => "corrió", { fallback: "omitida" }), "corrió");
  });
  await test("[C2.4] la vuelta atrás está protegida por la generación: si otra operación cambió los datos, no los pisa", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    A.Backup._checkPhotos = NEVER; A.Backup.restore(backupFixture()).catch(() => {}); await sleep(200);
    const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
    CLOCK.t = Date.now() + 45000;
    try {
      same((await B.Backup.resolveOnOpen()).status, "pending");
      await rawMainPut(B, "meta", { key: "__gen", value: { n: 99, id: "otra" } }); // mientras tanto, algo cambia la generación (el bloqueo normal lo impide; se fabrica a mano)
      const after = await dump(B);
      const e = await rejects(B.Backup.resumePending("revert"), "pending");
      assert(e.dataIntact === false && e.pending === true);
      same(await dump(B), after, "la vuelta atrás no debía escribir sobre datos de otra operación");
      same((await B.Backup.resumePending("accept")).status, "accepted");   // la persona decide conservar lo que hay
      same(await B.Backup.pendingOperation(), null);
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] la comprobación de fotos usa SHA-256 real (con y sin Web Crypto) y detecta un byte distinto", async () => {
    const app = newApp(); const nodeCrypto = require("crypto");
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 100003]) {
      const buf = Buffer.alloc(size, 7); const want = nodeCrypto.createHash("sha256").update(buf).digest("hex");
      same(app.Backup._sha256Hex(new Uint8Array(buf)), want, "SHA-256 propio, tamaño " + size);
      same(await app.Backup._digestBytes(buf.buffer.slice(buf.byteOffset, buf.byteOffset + size)), want, "Web Crypto, tamaño " + size);
    }
    const sinCrypto = newApp(); sinCrypto.crypto = undefined;
    same(await sinCrypto.Backup._digestBytes(new Uint8Array(Buffer.from("abc")).buffer), nodeCrypto.createHash("sha256").update("abc").digest("hex"));
    assert((await app.Backup._digestBytes(Buffer.from("aaaa"))) !== (await app.Backup._digestBytes(Buffer.from("aaab"))));
  });

  console.log("\n[C2.4] Generación (fencing token)");
  await test("[C2.4] #7 caso ABA entre dos pestañas: la antigua ya no puede pisar a la nueva aunque el contenido sea igual", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    CLOCK.t = Date.parse("2026-12-07T12:00:00Z");
    try {
      const s0 = await A.DB.exportAll(); // el estado S0 que A capturará
      let release; const gate = new Promise((r) => { release = r; });
      const real = A.DB.writeStoresAtomic.bind(A.DB);
      A.DB.writeStoresAtomic = async (...x) => { await gate; return real(...x); };
      const aOutcome = A.Backup.restore(backupFixture()).then((r) => ({ ok: r }), (e) => ({ err: e }));
      await sleep(150);                       // A: copia hecha y candado verificado; "suspendida" antes de escribir
      CLOCK.t += 45000;                       // su candado vence
      const genBefore = await B.DB.readGen();
      const rb = await B.Backup.restore(s0);  // B restaura contenido IDÉNTICO al que A capturó (el antiguo "ABA")
      same(rb.status, "verified");
      assert((await B.DB.readGen()).n > (genBefore ? genBefore.n : 0), "la generación debía subir aunque el contenido sea igual");
      release();
      const a = await aOutcome;
      assert(a.err && a.err.code === "changed" && a.err.dataIntact === true && a.err.retry === true, "A debía rechazarse: " + (a.err ? a.err.code : "ÉXITO"));
      same(await accountNames(B), "Cuenta Actual|Cuenta Actual 2", "debían quedar los datos que restauró B, no el respaldo de A");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] #8 pérdida de propiedad del candado durante una suspensión: solo una operación confirma, nunca las dos", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    CLOCK.t = Date.parse("2026-12-07T12:00:00Z");
    try {
      const gateOf = () => { let r; const p = new Promise((x) => { r = x; }); return { p, r }; };
      const ga = gateOf(), gb = gateOf();
      const ra = A.DB.writeStoresAtomic.bind(A.DB), rb = B.DB.writeStoresAtomic.bind(B.DB);
      A.DB.writeStoresAtomic = async (...x) => { await ga.p; return ra(...x); };
      B.DB.writeStoresAtomic = async (...x) => { await gb.p; return rb(...x); };
      const bk = backupFixture(); bk.accounts[0].name = "Respaldo de B";
      const pa = A.Backup.restore(backupFixture()).then((r) => ({ ok: r }), (e) => ({ err: e }));
      await sleep(150); CLOCK.t += 45000;     // A se suspende y su candado vence
      const pb = B.Backup.restore(bk).then((r) => ({ ok: r }), (e) => ({ err: e }));
      await sleep(150);                       // B tiene el candado vigente y también queda a punto de escribir
      ga.r(); const a = await pa;             // A despierta primero: ya no es la dueña, pero la generación sigue igual
      gb.r(); const b = await pb;
      const wins = [a.ok ? "A" : null, b.ok ? "B" : null].filter(Boolean);
      same(wins.length, 1, "exactamente una debía confirmar; confirmaron: " + wins.join(","));
      const loser = a.err || b.err;
      assert(loser.code === "changed" && loser.dataIntact === true, "la otra debía rechazarse por generación: " + loser.code);
      assert((await accountNames(A)).includes(wins[0] === "A" ? "Cuenta Ejemplo" : "Respaldo de B"), "los datos debían ser los de quien confirmó");
      same((await rawCounts(A)).locks, 0, "no debía quedar ningún candado");
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] #13 borrado completo: sube la generación dentro de su transacción, no se exporta y no retrocede", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.Backup.restore(backupFixture());
    const g1 = await app.DB.readGen(); assert(g1 && g1.n >= 1);
    await app.Backup.runExclusive("borrar", () => app.DB.clearAll());
    const g2 = await app.DB.readGen();
    same(g2.n, g1.n + 1); same(g2.id, g1.id, "la identidad de la base se conserva");
    same((await app.DB.getAll("accounts")).length, 0); same((await app.DB.getAll("meta")).length, 0, "meta de usuario vacío: la generación no cuenta como dato");
    assert(!JSON.stringify(await app.DB.exportAll()).includes("__gen"), "la generación no debe salir en los respaldos");
    const e = await rejects(app.DB.clearAll({ expectedGen: g1 })); same(e.code, "changed");
    assert((await app.DB.readGen()).n === g2.n, "un borrado rechazado no cambia la generación");
    await app.Backup.restore(backupFixture());
    assert((await app.DB.readGen()).n === g2.n + 1, "la restauración siguiente sigue subiendo");
  });
  await test("[C2.4] #14 importar un respaldo antiguo (incluso con una generación falsa dentro) no altera ni retrocede la generación", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.Backup.restore(backupFixture()); await app.Backup.restore(backupFixture());
    const g = await app.DB.readGen();
    const old = backupFixture(); old.version = 1; delete old.people; delete old.collections;
    old.meta.push({ key: "__gen", value: { n: 0, id: "falsa" } });           // un respaldo que intenta traer su propia generación
    assert(app.Backup.validate(old).ok);
    const r = await app.Backup.restore(old);
    same(r.status, "verified");
    const g2 = await app.DB.readGen();
    same(g2.n, g.n + 1, "solo sube de uno en uno"); same(g2.id, g.id, "el respaldo no pudo cambiar la identidad");
    assert(!(await app.DB.getAll("meta")).some((m) => m.key === "__gen"));
    const e = await rejects(app.DB.writeStoresAtomic(app.Backup.prepare(backupFixture()), { replace: true, nextGen: { n: g2.n, id: g2.id } })); // no puede retroceder
    same(e.code, "generation");
    same((await app.DB.readGen()).n, g2.n);
  });
  await test("[C2.4] la generación no entra en las comparaciones ni en los conteos de datos", async () => {
    const app = newApp(); await seedCurrent(app); await app.Backup.restore(backupFixture());
    const snap = await app.DB.readSnapshot();
    assert(snap.gen && !snap.stores.meta.some((m) => m.key === "__gen"));
    const withGen = { ...snap.stores, meta: [...snap.stores.meta, { key: "__gen", value: { n: 99, id: "z" } }] };
    same(app.DB.diffCanonical(app.DB.canonicalStores(snap.stores), app.DB.canonicalStores(withGen)), null);
    await rejects(app.DB.setMeta("__gen", 1));
  });

  console.log("\n[C2.4] Copias: ciclo pending → ready, fantasmas y poda");
  await test("[C2.4] #9 una copia pendiente eliminada por otra pestaña no se marca como lista (E4): se rechaza sin dejar fantasma", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    CLOCK.t = Date.parse("2026-12-07T12:00:00Z");
    try {
      let release; const gate = new Promise((r) => { release = r; });
      const rv = A.Backup._verifyPhotos.bind(A.Backup); let first = true;
      A.Backup._verifyPhotos = async (...x) => { if (first) { first = false; await gate; } return rv(...x); };
      const pa = A.Backup.restore(backupFixture()).then((r) => ({ ok: r }), (e) => ({ err: e }));
      await sleep(150); CLOCK.t += 45000;
      await B.Backup.restore(backupFixture());           // B limpia las pendientes del dueño que ya no tiene el candado
      release(); const a = await pa;
      assert(a.err && a.err.code === "safety" && a.err.dataIntact === true && /perdió/.test(a.err.message), a.err ? a.err.code + ": " + a.err.message : "A no debía confirmar");
      const raw = await rawCounts(A);
      same(raw.snapshots, 1, "solo la copia de B"); same(raw.copies, 1);
      same((await A.Backup.listSafetyCopies()).length, 1);
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] _cleanPending no elimina la operación de un propietario vigente", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    let release; const gate = new Promise((r) => { release = r; });
    const rv = A.Backup._verifyPhotos.bind(A.Backup); let first = true;
    A.Backup._verifyPhotos = async (...x) => { if (first) { first = false; await gate; } return rv(...x); };
    const pa = A.Backup.restore(backupFixture());
    await sleep(150);
    same((await rawCounts(A)).copies, 1, "la copia de A está a medias (pending)");
    await B.Backup._cleanPending("otro-token");          // otra pestaña intenta limpiar con el candado de A vigente
    await B.Backup._cleanPending(undefined);
    same((await rawCounts(B)).snapshots, 1, "no debía borrar la copia en curso de un dueño vigente");
    release(); const r = await pa; same(r.status, "verified");
    same((await A.Backup.listSafetyCopies()).length, 1);
  });
  await test("[C2.4] #10 una ficha lista sin contenido no se muestra, no se puede recuperar y no se cuenta", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.Backup.restore(backupFixture());                       // copia real: id 1
    await rawSafety(app, "copies", "readwrite", (s) => s.put({ id: 77, createdAt: "2026-01-01T00:00:00.000Z", reason: "fantasma", counts: { accounts: 1 }, status: "ready", owner: "x" }));
    const list = await app.Backup.listSafetyCopies();
    same(list.map((c) => c.id).join(","), "1", "solo la copia con contenido");
    await rejects(app.Backup.recoverSafetyCopy(77), "missing");
    await rejects(app.Backup._getSafetyCopy(77), "missing");
    await rejects(app.Backup.safetyCopyToJSON(77), "missing");
    same(await accountNames(app), "Cuenta Ejemplo|Tarjeta Ejemplo", "recuperar un fantasma no toca los datos");
  });
  await test("[C2.4] #11 poda con una sola copia recuperable: nunca se borra (ni por vieja, ni sin protección, ni con un diario)", async () => {
    const app = newApp(); await seedCurrent(app);
    CLOCK.t = Date.parse("2026-01-01T00:00:00Z");
    try {
      await app.Backup.restore(backupFixture());                     // única copia real (id 1), con fecha antigua
      CLOCK.t = Date.parse("2026-12-01T00:00:00Z");                  // 11 meses después: "vieja" para la poda
      await rawSafety(app, "copies", "readwrite", (s) => { s.put({ id: 90, createdAt: "2026-01-01T00:00:00.000Z", reason: "fantasma", counts: {}, status: "ready", owner: "x" }); s.put({ id: 91, createdAt: "2026-01-01T00:00:00.000Z", reason: "pendiente", counts: {}, status: "pending", owner: "y" }); });
      const policy = app.Backup.policy, keep = policy.keep; policy.keep = 0;
      try {
        await app.Backup._prune(999, []);                            // la "nueva" ni existe: solo hay una copia válida y es vieja
        same((await app.Backup.listSafetyCopies()).map((c) => c.id).join(","), "1", "la única copia válida no puede borrarse");
        await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: 2 }] });      // copia nueva (id 2); la 1 queda "sobrante" y vieja
        const ids = (await app.Backup.listSafetyCopies()).map((c) => c.id);
        assert(ids.includes(2), "la nueva nunca se borra");
        assert(ids.length >= 1);
      } finally { policy.keep = keep; }
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] la copia que necesita un diario no se poda aunque sea vieja y sobrante (y sin diario sí se poda: control)", async () => {
    const app = newApp(); await seedCurrent(app);
    CLOCK.t = Date.parse("2026-01-01T00:00:00Z");
    try {
      await app.Backup.restore(backupFixture());                                   // copia 1 (vieja)
      CLOCK.t = Date.parse("2026-12-01T00:00:00Z");
      await app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: 2 }] }); // copia 2 (nueva)
      const ids = (await app.Backup.listSafetyCopies()).map((c) => c.id).sort();
      same(ids.join(","), "1,2");
      await app.Backup._journalPut({ opId: "j", kind: "restore", state: "pending", owner: "x", copyId: 1, genBefore: null, genAfter: { n: 1, id: "a" }, photoPlan: [], startedAt: new Date().toISOString() });
      const keep = app.Backup.policy.keep; app.Backup.policy.keep = 0;
      try {
        await app.Backup._prune(2, []);
        same((await app.Backup.listSafetyCopies()).map((c) => c.id).sort().join(","), "1,2", "con un diario que la necesita, la copia 1 se conserva");
        await app.Backup._journalDelete("j");
        await app.Backup._prune(2, []);
        same((await app.Backup.listSafetyCopies()).map((c) => c.id).join(","), "2", "control: sin diario, la vieja sí se poda");
      } finally { app.Backup.policy.keep = keep; }
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] una ficha no pasa a «lista» si su contenido desapareció o si dejó de ser de esta operación, aunque la ficha siga", async () => {
    for (const caso of ["contenido", "dueño"]) {
      const app = newApp(); await seedCurrent(app); const before = await dump(app);
      let release; const gate = new Promise((r) => { release = r; });
      const rv = app.Backup._verifyPhotos.bind(app.Backup); let first = true;
      app.Backup._verifyPhotos = async (...x) => { if (first) { first = false; await gate; } return rv(...x); };
      const p = app.Backup.restore(backupFixture()).then((r) => ({ ok: r }), (e) => ({ err: e }));
      await sleep(150);
      if (caso === "contenido") await rawSafety(app, "snapshots", "readwrite", (s) => s.clear());          // desaparece el contenido, la ficha sigue
      else await rawSafety(app, "copies", "readwrite", (s) => { const g = s.getAll(); g.onsuccess = () => s.put({ ...g.result[0], owner: "otra-operacion" }); });
      release(); const r = await p;
      assert(r.err && r.err.code === "safety" && r.err.dataIntact === true, caso + ": " + (r.err ? r.err.code : "no debía confirmar"));
      same(await dump(app), before, caso + ": no se cambió nada");
      same((await app.Backup.listSafetyCopies()).length, 0, caso + ": ninguna copia lista");
    }
  });
  await test("[C2.4] interrupción DURANTE la vuelta atrás: el diario sigue y al abrir se ofrece continuar", async () => {
    const { A, B } = makeShared(); await seedCurrent(A); const before = await dump(A);
    const chk = A.Backup._checkPhotos.bind(A.Backup); let n = 0;
    A.Backup._checkPhotos = async (...a) => { if (++n === 1) throw new Error("foto ilegible (simulado)"); return chk(...a); };
    A.Backup._getSafetyCopy = NEVER;                                   // la app se cierra a mitad de la vuelta atrás
    A.Backup.restore(backupFixture()).catch(() => {}); await sleep(250);
    CLOCK.t = Date.now() + 45000;
    try {
      const p = await B.Backup.pendingOperation();
      assert(p && p.state === "reverting" && p.canRevert, "el diario debía seguir ahí: " + JSON.stringify(p));
      same((await B.Backup.resolveOnOpen()).status, "pending");
      same((await B.Backup.resumePending("revert")).status, "reverted");
      same(await dump(B), before);
    } finally { CLOCK.t = null; }
  });
  await test("[C2.4] mientras hay una restauración pendiente no se empieza otra y la copia anterior no se toca", async () => {
    const app = newApp(); await seedCurrent(app);
    const chk = app.Backup._checkPhotos.bind(app.Backup), get = app.Backup._getSafetyCopy.bind(app.Backup); let n = 0;
    app.Backup._checkPhotos = async (...a) => { if (++n === 1) throw new Error("x"); return chk(...a); };
    app.Backup._getSafetyCopy = async () => { throw new Error("no se puede leer (simulado)"); };
    await rejects(app.Backup.restore(backupFixture()), "pending");
    const p = await app.Backup.pendingOperation(); const after = await dump(app);
    app.Backup._getSafetyCopy = get;
    const e = await rejects(app.Backup.restore({ ...backupFixture(), meta: [{ key: "n", value: 1 }] }), "unresolved");
    assert(e.dataIntact === true && /Resuélvela primero/.test(e.message), e.message);
    await rejects(app.Backup.recoverSafetyCopy(p.copyId), "unresolved");
    same(await dump(app), after);
    assert((await app.Backup.listSafetyCopies()).some((c) => c.id === p.copyId), "la copia anterior sigue ahí");
    same((await app.Backup.resumePending("revert")).status, "reverted");
    same((await app.Backup.restore(backupFixture())).status, "verified"); // resuelta la pendiente, ya se puede
  });

  console.log("\n[C2.4] Escrituras normales coordinadas con las restauraciones");
  await test("[C2.4] #12 una tarea automática calculada con el estado anterior no se aplica sobre datos recién restaurados", async () => {
    const app = newApp(); await seedCurrent(app);
    let runs = 0, seenAccounts = [];
    const out = await app.DB.guarded(async (g) => {
      runs++;
      const accs = await g.getAll("accounts"); seenAccounts.push(accs.map((a) => a.name).join("|"));
      if (runs === 1) await app.Backup.restore(backupFixture());     // a mitad de la tarea se restaura un respaldo
      return g.add("transactions", { type: "expense", amountCents: 1, accountId: accs[0].id, date: "2026-03-01", merchant: "Tarea automática" });
    });
    same(runs, 2, "debía descartarse y repetirse con los datos nuevos");
    assert(seenAccounts[0].includes("Cuenta Actual") && seenAccounts[1] === "Cuenta Ejemplo|Tarjeta Ejemplo", seenAccounts.join(" // "));
    const tx = (await app.DB.getAll("transactions")).find((t) => t.id === out);
    assert(tx && (await app.DB.getAll("accounts")).some((a) => a.id === tx.accountId), "la tarea no debía quedar apuntando a una cuenta inexistente");
    assert(!(await app.DB.getAll("transactions")).some((t) => t.merchant === "Tarea automática" && t.accountId > 2), "nada calculado con el estado anterior");
  });
  await test("[C2.4] una escritura con generación vieja falla dentro de su propia transacción (stale) y no escribe nada", async () => {
    const app = newApp(); await seedCurrent(app);
    const g = await app.DB.readGen();
    await app.Backup.restore(backupFixture());
    const e = await rejects(app.DB.add("transactions", { type: "expense", amountCents: 1, accountId: 1, date: "2026-03-01" }, { gen: g })); same(e.code, "stale");
    const e2 = await rejects(app.DB.put("accounts", { id: 1, name: "Pisada" }, { gen: g })); same(e2.code, "stale");
    const e3 = await rejects(app.DB.delete("accounts", 1, { gen: g })); same(e3.code, "stale");
    same(await accountNames(app), "Cuenta Ejemplo|Tarjeta Ejemplo");
    await app.DB.add("transactions", { type: "expense", amountCents: 1, accountId: 1, date: "2026-03-01" }, { gen: await app.DB.readGen() }); // con la actual sí
  });
  await test("[C2.4] la tarea automática espera sin que se note a que termine la restauración de la misma pestaña", async () => {
    const app = newApp(); await seedCurrent(app);
    let release; const gate = new Promise((r) => { release = r; });
    const real = app.Backup.createSafetyCopy.bind(app.Backup);
    app.Backup.createSafetyCopy = async (...x) => { const o = await real(...x); await gate; return o; };
    const order = [];
    const pr = app.Backup.restore(backupFixture()).then(() => order.push("restauración"));
    await sleep(100);
    const pj = app.DB.guarded(async (g) => { order.push("tarea"); return (await g.getAll("accounts")).length; }, { fallback: -1 });
    await sleep(100); same(order.join(","), "", "la tarea debía esperar");
    release(); await pr; const n = await pj;
    same(order.join(","), "restauración,tarea"); same(n, 2, "y la tarea vio los datos ya restaurados");
    app.Backup._active = { label: "x", token: "t" };                          // si la espera se alarga demasiado, se omite
    same(await app.DB.guarded(async () => "corrió", { waitMs: 30, fallback: "omitida" }), "omitida");
    app.Backup._active = null;
  });
  await test("[C2.4] cada etapa que falla ANTES del commit deja los datos y el diario como estaban", async () => {
    const app = newApp(); await seedCurrent(app);
    const before = await dump(app), g0 = await app.DB.readGen();
    for (const stage of ["copia", "diario", "escritura"]) {
      const quotaOn = (name) => (orig) => function (v, ...r) { if (this.name === name) throw quota(); return orig.call(this, v, ...r); };
      const [obj, key, name] = stage === "copia" ? [OS, "add", "snapshots"] : stage === "diario" ? [OS, "put", "journal"] : [OS, "put", "transactions"];
      const e = await patched(obj, key, quotaOn(name), () => rejects(app.Backup.restore(backupFixture())));
      assert(e.dataIntact === true && /espacio/i.test(e.message), stage + ": " + e.message);
      same(await dump(app), before, stage); same(await app.Backup.pendingOperation(), null, stage + ": no debía quedar diario");
      same(JSON.stringify(await app.DB.readGen()), JSON.stringify(g0), stage + ": la generación no debía cambiar");
      same(app.Backup.isBusy(), false);
    }
  });
  await test("[C2.4] #15 cuota o error de almacenamiento DESPUÉS del commit: se revierte o queda pendiente, nunca \"datos intactos\"", async () => {
    // (a) falla anotar "verificando" en el diario: ya hay commit → se revierte
    { const app = newApp(); await seedCurrent(app); const before = await dump(app); let puts = 0;
      const e = await patched(OS, "put", (orig) => function (v, ...r) { if (this.name === "journal" && ++puts === 2) throw quota(); return orig.call(this, v, ...r); }, () => rejects(app.Backup.restore(backupFixture()), "reverted"));
      assert(e.dataIntact === true && e.dataState === "reverted");
      same(await dump(app), before); }
    // (b) falla la escritura de la vuelta atrás (cuota): pendiente, con todo para reintentar
    { const app = newApp(); await seedCurrent(app); const before = await dump(app);
      const chk = app.Backup._checkPhotos.bind(app.Backup); let n = 0, wr = 0;
      app.Backup._checkPhotos = async (...a) => { if (++n === 1) throw new Error("foto ilegible (simulado)"); return chk(...a); };
      const w = app.DB.writeStoresAtomic.bind(app.DB);
      app.DB.writeStoresAtomic = async (...x) => { if (++wr === 2) throw quota(); return w(...x); };
      const e = await rejects(app.Backup.restore(backupFixture()), "pending");
      assert(e.dataIntact === false && e.dataState === "replaced" && !/siguen intactos|intactos/.test(e.message.replace(/No pierdes nada/, "")), e.message);
      same((await app.Backup.pendingOperation()).state, "pending");
      same((await app.Backup.resumePending("revert")).status, "reverted"); same(await dump(app), before); }
    // (c) no se puede borrar el diario al final: los datos ya estaban verificados → éxito; al abrir se cierra solo
    { const app = newApp(); await seedCurrent(app);
      const r = await patched(OS, "delete", (orig) => function (k, ...x) { if (this.name === "journal") throw quota(); return orig.call(this, k, ...x); }, () => app.Backup.restore(backupFixture()));
      same(r.status, "verified");
      same((await app.Backup.pendingOperation()).state, "verifying");
      same((await app.Backup.resolveOnOpen()).status, "completed"); same(await app.Backup.pendingOperation(), null); }
    // (d) en la recuperación de una copia ocurre lo mismo
    { const app = newApp(); await seedCurrent(app); await app.Backup.restore(backupFixture());
      const [c] = await app.Backup.listSafetyCopies();
      const chk = app.Backup._checkPhotos.bind(app.Backup); let n = 0; const before = await dump(app);
      app.Backup._checkPhotos = async (...a) => { if (++n === 1) throw new Error("x"); return chk(...a); };
      await rejects(app.Backup.recoverSafetyCopy(c.id), "reverted");
      same(await dump(app), before, "la recuperación fallida vuelve a lo que había");
      assert((await app.Backup.listSafetyCopies()).some((x) => x.id === c.id), "la copia elegida sigue disponible"); }
  });
  await test("[C2.4] éxito real: el diario se retira, la copia anterior se conserva y la generación sube una vez", async () => {
    const app = newApp(); await seedCurrent(app);
    const g0 = await app.DB.readGen();
    const r = await app.Backup.restore(backupFixture());
    same(r.status, "verified"); same(r.photoCheck.checked, 1); same(r.photoCheck.mismatched.length + r.photoCheck.missing.length, 0);
    same(await app.Backup.pendingOperation(), null); same(app.Backup.hasPending(), false);
    same((await app.DB.readGen()).n, (g0 ? g0.n : 0) + 1);
    assert(r.safetyCopy && (await app.Backup.listSafetyCopies()).some((c) => c.id === r.safetyCopy.id));
  });

  // =====================================================================================
  console.log("\n[C2.5] Escrituras manuales protegidas + bloqueo mientras hay una restauración pendiente");
  const expense = (merchant, extra = {}) => ({ type: "expense", amountCents: 100, accountId: 1, categoryId: 1, merchant, date: "2026-03-05", ...extra });
  const merchants = async (app) => (await app.DB.getAll("transactions")).map((t) => t.merchant).sort();
  // Deja una restauración CONFIRMADA (datos reemplazados) pero con la verificación de fotos "colgada" (la app murió): el bloqueo debe sobrevivir
  const holdRestore = async (A, data = backupFixture()) => { A.Backup._checkPhotos = NEVER; A.Backup.restore(data).catch(() => {}); await sleep(250); };
  const expire = async (fn) => { CLOCK.t = Date.now() + 45000; try { return await fn(); } finally { CLOCK.t = null; } };

  await test("[C2.5] #1 formulario abierto ANTES de una restauración (misma pestaña) y enviado DESPUÉS: no guarda nada viejo y el reintento funciona", async () => {
    const app = newApp(); await seedCurrent(app);
    await app.DB.syncGen();                                   // el formulario se abre y "conoce" la generación
    same((await app.Backup.restore(backupFixture())).status, "verified");
    same((await app.DB.formStatus(await (async () => ({ gen: { n: 0, id: "x" } }))())).changed, true, "una generación vieja se detecta antes de calcular");
    // (si se saltara esa comprobación) la transacción de guardado lo rechaza igual
    await app.DB.syncGen(); await app.Backup.restore({ ...backupFixture(), meta: [{ key: "userName", value: "Otro" }] });
    const before = await merchants(app);
    const e = await rejects(app.DB.add("transactions", expense("Gasto del formulario viejo")), "stale");
    assert(/cambiaron/.test(e.message));
    same((await merchants(app)).join("|"), before.join("|"), "no se guardó nada calculado con el estado anterior");
    await rejects(app.DB.add("transactions", expense("Gasto del formulario viejo")), "stale"); // [R1] el rechazo NO actualiza la generación: un 2º intento sigue fallando
    await app.DB.syncGen();                                                                      // solo una sincronización explícita (navegar) la actualiza
    await app.DB.add("transactions", expense("Gasto del formulario viejo"));
    assert((await merchants(app)).includes("Gasto del formulario viejo"), "tras sincronizar explícitamente, guarda");
  });
  await test("[C2.5] #2 formulario abierto en OTRA pestaña durante una restauración: se rechaza y se puede reintentar", async () => {
    const { A, B, shared } = makeShared(); await seedCurrent(A);
    const C = newApp({ indexedDB: shared });
    await B.DB.syncGen(); await C.DB.syncGen();                // las pestañas B y C abren su formulario
    same((await A.Backup.restore(backupFixture())).status, "verified");
    const before = (await merchants(B)).join("|");
    await rejects(B.DB.add("transactions", expense("Desde la pestaña B")), "stale");
    await rejects(C.DB.put("accounts", { id: 1, name: "Vieja", type: "debit", balanceCents: 1, archived: false }), "stale");   // otra escritura con otro formulario
    same((await merchants(B)).join("|"), before);
    same((await B.DB.get("accounts", 1)).name, "Cuenta Ejemplo", "la cuenta restaurada no se pisó con datos viejos");
    await rejects(B.DB.add("transactions", expense("Desde la pestaña B")), "stale"); // [R1] segundo intento: sigue rechazado
    await B.DB.syncGen();
    await B.DB.add("transactions", expense("Desde la pestaña B"));
    assert((await merchants(A)).includes("Desde la pestaña B"), "tras sincronizar, la otra pestaña lo ve");
  });
  await test("[C2.5] #3 registrar un gasto o cualquier cambio durante la verificación de fotos: bloqueado (misma pestaña y otra) y nada se escribe", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    const g = await A.DB.readGen();
    let blocked = null;
    const chk = A.Backup._checkPhotos.bind(A.Backup);
    A.Backup._checkPhotos = async (...a) => {                   // misma pestaña, EN PLENA verificación
      blocked = {};
      for (const [k, fn] of Object.entries({
        add: () => A.DB.add("transactions", expense("En verificación")),
        put: () => A.DB.put("accounts", { id: 1, name: "Pisada", type: "cash", balanceCents: 1, archived: false }),
        del: () => A.DB.delete("accounts", 1),
        many: () => A.DB.addMany("budgets", [{ categoryId: 1, monthKey: "2026-09", limitCents: 1 }]),
        meta: () => A.DB.setMeta("userName", "Pisado"),
        otra: () => B.DB.add("transactions", expense("Otra pestaña en verificación")),
        borrar: () => B.DB.clearAll(),
      })) { try { await fn(); blocked[k] = "ESCRIBIÓ"; } catch (e) { blocked[k] = e.code; } }
      blocked.auto = await A.DB.guarded(async (h) => { await h.add("transactions", expense("Auto en verificación")); return "ESCRIBIÓ"; }, { fallback: "omitida" });
      return chk(...a);
    };
    same((await A.Backup.restore(backupFixture())).status, "verified");
    same(JSON.stringify(blocked), JSON.stringify({ add: "locked", put: "locked", del: "locked", many: "locked", meta: "locked", otra: "locked", borrar: "locked", auto: "omitida" }));
    same((await merchants(A)).join("|"), ["", "Empresa Ejemplo", "Tienda Ejemplo"].join("|"), "solo lo restaurado: nada escrito durante la verificación");
    assert((await A.DB.readGen()).n === (g ? g.n : 0) + 1);
  });
  await test("[C2.5] #4 reabrir la app con una restauración pendiente: el bloqueo SOBREVIVE y solo se retira al resolverla", async () => {
    // (a) fotos bien al reabrir → se completa y se desbloquea
    { const { A, B } = makeShared(); await seedCurrent(A); await holdRestore(A);
      assert(await B.DB.readRestoreMarker(), "el marcador está en la base: sobrevive al cierre");
      await rejects(B.DB.add("transactions", expense("Tras reabrir")), "locked");
      await expire(async () => same((await B.Backup.resolveOnOpen()).status, "completed"));
      same(await B.DB.readRestoreMarker(), null);
      await B.DB.syncGen(); await B.DB.add("transactions", expense("Ya desbloqueado"));
      assert((await merchants(B)).includes("Ya desbloqueado")); }
    // (b) una foto no coincide → queda pendiente Y bloqueada, aunque la app se abra otra vez
    { const { A, B } = makeShared(); await seedCurrent(A); await holdRestore(A);
      const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
      await expire(async () => same((await B.Backup.resolveOnOpen()).status, "pending"));
      const C = newApp({ indexedDB: B.indexedDB });              // otra apertura
      await rejects(C.DB.add("transactions", expense("Con pendiente")), "locked");
      await rejects(C.DB.setMeta("userName", "x"), "locked");
      same(await C.DB.guarded(async (h) => h.add("transactions", expense("auto")), { fallback: "omitida" }), "omitida");
      await expire(async () => same((await C.Backup.resolveOnOpen()).status, "pending"));
      await rejects(C.DB.add("transactions", expense("Aún pendiente")), "locked"); }
    // (c) un bloqueo huérfano (sin diario) no deja la app bloqueada para siempre
    { const app = newApp(); await seedCurrent(app);
      await rawMainPut(app, "meta", { key: "__restore", value: { opId: "huerfano", at: "x" } });
      await rejects(app.DB.add("transactions", expense("x")), "locked");
      await app.Backup.resolveOnOpen(); same(await app.DB.readRestoreMarker(), null);
      await app.DB.add("transactions", expense("ya se puede")); }
  });
  await test("[C2.5] #5 la reversión NO elimina lo registrado antes de restaurar y nada se pudo registrar durante la restauración pendiente", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    await A.DB.add("transactions", expense("Gasto recién registrado"));       // justo antes de restaurar
    const before = await dump(A);
    await holdRestore(A);
    for (const n of ["M1", "M2", "M3"]) await rejects(B.DB.add("transactions", expense(n)), "locked");   // intentos durante la pendiente: ninguno se "confirma"
    const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
    await expire(async () => same((await B.Backup.resolveOnOpen()).status, "pending"));
    same((await B.Backup.resumePending("revert")).status, "reverted");
    same(await dump(B), before, "tras revertir, queda EXACTAMENTE lo que había (incluido el gasto recién registrado)");
    assert((await merchants(B)).includes("Gasto recién registrado"));
    assert(!(await merchants(B)).some((m) => /^M\d$/.test(m)), "ninguno de los intentos bloqueados se coló");
    same(await B.DB.readRestoreMarker(), null, "la reversión retira el bloqueo en la misma transacción");
    await B.DB.syncGen(); await B.DB.add("transactions", expense("Después de revertir"));
    assert((await merchants(B)).includes("Después de revertir"));
  });
  await test("[C2.5] #6 reintento de un formulario cuya generación quedó obsoleta: conserva lo escrito, valida lo elegido y guarda al reintentar", async () => {
    const app = newApp(); await seedCurrent(app);
    const form = { merchant: "Cafetería Ejemplo", amount: 4500, accountId: 2 };         // lo que la persona escribió
    await app.DB.syncGen(); const g0 = app.DB.knownGen;
    const fx = backupFixture(); fx.accounts = fx.accounts.filter((a) => a.id === 1); fx.transactions = fx.transactions.filter((t) => t.id !== 3);
    await app.Backup.restore(fx); // la cuenta 2 ya no existe
    const st = await app.DB.formStatus({ gen: g0 }, { refs: [["accounts", form.accountId, "la cuenta elegida"]] });
    same(st.changed, true); same(st.missingRefs.join(), "la cuenta elegida", "la cuenta elegida ya no existe: se detecta y no se guarda");
    form.accountId = 1;                                                                  // la persona elige otra; el resto del formulario sigue igual
    await app.DB.syncGen();                                                              // (navegación explícita)
    await app.DB.add("transactions", expense(form.merchant, { amountCents: form.amount, accountId: form.accountId }));
    assert((await app.DB.getAll("transactions")).some((t) => t.merchant === "Cafetería Ejemplo" && t.amountCents === 4500));
  });
  await test("[C2.5] #7 operaciones automáticas y manuales concurrentes con una restauración: ningún gasto confirmado se pierde", async () => {
    for (let round = 0; round < 6; round++) {
      const { A, B } = makeShared(); await seedCurrent(A);
      await B.DB.syncGen();
      const acked = [];
      const manual = (app, label) => (async () => { for (let i = 0; i < 5; i++) { await sleep(round * 2 + i); try { await app.DB.add("transactions", expense(`${label}${i}`)); acked.push(`${label}${i}`); } catch (e) { if (e.code === "stale") { await app.DB.syncGen(); } else if (e.code !== "locked") throw e; } } })();
      const auto = (async () => { for (let i = 0; i < 4; i++) { await sleep(round + i); await A.DB.guarded(async (h) => { await h.add("transactions", expense(`auto${i}`)); acked.push(`auto${i}`); }, { fallback: null, waitMs: 3000 }); } })();
      const r = await Promise.allSettled([A.Backup.restore(backupFixture()), manual(A, "mA"), manual(B, "mB"), auto]);
      assert(r.slice(1).every((x) => x.status === "fulfilled"), "las escrituras solo pueden fallar con stale/locked: " + JSON.stringify(r.map((x) => x.reason && x.reason.message)));
      if (r[0].status === "rejected") assert(["changed", "busy"].includes(r[0].reason.code) || r[0].reason.code === "unresolved", "ronda " + round + ": " + r[0].reason.code);
      const have = await merchants(A);
      // Un gasto confirmado ANTES de que la restauración copiara el estado es reemplazado a propósito (queda en la copia de seguridad);
      // uno confirmado entre la copia y el commit haría fallar la restauración ("changed"); y uno posterior debe conservarse.
      const inCopy = r[0].status === "fulfilled" ? (await A.Backup._getSafetyCopy(r[0].value.safetyCopy.id)).data.transactions.map((t) => t.merchant) : [];
      for (const m of acked) assert(have.includes(m) || inCopy.includes(m), `ronda ${round}: el gasto confirmado «${m}» se perdió (ni está en los datos ni en la copia anterior)`);
      same(await A.DB.readRestoreMarker(), null, "no queda bloqueo");
    }
  });
  await test("[C2.5] #8 «Conservar lo que hay» NO borra la única copia recuperable: queda fijada y se puede recuperar", async () => {
    const { A, B } = makeShared(); await seedCurrent(A);
    const before = await dump(A);
    await holdRestore(A);
    const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
    await expire(async () => same((await B.Backup.resolveOnOpen()).status, "pending"));
    const p = await B.Backup.pendingOperation(); assert(p.copyId != null);
    const r = await B.Backup.resumePending("accept");
    same(r.status, "accepted"); same(r.pinnedCopyId, p.copyId);
    same(await B.DB.readRestoreMarker(), null); same(B.Backup.hasPending(), false);
    const listed = (await B.Backup.listSafetyCopies()).find((c) => c.id === p.copyId);
    assert(listed && listed.pinned === true, "la copia anterior debe seguir y estar fijada");
    // aunque se hagan muchas operaciones más (y se pode), la fijada no desaparece
    for (let i = 0; i < 9; i++) { await B.DB.syncGen(); await B.Backup.restore({ ...backupFixture(), meta: [{ key: "userName", value: "Otro " + i }] }); }
    CLOCK.t = Date.now() + 40 * 86400000;
    try { await B.Backup._prune(-1); } finally { CLOCK.t = null; }
    assert((await B.Backup.listSafetyCopies()).some((c) => c.id === p.copyId && c.pinned), "la copia fijada sobrevivió a la poda");
    await B.DB.syncGen(); await B.Backup.recoverSafetyCopy(p.copyId);
    same((await B.DB.readAllStores()).accounts.map((a) => a.name).sort().join(), (await A.DB.readAllStores()).accounts.map((a) => a.name).sort().join());
    assert((await accountNames(B)).includes("Cuenta Actual"), "los datos de ANTES se recuperaron");
  });
  await test("[C2.5] «Conservar lo que hay» sin la copia anterior: no acepta ni desbloquea (no hay forma segura de olvidar el diario)", async () => {
    const { A, B } = makeShared(); await seedCurrent(A); await holdRestore(A);
    const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
    await expire(async () => same((await B.Backup.resolveOnOpen()).status, "pending"));
    const p = await B.Backup.pendingOperation(); await B.Backup._deleteCopy(p.copyId);
    const e = await rejects(B.Backup.resumePending("accept"), "missing");
    assert(e.pending === true);
    assert(await B.DB.readRestoreMarker(), "sigue bloqueada");
    assert(await B.Backup.pendingOperation(), "el diario sigue");
  });
  await test("[C2.5] el marcador no es un dato del usuario: no sale en exportaciones, listas ni respaldos y no se puede escribir desde fuera", async () => {
    const { A, B } = makeShared(); await seedCurrent(A); await holdRestore(A);
    assert(await B.DB.readRestoreMarker());
    assert(!(await B.DB.exportAll()).meta.some((m) => m.key.startsWith("__")));
    assert(!(await B.DB.getAll("meta")).some((m) => m.key.startsWith("__")));
    await rejects(B.DB.setMeta("__restore", { opId: "x" }), undefined);
    const row = await B.DB.get("transactions", 1); await rawMainPut(B, "transactions", { ...row, attachment: bytesBlob("ZZZZZZZZZZZZZZZ") });
    await expire(async () => {
      const e = await rejects(B.Backup.restore(backupFixture()), "unresolved");
      assert(e.dataIntact === true);
    });
  });
  await test("[C2.5] escrituras sin sincronizar (arranque) solo respetan el bloqueo, y una escritura normal sin restauraciones funciona", async () => {
    const app = newApp(); await seedCurrent(app);
    same(app.DB.knownGen, undefined);
    await app.DB.add("transactions", expense("Normal"));
    await app.Backup.restore(backupFixture());
    await app.DB.add("transactions", expense("Normal 2"));      // sin sincronizar no hay generación "conocida" con la que comparar
    assert((await merchants(app)).includes("Normal 2"));
  });


  // =====================================================================================
  console.log("\n[R1] Formularios abiertos antes de una restauración: no pisan lo restaurado");
  const acctV1 = () => ({ name: "Cuenta vieja", type: "debit", bank: "Banco A", balanceCents: 99900, archived: false });
  // Respaldo cuya cuenta 1 conserva nombre y banco pero cambia el saldo (como una restauración de otra fecha)
  const fxR1 = (mut = (a) => a) => { const f = backupFixture(); f.accounts = [mut({ id: 1, name: "Cuenta vieja", type: "debit", bank: "Banco A", balanceCents: 5000, archived: false })]; f.transactions = []; f.collections = []; f.budgets = []; return f; };
  // Abre un "formulario" sobre la cuenta 1 en la pestaña `app`: sesión + copia del registro al abrir
  const openEdit = async (app, store = "accounts", id = 1) => { await app.DB.syncGen(); const session = await app.DB.openForm(); const original = app.DB.snapshot(await app.DB.get(store, id)); return { session, original }; };

  await test("[R1] #1 caso original: el segundo intento ya NO sobrescribe el saldo restaurado", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const { session, original } = await openEdit(A);
    same((await B.Backup.restore(fxR1())).status, "verified");                 // otra pestaña restaura (saldo pasa a $50.00)
    const edited = { ...original, bank: "Banco B" };                            // la persona SOLO cambia el banco (el saldo viaja intacto en el objeto viejo)
    // 1er intento: se rechaza y NO escribe nada
    const r1 = await A.FormGuard.edit(session, { store: "accounts", id: 1, original, edited, labels: { bank: "Banco" } });
    same(r1.ok, false); same((await A.DB.get("accounts", 1)).bank, "Banco A"); same((await A.DB.get("accounts", 1)).balanceCents, 5000);
    assert(A.toasts.some((t) => /No se guardó nada todavía/.test(t) && /Banco/.test(t)), "debía explicar qué se aplicará: " + A.toasts.join("|"));
    // 2º intento: ya revisado → aplica SOLO lo que la persona cambió y respeta lo restaurado
    const r2 = await A.FormGuard.edit(session, { store: "accounts", id: 1, original, edited, labels: { bank: "Banco" } });
    same(r2.ok, true);
    const now = await A.DB.get("accounts", 1);
    same(now.balanceCents, 5000, "el saldo restaurado NO se pisó con el viejo (99900)"); same(now.bank, "Banco B"); same(now.name, "Cuenta vieja");
  });
  await test("[R1] la secuencia original con la API directa tampoco funciona: el rechazo no actualiza la generación y un 2º intento sigue rechazado", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const { session, original } = await openEdit(A);
    await B.Backup.restore(fxR1());
    const gen0 = session.gen;
    for (let i = 0; i < 3; i++) await rejects(A.DB.put("accounts", { ...original, name: "Cuenta vieja" }, { gen: session.gen }), "stale");
    await rejects(A.DB.put("accounts", { ...original, name: "Cuenta vieja" }), "stale");                      // ambiente (generación de la pantalla)
    same(JSON.stringify(session.gen), JSON.stringify(gen0), "el formulario conserva SU generación");
    same((await A.DB.get("accounts", 1)).balanceCents, 5000);
  });
  await test("[R1] #2 conflicto: el usuario y la restauración cambiaron el mismo campo → decisión explícita; sin decisión no se guarda", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const { session, original } = await openEdit(A); const g0 = session.gen;
    await B.Backup.restore(fxR1());
    const edited = { ...original, balanceCents: 12345 };                         // la persona SÍ cambió el saldo (y la restauración también)
    A.confirmAnswer = false;
    for (let i = 0; i < 2; i++) {                                               // rechazar la decisión: nada se guarda y se vuelve a preguntar
      same((await A.FormGuard.edit(session, { store: "accounts", id: 1, original, edited, labels: { balanceCents: "Saldo" } })).ok, false);
    }
    same(A.confirms.length, 2); assert(/Saldo/.test(A.confirms[0]) && /\$123\.45/.test(A.confirms[0]) && /\$50\.00/.test(A.confirms[0]), A.confirms[0]);
    same((await A.DB.get("accounts", 1)).balanceCents, 5000, "sin decisión, lo restaurado queda intacto");
    same(JSON.stringify(session.gen), JSON.stringify(g0), "rechazar la decisión NO actualiza la generación del formulario");
    A.confirmAnswer = true;                                                      // decisión explícita: usar lo que escribió
    same((await A.FormGuard.edit(session, { store: "accounts", id: 1, original, edited, labels: { balanceCents: "Saldo" } })).ok, true);
    same((await A.DB.get("accounts", 1)).balanceCents, 12345);
  });
  await test("[R1] #3 registro eliminado por la restauración: no reaparece, el formulario se conserva y el aviso lo explica", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1()); await A.DB.add("accounts", { ...acctV1(), name: "Otra" });
    const { session, original } = await openEdit(A, "accounts", 2);
    const fx = fxR1(); await B.Backup.restore(fx);                              // el respaldo solo trae la cuenta 1
    const edited = { ...original, name: "Otra renombrada" };
    for (let i = 0; i < 2; i++) same((await A.FormGuard.edit(session, { store: "accounts", id: 2, original, edited })).ok, false);
    same(await A.DB.get("accounts", 2), undefined, "NO se vuelve a crear");
    assert(A.toasts.every((t) => /ya no existe/.test(t)) && A.toasts.length === 2);
    same(edited.name, "Otra renombrada", "lo escrito en el formulario no se tocó");
    // archivar y eliminar también lo respetan
    same(await A.FormGuard.gate(session, { record: { store: "accounts", id: 2, original } }), false);
    const e = await rejects(A.DB.update("accounts", 2, (a) => ({ ...a, archived: true })), "missing"); assert(e);
    same(await A.DB.get("accounts", 2), undefined);
  });
  await test("[R1] #4 edición de categorías y presupuestos (mismo mecanismo): conservan lo restaurado y aplican solo lo del usuario", async () => {
    const { A, B } = makeShared();
    await A.DB.add("categories", { name: "Comida", kind: "expense", icon: "🍔", isDefault: false });
    await A.DB.add("budgets", { categoryId: 1, monthKey: "2026-03", limitCents: 1000 });
    const cat = await openEdit(A, "categories"); const bud = await openEdit(A, "budgets");
    const fx = fxR1(); fx.categories = [{ id: 1, name: "Comida", kind: "expense", icon: "🍕", isDefault: false }, { id: 2, name: "Otra", kind: "expense" }]; fx.budgets = [{ id: 1, categoryId: 1, monthKey: "2026-03", limitCents: 7777 }];
    await B.Backup.restore(fx);
    // categoría: el usuario solo cambia el nombre; la restauración cambió el ícono
    const cEdited = { ...cat.original, name: "Comida fuera" };
    same((await A.FormGuard.edit(cat.session, { store: "categories", id: 1, original: cat.original, edited: cEdited })).ok, false);
    same((await A.FormGuard.edit(cat.session, { store: "categories", id: 1, original: cat.original, edited: cEdited })).ok, true);
    const c = await A.DB.get("categories", 1); same(c.name, "Comida fuera"); same(c.icon, "🍕", "el ícono restaurado se respeta");
    // presupuesto: el usuario no cambió el límite → se queda el restaurado; la categoría referenciada existe
    const bEdited = { ...bud.original, note: "x" };
    same((await A.FormGuard.edit(bud.session, { store: "budgets", id: 1, original: bud.original, edited: bEdited, refs: [["categories", 1, "la categoría"]] })).ok, false);
    same((await A.FormGuard.edit(bud.session, { store: "budgets", id: 1, original: bud.original, edited: bEdited, refs: [["categories", 1, "la categoría"]] })).ok, true);
    same((await A.DB.get("budgets", 1)).limitCents, 7777, "el límite restaurado no se pisó con 1000");
  });
  await test("[R1] #5 creación con referencias que ya no existen: se rechaza, se conserva el formulario y no se guarda nada", async () => {
    const { A, B } = makeShared(); await A.DB.add("categories", { name: "Comida", kind: "expense" });
    await A.DB.syncGen(); const session = await A.DB.openForm();
    const fx = fxR1(); fx.categories = []; await B.Backup.restore(fx);            // la categoría 1 desaparece
    let writes = 0;
    const attempt = () => A.FormGuard.create(session, { refs: [["categories", 1, "la categoría"]], write: async (gen) => { writes++; await A.DB.put("budgets", { categoryId: 1, monthKey: "2026-04", limitCents: 500 }, { gen }); } });
    same((await attempt()).ok, false); same((await attempt()).ok, false);          // ni el 1º ni el 2º intento guardan
    assert(A.toasts.every((t) => /la categoría ya no existe/.test(t)), A.toasts.join("|"));
    same((await A.DB.getAll("budgets")).length, 0);
    // con la referencia vigente: 1er intento rechazado y revisado, 2º guarda
    const B2 = makeShared(); await B2.A.DB.add("accounts", acctV1()); await B2.A.DB.syncGen(); const s2 = await B2.A.DB.openForm();
    await B2.B.Backup.restore(fxR1());
    const w = (gen) => B2.A.DB.put("transactions", { type: "expense", amountCents: 1, accountId: 1, date: "2026-03-01", merchant: "Nuevo" }, { gen });
    same((await B2.A.FormGuard.create(s2, { refs: [["accounts", 1, "la cuenta"]], write: w })).ok, false);
    same((await B2.A.FormGuard.create(s2, { refs: [["accounts", 1, "la cuenta"]], write: w })).ok, true);
    same((await B2.A.DB.getAll("transactions")).length, 1);
  });
  await test("[R1] #6 listas guardadas en meta (deudas, metas, préstamos): edición por 3 vías, registro eliminado no reaparece y no se pierde lo que otra pestaña agregó", async () => {
    const { A, B } = makeShared();
    await A.DB.setMeta("debts", [{ id: "d1", name: "Deuda", totalCents: 1000, monthlyCents: 100, payments: [] }, { id: "d2", name: "Otra", totalCents: 5, monthlyCents: 1, payments: [] }]);
    await A.DB.syncGen(); const session = await A.DB.openForm();
    const original = (await A.DB.getMeta("debts")).find((d) => d.id === "d1"); const o2 = (await A.DB.getMeta("debts")).find((d) => d.id === "d2");
    const f = fxR1(); f.meta = [{ key: "debts", value: [{ id: "d1", name: "Deuda", totalCents: 2000, monthlyCents: 100, payments: [{ id: "p1", amountCents: 50 }] }] }]; await B.Backup.restore(f);
    const edited = { ...original, name: "Deuda renombrada" };
    same((await A.FormGuard.edit(session, { metaKey: "debts", id: "d1", original, edited })).ok, false);
    same((await A.FormGuard.edit(session, { metaKey: "debts", id: "d1", original, edited })).ok, true);
    const d1 = (await A.DB.getMeta("debts")).find((d) => d.id === "d1");
    same(d1.name, "Deuda renombrada"); same(d1.totalCents, 2000, "el total restaurado se respeta"); same(d1.payments.length, 1, "el pago restaurado se conserva");
    same((await A.DB.getMeta("debts")).length, 1);
    // d2 fue eliminada por la restauración: no se recrea
    const s2 = await A.DB.openForm(); await B.DB.syncGen();
    await B.Backup.restore(f); await A.DB.syncGen(); const s3 = await A.DB.openForm();
    await B.Backup.restore({ ...f, meta: [{ key: "debts", value: [] }] });
    for (let i = 0; i < 2; i++) same((await A.FormGuard.edit(s3, { metaKey: "debts", id: "d2", original: o2, edited: { ...o2, name: "X" } })).ok, false);
    same((await A.DB.getMeta("debts")).length, 0, "no reaparece");
    // appendItem no pisa lo que otra pestaña agregó
    await A.DB.syncGen(); await B.DB.syncGen();
    await Promise.all([A.DB.appendItem("debts", { id: "a" }), B.DB.appendItem("debts", { id: "b" })]);
    same((await A.DB.getMeta("debts")).map((x) => x.id).sort().join(), "a,b");
  });
  await test("[R1] elemento de lista eliminado SIN restauración (otra pestaña): la edición no lo recrea", async () => {
    const { A, B } = makeShared();
    await A.DB.setMeta("debts", [{ id: "d1", name: "Deuda", totalCents: 1000, monthlyCents: 1, payments: [] }]);
    await A.DB.syncGen(); const session = await A.DB.openForm(); const original = (await A.DB.getMeta("debts"))[0];
    await B.DB.setMeta("debts", []);                                             // la otra pestaña la elimina (misma generación)
    for (let i = 0; i < 2; i++) same((await A.FormGuard.edit(session, { metaKey: "debts", id: "d1", original, edited: { ...original, name: "X" } })).ok, false);
    same((await A.DB.getMeta("debts")).length, 0, "no reaparece"); assert(A.toasts.every((t) => /ya no existe/.test(t)));
    const e = await rejects(A.DB.editItem("debts", "d1", original, { ...original, name: "X" }), "missing"); assert(e);
  });
  await test("[R1] #7 el usuario no pierde lo escrito: ninguna ruta de rechazo modifica el objeto del formulario ni cierra nada", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const { session, original } = await openEdit(A);
    await B.Backup.restore(fxR1(a => ({ ...a, name: "Cambiada por la restauración" })));
    const typed = { ...original, name: "Lo que escribí", bank: "Mi banco" }; const before = JSON.stringify(typed);
    A.confirmAnswer = false;
    const r = await A.FormGuard.edit(session, { store: "accounts", id: 1, original, edited: typed });
    same(r.ok, false); same(JSON.stringify(typed), before, "el objeto con lo escrito no cambió");
    same((await A.DB.get("accounts", 1)).name, "Cambiada por la restauración");
  });
  await test("[R1] edición concurrente SIN restauración: dos pestañas cambian campos distintos → ambos se conservan; el mismo campo → conflicto", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const a = await openEdit(A), b = await openEdit(B);
    await A.FormGuard.edit(a.session, { store: "accounts", id: 1, original: a.original, edited: { ...a.original, bank: "Banco A2" } });
    same((await B.FormGuard.edit(b.session, { store: "accounts", id: 1, original: b.original, edited: { ...b.original, name: "Nombre B" } })).ok, true);
    const now = await A.DB.get("accounts", 1); same(now.bank, "Banco A2"); same(now.name, "Nombre B");
    B.confirmAnswer = false;
    same((await B.FormGuard.edit(b.session, { store: "accounts", id: 1, original: b.original, edited: { ...b.original, bank: "Banco B3" } })).ok, false);
    same(B.confirms.length, 1); same((await A.DB.get("accounts", 1)).bank, "Banco A2");
  });
  await test("[R1] DB.update relee dentro de la transacción (archivar/restaurar) y respeta el bloqueo; la fusión no acepta objetos viejos", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    const stale = await A.DB.get("accounts", 1);
    await B.DB.put("accounts", { ...stale, balanceCents: 1 });
    await A.DB.update("accounts", 1, (a) => ({ ...a, archived: true }));
    const now = await A.DB.get("accounts", 1); same(now.archived, true); same(now.balanceCents, 1, "no escribió el objeto viejo");
    await holdRestore(A); await rejects(B.DB.update("accounts", 1, (a) => ({ ...a, archived: false })), "locked");
  });
  await test("[R1] session.guard fija la generación del formulario para las escrituras ambiente y la devuelve al terminar", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1());
    await A.DB.syncGen(); const session = await A.DB.openForm();
    await B.Backup.restore(fxR1()); const nav = await A.DB.syncGen();                          // la pestaña "navegó" y conoce la generación nueva…
    await rejects(session.guard(() => A.DB.put("accounts", { id: 1, name: "x", type: "debit", balanceCents: 1 })), "stale"); // …pero el formulario conserva la suya
    same(JSON.stringify(A.DB.knownGen), JSON.stringify(nav), "guard restauró la generación de la pantalla");
    await A.DB.put("accounts", { id: 1, name: "ok", type: "debit", balanceCents: 1 });   // fuera del guard, la pantalla (sincronizada) sí puede escribir
  });
  await test("[R1] gate: el movimiento editado cambió o ya no existe → no se guarda; sin cambios → se revisa, se actualiza la generación del formulario y se pide otro toque", async () => {
    const { A, B } = makeShared(); await A.DB.add("accounts", acctV1()); await A.DB.add("transactions", { type: "expense", amountCents: 100, accountId: 1, date: "2026-03-01", merchant: "Mov" });
    const { session, original } = await openEdit(A, "transactions");
    const f = fxR1(); f.transactions = [{ id: 1, type: "expense", amountCents: 100, accountId: 1, date: "2026-03-01", merchant: "Mov" }]; await B.Backup.restore(f);
    same(await A.FormGuard.gate(session, { refs: [["accounts", 1, "la cuenta"]], record: { store: "transactions", id: 1, original } }), false, "igual, pero se pide otro toque");
    same(await A.FormGuard.gate(session, { refs: [["accounts", 1, "la cuenta"]], record: { store: "transactions", id: 1, original } }), true);
    const o2 = await openEdit(A, "transactions");
    f.transactions = [{ id: 1, type: "expense", amountCents: 999, accountId: 1, date: "2026-03-01", merchant: "Mov" }]; await B.Backup.restore(f);
    same(await A.FormGuard.gate(o2.session, { record: { store: "transactions", id: 1, original: o2.original } }), false);
    same(await A.FormGuard.gate(o2.session, { record: { store: "transactions", id: 1, original: o2.original } }), false, "cambió: sigue bloqueado");
    assert(A.toasts.some((t) => /cambió porque se restauraron datos/.test(t)));
  });


  console.log(`\n${ok} bien, ${bad} mal`);
  process.exit(bad ? 1 : 0);
})();
