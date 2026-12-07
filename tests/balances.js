/**
 * Pruebas de la atomicidad de movimientos + saldos (js/db.js DB.batch y las funciones de js/views/transaction-form.js).
 * Usan fake-indexeddb y SOLO datos inventados. Cada "pestaña" es un contexto independiente con SU PROPIA conexión a la misma base.
 *   Uso:  NODE_PATH=/ruta/a/node_modules node tests/balances.js
 */
let fdb;
try { fdb = require("fake-indexeddb"); } catch (e) { console.log("fake-indexeddb no está instalado: prueba omitida"); process.exit(0); }
const fs = require("fs"), path = require("path"), vm = require("vm");
const root = path.join(__dirname, "..");

/** Una "pestaña": db.js + backup.js + transaction-form.js (solo se usan sus funciones de guardado) con conexión propia */
function newTab(indexedDB) {
  const ctx = {
    console, window: {}, navigator: {}, crypto: require("crypto").webcrypto, Blob, atob, btoa, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval,
    indexedDB: indexedDB || new fdb.IDBFactory(), IDBKeyRange: fdb.IDBKeyRange, FileReader: class {}, DOMException,
  };
  ctx.self = ctx; vm.createContext(ctx);
  for (const f of ["js/db.js", "js/backup.js", "js/views/transaction-form.js"]) {
    const src = fs.readFileSync(path.join(root, f), "utf8") + "\ntry{globalThis.DB=DB;globalThis.Backup=Backup;}catch(e){}\ntry{globalThis.save=saveTransactionWithBalances;globalThis.del=deleteTransactionWithBalances;globalThis.applyDelta=applyBalanceDelta;}catch(e){}";
    vm.runInContext(src, ctx, { filename: f });
  }
  return ctx;
}
let ok = 0, bad = 0;
async function test(name, fn) { try { await fn(); ok++; console.log("  ✓", name); } catch (e) { bad++; console.log("  ✗", name, "\n     ", String(e && e.message || e).split("\n")[0]); } }
const assert = (c, m) => { if (!c) throw new Error(m || "falló la comprobación"); };
const same = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((m || "no coincide") + `\n      esperado: ${JSON.stringify(b)}\n      obtenido: ${JSON.stringify(a)}`); };
async function rejects(p, code) { try { await p; } catch (e) { if (code) assert(e.code === code, `se esperaba "${code}" y llegó "${e.code}": ${e.message}`); return e; } throw new Error("debía fallar y no falló"); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Hace que un método de IDBObjectStore falle (como una cuota agotada) cuando `when(store, n)` lo decide; n = veces que se llamó */
async function failing(method, when, fn) {
  const proto = fdb.IDBObjectStore.prototype, orig = proto[method]; let n = 0;
  proto[method] = function (...a) { n++; if (when(this.name, n, a)) throw Object.assign(new Error("cuota agotada (simulada)"), { name: "QuotaExceededError" }); return orig.apply(this, a); };
  try { return await fn(); } finally { proto[method] = orig; }
}
const exp = (extra = {}) => ({ type: "expense", amountCents: 1000, accountId: 1, categoryId: null, merchant: "Comercio Ejemplo", date: "2026-03-01", createdAt: "2026-03-01T00:00:00.000Z", ...extra });
const bal = async (t, id = 1) => (await t.DB.get("accounts", id)).balanceCents;
const txs = async (t) => (await t.DB.getAll("transactions")).map((x) => x.merchant + ":" + x.amountCents).sort();
async function seed(t, balances = [100000, 50000]) { for (const b of balances) await t.DB.add("accounts", { name: "Cuenta " + b, type: "debit", balanceCents: b, archived: false }); }
const withTabs = async (n, fn) => { const shared = new fdb.IDBFactory(); const tabs = Array.from({ length: n }, () => newTab(shared)); await seed(tabs[0]); return fn(...tabs); };
/** Hasta que todas las pestañas lean la cuenta (o pasen 80 ms) ninguna sigue: fuerza el cruce "las dos leen, las dos escriben" de la versión anterior */
function barrier(tabs) {
  let arrived = 0; const waiters = [];
  const release = () => waiters.splice(0).forEach((w) => w());
  for (const t of tabs) { const get = t.DB.get.bind(t.DB); t.DB.get = async (s, id) => { const r = await get(s, id); if (s === "accounts") { arrived++; if (arrived >= tabs.length) release(); else await Promise.race([new Promise((w) => waiters.push(w)), sleep(80)]); } return r; }; }
}

(async () => {
  console.log("[Atomicidad] el movimiento y sus saldos se guardan juntos o no se guarda nada");
  await test("guardar un gasto nuevo: si falla el saldo, no queda el movimiento", async () => withTabs(1, async (t) => {
    await failing("put", (s) => s === "accounts", async () => { await rejects(t.save(exp(), null)); });
    same(await txs(t), [], "el movimiento no debía quedar guardado"); same(await bal(t), 100000, "el saldo no debía cambiar");
  }));
  await test("editar un gasto: si falla guardar el movimiento, el saldo NO queda con la reversión aplicada", async () => withTabs(1, async (t) => {
    const id = await t.save(exp(), null); const previous = await t.DB.get("transactions", id); same(await bal(t), 99000);
    await failing("put", (s) => s === "transactions", async () => { await rejects(t.save({ ...previous, amountCents: 2500 }, previous)); });
    same(await bal(t), 99000, "el saldo debía seguir como estaba"); same((await t.DB.get("transactions", id)).amountCents, 1000);
  }));
  await test("transferencia: si falla la cuenta destino, ninguna cuenta ni el movimiento cambian", async () => withTabs(1, async (t) => {
    await failing("put", (s, n) => s === "accounts" && n >= 2, async () => { await rejects(t.save({ type: "transfer", amountCents: 3000, accountId: 1, toAccountId: 2, date: "2026-03-01", merchant: "" }, null)); });
    same([await bal(t, 1), await bal(t, 2)], [100000, 50000]); same(await txs(t), []);
  }));
  await test("eliminar: si falla borrar un cobro ligado, tampoco se borra el movimiento ni se toca el saldo", async () => withTabs(1, async (t) => {
    const colId = await t.DB.add("collections", { personId: 1, amountCents: 400, date: "2026-03-01" });
    const id = await t.save(exp({ split: { myShareCents: 600, participants: [{ personId: 1, shareCents: 400, collectionId: colId }] } }), null);
    const tx = await t.DB.get("transactions", id);
    await failing("delete", (s) => s === "collections", async () => { await rejects(t.del(tx)); });
    assert(await t.DB.get("transactions", id), "el movimiento no debía borrarse"); same(await bal(t), 99000); assert(await t.DB.get("collections", colId));
    await t.del(tx);                                                       // sin falla: todo junto
    same(await txs(t), []); same(await bal(t), 100000); same(await t.DB.get("collections", colId), undefined);
  }));

  console.log("\n[Concurrencia] dos pestañas con conexiones independientes no se pisan el saldo");
  await test("dos gastos a la vez (las dos leen antes de escribir): el saldo refleja los dos", async () => withTabs(2, async (A, B) => {
    barrier([A, B]);
    await Promise.all([A.save(exp({ amountCents: 1000, merchant: "A" }), null), B.save(exp({ amountCents: 2000, merchant: "B" }), null)]);
    same(await bal(A), 97000, "100000 − 1000 − 2000"); same(await txs(A), ["A:1000", "B:2000"]);
  }));
  await test("tormenta: 3 pestañas × 15 movimientos mezclados (gasto, ingreso, transferencia) → saldos exactos", async () => withTabs(3, async (A, B, C) => {
    let seedN = 7; const rnd = () => (seedN = (seedN * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const expect = [100000, 50000]; const jobs = [];
    for (const [tab, label] of [[A, "a"], [B, "b"], [C, "c"]]) {
      jobs.push((async () => { for (let i = 0; i < 15; i++) {
        await sleep(Math.floor(rnd() * 4)); const amt = 100 + Math.floor(rnd() * 900), k = Math.floor(rnd() * 3);
        const rec = k === 0 ? exp({ amountCents: amt, merchant: label + i }) : k === 1 ? { type: "income", amountCents: amt, accountId: 2, date: "2026-03-01", merchant: label + i } : { type: "transfer", amountCents: amt, accountId: 1, toAccountId: 2, date: "2026-03-01", merchant: label + i };
        if (k === 0) expect[0] -= amt; else if (k === 1) expect[1] += amt; else { expect[0] -= amt; expect[1] += amt; }
        await tab.save(rec, null);
      } })());
    }
    await Promise.all(jobs);
    same([await bal(A, 1), await bal(A, 2)], expect, "los saldos deben ser la suma exacta de todos los movimientos"); same((await A.DB.getAll("transactions")).length, 45);
  }));
  await test("dos pestañas editan el MISMO movimiento: la segunda no revierte dos veces (error 'txchanged' y nada se escribe)", async () => withTabs(2, async (A, B) => {
    const id = await A.save(exp({ amountCents: 500 }), null); const a = await A.DB.get("transactions", id), b = await B.DB.get("transactions", id);
    await A.save({ ...a, amountCents: 700 }, a);
    const before = [await bal(A), (await B.DB.get("transactions", id)).amountCents];
    const e = await rejects(B.save({ ...b, amountCents: 900 }, b), "txchanged");
    same([await bal(A), (await B.DB.get("transactions", id)).amountCents], before, "la segunda edición no debía escribir nada"); same(before, [99300, 700]);
    assert(e.message.length > 0);
  }));
  await test("editar y eliminar a la vez sobre el mismo movimiento: solo una gana y el saldo queda coherente", async () => withTabs(2, async (A, B) => {
    const id = await A.save(exp({ amountCents: 500 }), null); const a = await A.DB.get("transactions", id), b = await B.DB.get("transactions", id);
    const r = await Promise.allSettled([A.save({ ...a, amountCents: 800 }, a), B.del(b)]);
    same(r.filter((x) => x.status === "fulfilled").length, 1, "exactamente una operación debe ganar");
    const remaining = await A.DB.getAll("transactions"); same(await bal(A), 100000 - remaining.reduce((s, t) => s + t.amountCents, 0), "saldo = capital − movimientos que quedan");
  }));
  await test("el ajuste de saldo suelto (applyBalanceDelta) también es atómico entre pestañas", async () => withTabs(2, async (A, B) => {
    barrier([A, B]);
    await Promise.all([A.applyDelta({ type: "expense", amountCents: 300, accountId: 1 }, +1), B.applyDelta({ type: "expense", amountCents: 500, accountId: 1 }, +1)]);
    same(await bal(A), 99200);
  }));

  console.log("\n[Bloqueo y generación] se comprueban DENTRO de la transacción del lote");
  await test("restauración pendiente (bloqueo): no se guarda ni el movimiento ni el saldo", async () => withTabs(2, async (A, B) => {
    const fx = { exportedAt: "2026-01-01T00:00:00.000Z", version: 2, accounts: [{ id: 1, name: "R", type: "debit", balanceCents: 7000, archived: false }], categories: [], transactions: [], budgets: [], meta: [], people: [], collections: [] };
    B.Backup._checkPhotos = () => new Promise(() => {}); B.Backup.restore(fx).catch(() => {}); await sleep(300);
    await rejects(A.save(exp(), null), "locked"); same(await bal(A), 7000); same(await txs(A), []);
    await rejects(A.del({ id: 1, type: "expense", amountCents: 1, accountId: 1 }), "locked");
  }));
  await test("generación distinta (restauración en otra pestaña): se rechaza con 'stale' y no se toca el saldo restaurado", async () => withTabs(2, async (A, B) => {
    await A.DB.syncGen();
    const fx = { exportedAt: "2026-01-01T00:00:00.000Z", version: 2, accounts: [{ id: 1, name: "R", type: "debit", balanceCents: 7000, archived: false }], categories: [], transactions: [], budgets: [], meta: [], people: [], collections: [] };
    same((await B.Backup.restore(fx)).status, "verified");
    await rejects(A.save(exp(), null), "stale"); same(await bal(A), 7000); same(await txs(A), []);
    const s = await A.DB.openForm(); await rejects(s.guard(() => A.save(exp(), null)), undefined);   // y con la generación de un formulario viejo
  }));
  await test("DB.batch usa la misma comprobación que el resto: bloqueo y generación se leen en la transacción del lote (sin lectura previa)", async () => withTabs(1, async (t) => {
    const src = fs.readFileSync(path.join(root, "js/db.js"), "utf8");
    assert(/batch\(ops/.test(src) && /guardedWrite\(/.test(src.slice(src.indexOf("batch(ops"))), "batch debe usar guardedWrite");
    const gw = src.slice(src.indexOf("function guardedWrite"), src.indexOf("const DB = {"));
    assert(/get\(RESTORE_KEY\)/.test(gw) && /get\(GEN_KEY\)/.test(gw), "guardedWrite lee el marcador y la generación dentro de su transacción");
  }));

  console.log("\n[Compatibilidad] comportamientos que no cambian");
  await test("balanceApplied === false: se guarda el movimiento y el saldo no cambia (ni al editar ni al eliminar)", async () => withTabs(1, async (t) => {
    const id = await t.save(exp({ balanceApplied: false }), null); same(await bal(t), 100000);
    const tx = await t.DB.get("transactions", id); await t.save({ ...tx, amountCents: 4000 }, tx); same(await bal(t), 100000);
    await t.del(await t.DB.get("transactions", id)); same(await bal(t), 100000); same(await txs(t), []);
  }));
  await test("cuenta inexistente: se guarda el movimiento sin error y sin tocar otras cuentas", async () => withTabs(1, async (t) => {
    const id = await t.save(exp({ accountId: 99 }), null); assert(id); same([await bal(t, 1), await bal(t, 2)], [100000, 50000]);
    await t.del(await t.DB.get("transactions", id)); same(await txs(t), []);
  }));
  await test("transferencia: cuenta origen inexistente no ajusta el destino (como antes); destino inexistente sí ajusta el origen", async () => withTabs(1, async (t) => {
    await t.save({ type: "transfer", amountCents: 1000, accountId: 99, toAccountId: 2, date: "2026-03-01" }, null); same(await bal(t, 2), 50000);
    await t.save({ type: "transfer", amountCents: 1000, accountId: 1, toAccountId: 99, date: "2026-03-01" }, null); same(await bal(t, 1), 99000);
  }));
  await test("gasto, ingreso y transferencia ajustan como siempre; editar cambia de cuenta y tipo sin errores de saldo", async () => withTabs(1, async (t) => {
    const e = await t.save(exp({ amountCents: 1000 }), null); await t.save({ type: "income", amountCents: 400, accountId: 2, date: "2026-03-01" }, null);
    same([await bal(t, 1), await bal(t, 2)], [99000, 50400]);
    const tx = await t.DB.get("transactions", e); await t.save({ ...tx, type: "transfer", accountId: 1, toAccountId: 2, amountCents: 300 }, tx);
    same([await bal(t, 1), await bal(t, 2)], [99700, 50700], "se revirtió el gasto de 1000 y se aplicó la transferencia de 300");
    assert((await t.DB.get("transactions", e)).id === e, "conserva su id");
  }));
  await test("'previous' con campos NO financieros distintos (como en la importación) no cuenta como cambio", async () => withTabs(1, async (t) => {
    const id = await t.save(exp({ amountCents: 1000, note: "a" }), null); const stored = await t.DB.get("transactions", id);
    const old = { ...stored, note: "otra nota", importKey: "x" };                     // el llamador modificó campos no financieros antes
    await t.save({ ...stored, amountCents: 1500, note: "b" }, old); same(await bal(t), 98500);
  }));
  await test("'previous' con atributo calculado (refundedCents) no cuenta como cambio y un movimiento ya borrado → 'txchanged'", async () => withTabs(1, async (t) => {
    const id = await t.save(exp(), null); const prev = { ...(await t.DB.get("transactions", id)), refundedCents: 200 };
    await t.save({ ...prev, amountCents: 1200 }, prev); same(await bal(t), 98800);
    const gone = await t.DB.get("transactions", id); await t.del(gone); same(await bal(t), 100000);
    await rejects(t.del(gone), "txchanged"); same(await bal(t), 100000, "no se revierte dos veces");
  }));

  console.log(`\n${ok} bien, ${bad} mal`);
  process.exit(bad ? 1 : 0);
})();
