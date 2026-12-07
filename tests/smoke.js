/**
 * Prueba de humo con un navegador simulado (jsdom): dibuja cada panel de la pantalla de revisión
 * con datos de ejemplo para detectar errores al mostrar. Es opcional: si no está jsdom, se omite.
 *   Uso:  NODE_PATH=/ruta/a/node_modules node tests/smoke.js
 */
let JSDOM;
try { ({ JSDOM } = require("jsdom")); } catch (e) { console.log("jsdom no está instalado: prueba omitida"); process.exit(0); }
const fs = require("fs"), path = require("path"), vm = require("vm");
const root = path.join(__dirname, "..");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { runScripts: "outside-only", url: "https://example.test/" });
const w = dom.window;
w.localStorage.clear();
const files = ["js/utils.js", "js/icons.js", "js/importers/pdf-lines.js", "js/importers/banamex-credit.js", "js/importers/revolut-savings.js", "js/importers/revolut-credit.js", "js/importers/bbva-credit.js", "js/importers/bbva-debit.js", "js/importers/nu-debit.js", "js/importers/nu-credit.js", "js/importers/index.js", "js/views/import/rules.js", "js/views/import/sheets.js", "js/views/import/row-panels.js"];
// Los scripts del navegador comparten ámbito: se juntan en uno solo
const code = files.map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n;\n");
const probe = `
  const out = {};
  const people = [{ id: 1, name: "Persona A" }, { id: 2, name: "Persona B" }];
  const accounts = [{ id: 1, name: "BBVA Débito", type: "debit" }, { id: 2, name: "Efectivo", type: "cash" }, { id: 3, name: "Tarjeta Oro", type: "credit" }];
  const m = { kind: "charge", date: "2026-11-13", amountCents: 600000, description: "Tienda Ejemplo 1", rawDescription: "01 DE 12 TIENDA EJEMPLO 1" };
  const row = { i: 0, m, importKey: "k#1", selected: true, shared: true, shareIds: [1], shareMode: "custom", shareAmounts: { 1: 450000 }, sharePaid: { 1: 2 }, cuota: { n: 1, total: 12 } };
  const state = { accountId: 1, rows: [row], parsed: { info: { bank: "BBVA" } }, allowRe: false };
  const noop = () => {};
  const t = [];
  const check = (name, fn) => { try { const r = fn(); t.push([name, true, r === null ? "null" : "ok"]); } catch (e) { t.push([name, false, e.message]); } };
  check("compartido", () => buildSharePanel(row, { activeAccounts: accounts, peopleList: people, personPayAcc: {}, renderReviewKeepScroll: noop, state }));
  const dupRow = { ...row, shared: false, dup: { label: "Parecido", candidates: [{ id: 9, merchant: "Tienda Ejemplo", date: "2026-11-13", amountCents: 600000, accountId: 1 }] }, dupOpen: true };
  check("duplicado", () => buildDupPanel(dupRow, { _cc: false, expenseCategories: [], linkedId: null, renderReviewKeepScroll: noop, state }));
  const payRow = { ...row, payLink: true, shared: false };
  check("pago", () => buildPayPanel(payRow, { payTargets: () => [], payTargetsNow: [], renderReviewKeepScroll: noop }));
  const rRow = { ...row, shared: false, refund: true, reimburse: true, reimburseKind: "person", m: { ...m, kind: "refund", description: "Spei recibido" } };
  check("reembolso", () => buildReimbursePanel(rRow, { openExpensePicker: noop, peopleList: people, reimburseCandidates: () => [], renderReviewKeepScroll: noop }));
  const xRow = { ...row, shared: false, transfer: true };
  check("transferencia", () => buildXferPanel(xRow, { accounts, renderReviewKeepScroll: noop, xferCands: [{ id: 5, date: "2026-11-13", accountId: 1, toAccountId: 2, amountCents: 600000, merchant: "Transf" }] }));
  check("cuota", () => buildCuotaHint(row, { counted: true, installmentPlans: [], m, state }));
  JSON.stringify(t);
`;
const res = JSON.parse(vm.runInContext ? (() => { const c = vm.createContext(w); return vm.runInContext(code + "\n" + probe, c); })() : "[]");
let bad = 0;
for (const [name, ok, msg] of res) { console.log(ok ? "  ✓" : "  ✗", `panel ${name}`, ok ? "" : msg); if (!ok) bad++; }
console.log(`\n${res.length - bad} bien, ${bad} mal`);
process.exit(bad ? 1 : 0);
