/**
 * Pruebas automáticas (sin dependencias): node tests/run.js
 * Cargan los mismos archivos que la app en un contexto de Node y revisan reglas importantes
 * con textos de ejemplo inventados (no hay datos personales aquí).
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const ctx = { console, window: {}, document: { documentElement: { dataset: {} }, addEventListener() {}, createElement() { return {}; } }, matchMedia: () => ({ matches: false, addEventListener() {} }), navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} } };
ctx.self = ctx;
vm.createContext(ctx);
// vm: `function` y `var` quedan como globales; `const`/`class` de nivel superior se exponen vía un puente
function load(file, expose = []) {
  let src = fs.readFileSync(path.join(root, file), "utf8");
  src += "\n" + expose.map((n) => `try{globalThis.${n}=${n};}catch(e){}`).join("\n");
  vm.runInContext(src, ctx, { filename: file });
}
load("js/utils.js", ["Money", "DateUtil", "splitEvenly", "uid"]);
for (const f of ["pdf-lines", "banamex-credit", "revolut-savings", "revolut-credit", "bbva-credit", "bbva-debit", "nu-debit", "nu-credit"]) load(`js/importers/${f}.js`);
load("js/importers/index.js");
load("js/views/import/rules.js");
const S = ctx.window.StatementImporters;
ctx.StatementImporters = S;

let ok = 0, bad = 0;
function test(name, fn) {
  try { fn(); ok++; console.log("  ✓", name); } catch (e) { bad++; console.log("  ✗", name, "\n     ", e.message); }
}
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || "no es igual"}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); }

console.log("Reglas de importación");
test("cuota 'N DE M' en un cargo", () => {
  eq(ctx.parseCuota({ kind: "charge", rawDescription: "09 DE 12 MERCADO PAGO ; Tarjeta Digital ***0000" }), { n: 9, total: 12 });
  eq(ctx.parseCuota({ kind: "refund", rawDescription: "09 DE 12 MERCADO PAGO" }), null, "un abono no es cuota");
  eq(ctx.parseCuota({ kind: "charge", rawDescription: "OXXO" }), null);
});
test("compra completa a meses reconoce el comercio", () => {
  eq(ctx.msiPurchaseKey({ kind: "charge", rawDescription: "TIENDA EJEMPLO 1 A 12 MESES S/I ; Tarjeta Digital ***0000" }), "tienda ejemplo");
  eq(ctx.msiPurchaseKey({ kind: "charge", rawDescription: "01 DE 12 TIENDA EJEMPLO 1 ; Tarjeta Digital ***0000" }), null);
});
test("la clave de la compra coincide con la de sus cuotas", () => {
  const cuota = { kind: "charge", rawDescription: "01 DE 12 TIENDA EJEMPLO 1", description: "Tienda Ejemplo 1" };
  eq(ctx.msiPurchaseKey({ kind: "charge", rawDescription: "TIENDA EJEMPLO 1 A 12 MESES S/I" }), S.merchantKey(cuota.description));
});
test("descripciones genéricas no se recuerdan como cuenta destino", () => {
  for (const k of ["pago cuenta de tercero", "spei", "transferencia", "abono"]) eq(ctx.isGenericTransferKey(k), true, k);
  eq(ctx.isGenericTransferKey("mi hermana"), false);
});
test("duplicado: mismo monto y fecha cercana", () => {
  const m = { date: "2026-11-10", amountCents: 12000, description: "Oxxo", rawDescription: "OXXO" };
  const tx = [{ id: 1, type: "expense", date: "2026-11-11", amountCents: 12000, merchant: "Oxxo" }, { id: 2, type: "expense", date: "2026-11-30", amountCents: 12000, merchant: "Oxxo" }];
  eq(ctx.findDupCandidates(m, tx, tx).map((t) => t.id), [1]);
});
test("duplicado: domiciliado con monto distinto (hasta 25%)", () => {
  const m = { date: "2026-11-13", amountCents: 14000, description: "Telmex", rawDescription: "TELMEX" };
  const tx = [{ id: 1, type: "expense", date: "2026-11-10", amountCents: 12000, merchant: "Telmex", isRecurring: true }];
  eq(ctx.findDupCandidates(m, tx, tx).map((t) => t.id), [1]);
});
test("duplicado: cuota registrada a mano con otra fecha", () => {
  const m = { kind: "charge", date: "2026-09-04", amountCents: 20000, description: "Mercado Pago", rawDescription: "09 DE 12 MERCADO PAGO ; Tarjeta Digital ***0000" };
  const tx = [{ id: 7, type: "expense", date: "2026-09-20", amountCents: 20000, merchant: "Mercado Pago", note: "Cuota 9 de 12", source: "installment" }];
  eq(ctx.findDupCandidates(m, [], tx).map((t) => t.id), [7]);
});
test("reparto compartido: partes iguales y montos distintos", () => {
  eq(ctx.shareParts({ m: { amountCents: 10000 }, shareIds: [1, 2] }).reduce((a, b) => a + b, 0), 10000);
  const custom = ctx.shareParts({ m: { amountCents: 600000 }, shareIds: [5], shareMode: "custom", shareAmounts: { 5: 450000 } });
  eq(custom, [150000, 450000]);
});
test("cambios de tarjeta solo si algo cambia", () => {
  eq(ctx.cardChangeList({ creditLimitCents: 100, cutDay: 4, dueDay: 24 }, { limitCents: 100, cutDate: "2026-12-04", dueDate: "2026-12-24" }), []);
  eq(ctx.cardChangeList({ creditLimitCents: 100, cutDay: 4, dueDay: 24 }, { limitCents: 200, cutDate: "2026-12-04", dueDate: "2026-12-24" }).length, 1);
});

console.log("Lector BBVA crédito (texto inventado)");
// Número de tarjeta FICTICIO, armado por partes para que no exista como texto en el archivo
const FAKE_CARD = ["4000", "0000", "0000", "0001"].join("");
const bbvaCredit = (totalCargos, totalAbonos) => [
  "BBVA", "TARJETA ORO BBVA (ORO)", "Número de tarjeta: " + FAKE_CARD,
  "Periodo: 05-nov-2026 al 04-dic-2026", "Fecha de corte: 04-dic-2026",
  "Fecha límite de pago:1 jueves, 24-dic-2026", "Pago para no generar intereses:2 $500.00", "Pago mínimo:4 $500.00",
  "Límite de crédito: $211,600.00",
  "DESGLOSE DE MOVIMIENTOS",
  "CARGOS,COMPRAS Y ABONOS REGULARES(NO A MESES)",
  "23-nov-2026 23-nov-2026 BMOVIL.PAGO TDC - $100.00",
  "13-nov-2026 17-nov-2026 TIENDA EJEMPLO 1 A 12 MESES S/I ; Tarjeta Digital ***0000 + $6,000.00",
  "15-nov-2026 17-nov-2026 25 BONIF. EJEMPLO.COM EBF 1/2 ; Tarjeta Digital ***0000 - $150.00",
  "15-nov-2026 17-nov-2026 25 BONIF. EJEMPLO.COM EBF 2/2 ; Tarjeta Digital ***0000 - $1,350.00",
  "04-dic-2026 07-dic-2026 01 DE 12 TIENDA EJEMPLO 1 ; Tarjeta Digital ***0000 + $500.00",
  `TOTAL CARGOS ${totalCargos}`, `TOTAL ABONOS ${totalAbonos}`,
];
const BBVA = ctx.window.BbvaCreditImporter || require(path.join(root, "js/importers/bbva-credit.js"));
test("detecta y cuadra con TOTAL en mayúsculas", () => {
  const lines = bbvaCredit("$6,500.00", "-$1,600.00");
  eq(BBVA.detect(lines), true);
  const r = BBVA.parse(lines);
  eq(r.reconciliation.ok, true, "debe cuadrar");
  eq(r.movements.length, 5);
});
test("avisa cuando NO cuadra", () => {
  const r = BBVA.parse(bbvaCredit("$7,000.00", "-$1,600.00"));
  eq(r.reconciliation.ok, false);
});
test("clasifica pagos, abonos y cargos", () => {
  const kinds = BBVA.parse(bbvaCredit("$6,500.00", "-$1,600.00")).movements.map((m) => m.kind);
  eq(kinds, ["payment", "charge", "refund", "refund", "charge"]);
});

console.log("Archivos de la app");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");
const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).filter((x) => !/^https?:/.test(x));
test("cada script de index.html existe", () => {
  const missing = scripts.filter((f) => !fs.existsSync(path.join(root, f)));
  eq(missing, [], "faltan archivos");
});
test("cada script de index.html está en la caché sin conexión (sw.js)", () => {
  const missing = scripts.filter((f) => !sw.includes(`"./${f}"`));
  eq(missing, [], "faltan en sw.js");
});
test("todos los archivos de js/ están cargados en index.html", () => {
  const all = [];
  for (const d of ["js", "js/views", "js/views/import", "js/importers"]) for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith(".js")) all.push(`${d}/${f}`);
  eq(all.filter((f) => !scripts.includes(f)), [], "archivos sin cargar");
});

console.log(`\n${ok} bien, ${bad} mal`);
process.exit(bad ? 1 : 0);
