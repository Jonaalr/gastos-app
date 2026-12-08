/**
 * Pruebas de la lectura de capturas (js/capture.js): importes, errores de lectura (OCR), fechas
 * y detección de posibles duplicados. Todo con textos y datos ficticios, sin navegador.
 *   Uso:  node tests/capture.js
 */
const fs = require("fs"), path = require("path"), vm = require("vm");
const root = path.join(__dirname, "..");
const ctx = vm.createContext({ console, setTimeout, window: {}, document: {} });
// utils.js termina tocando el DOM; lo que se necesita (Money, DateUtil) ya quedó definido antes
try { vm.runInContext(fs.readFileSync(path.join(root, "js/utils.js"), "utf8") + "\nthis.Money = Money; this.DateUtil = DateUtil;", ctx); } catch (e) { /* sin DOM */ }
vm.runInContext(
  fs.readFileSync(path.join(root, "js/capture.js"), "utf8") +
    "\nthis.api = { parseCapture, captureFileDate, captureDupMatch, findCaptureDuplicate, describeCaptureTx, captureDupText };",
  ctx
);
const { parseCapture, captureFileDate, captureDupMatch, findCaptureDuplicate, describeCaptureTx, captureDupText } = ctx.api;

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else { fail++; console.log("  ✗", name, "\n     obtenido:", JSON.stringify(got), "\n     esperado:", JSON.stringify(want)); }
};
const NOW = new Date(2026, 11, 8, 12, 0, 0).getTime(); // 8 dic 2026, mediodía
const accts = [{ id: 1, name: "Revolut", type: "debit" }, { id: 2, name: "Banamex Costco", bank: "Banamex", type: "credit" }];
const P = (t, o = {}) => parseCapture(t, accts, { now: NOW, ...o });
const amt = (t) => { const r = P(t); return [r.amountCents, r.amountStatus]; };

console.log("Importes");
{
  const b = P("COSTCO BANAMEX\nRetiro/Compra COSTCO WHOLESALE Monto $1,234.50 el 07/12/2026 Auto. 123456");
  eq("banamex: monto", [b.amountCents, b.amountStatus], [123450, "ok"]);
  eq("banamex: comercio", b.merchant, "COSTCO WHOLESALE");
  eq("banamex: fecha leída", [b.date, b.dateSource], ["2026-12-07", "text"]);
  eq("banamex: cuenta", b.accountId, 2);
  const r = P("Revolut\nOXXO\nGastaste $85.00\nGastos de hoy $120.00");
  eq("revolut: monto (no toma 'gastos de hoy')", [r.amountCents, r.amountStatus], [8500, "ok"]);
  eq("revolut: comercio y cuenta", [r.merchant, r.accountId], ["OXXO", 1]);
}
eq("espacio como miles: $ 1 250.00", amt("Pagaste $ 1 250.00 en Walmart"), [125000, "ok"]);
eq("coma como miles: $1,250.00", amt("Pagaste $1,250.00 en Walmart"), [125000, "ok"]);
eq("espacio sin centavos: $5 000", amt("Pagaste $5 000 en Walmart"), [500000, "ok"]);
eq("coma decimal: $85,50", amt("Pagaste $85,50 en Oxxo"), [8550, "ok"]);
eq("sin espacio tras $: $98.40", amt("Cargo de $98.40"), [9840, "ok"]);

console.log("Errores de lectura (OCR)");
eq("O por 0 dentro del número: $1O5.00", amt("Gastaste $1O5.00 en Starbucks"), [10500, "ok"]);
eq("o minúscula por 0: $2oo.50", amt("Gastaste $2oo.50 en Starbucks"), [20050, "ok"]);
eq("l por 1: $l50.00", amt("Gastaste $l50.00 en Starbucks"), [15000, "ok"]);
eq("O en los centavos: $85.OO", amt("Gastaste $85.OO en Oxxo"), [8500, "ok"]);
eq("O por 0 con espacio de miles: $1 25O.00", amt("Pagaste $1 25O.00 en Walmart"), [125000, "ok"]);
eq("una palabra después de $ no es número: $Oxxo", amt("Pagaste en $Oxxo hoy"), [0, "none"]);
eq("'$ Ill' sin dígitos no es número", amt("Pagaste $ Ill hoy"), [0, "none"]);
eq("una palabra con O/l pegada no se une al monto: $85 Ooo", amt("Gastaste $85 Ooo"), [8500, "ok"]);
{
  const r = P("Revolut\nCOSTCO\nGastaste $85.00");
  eq("el texto normal no se 'corrige': el comercio conserva sus O", r.merchant, "COSTCO");
  eq("fecha con O: O7/12/2O26", P("Cargo $98.40 el O7/12/2O26").date, "2026-12-07");
}

console.log("Prioridad por palabra");
eq("TOTAL gana a SUBTOTAL e IVA", amt("TIENDA\nSUBTOTAL $450.00\nIVA $72.00\nTOTAL $522.00"), [52200, "ok"]);
eq("TOTAL sin signo $", amt("TIENDA\nSUBTOTAL 450.00\nIVA 72.00\nTOTAL 522.00"), [52200, "ok"]);
eq("IMPORTE sin signo", amt("Cargo\nIMPORTE: 98.40 MXN"), [9840, "ok"]);
eq("'Subtotal' sin $ no se toma como TOTAL", amt("SUBTOTAL 450.00"), [0, "none"]);
eq("solo un SUBTOTAL con $: no se da por bueno, se pide elegir", amt("SUBTOTAL $450.00"), [0, "pick"]);
eq("GASTASTE gana a 'gastos de hoy'", amt("Cinépolis Ahora\nGastaste $210.00 · Gastos de hoy $540.00"), [21000, "ok"]);
eq("saldo no se toma como gasto", amt("Saldo $5,000.00\nSpotify $129.00"), [12900, "ok"]);
eq("folio sin centavos no se toma", amt("Folio 123456\nTOTAL 98.40"), [9840, "ok"]);

console.log("Importes ambiguos");
{
  const two = P("Ticket $300.00 y $450.00");
  eq("dos importes sin palabra: hay que elegir", [two.amountCents, two.amountStatus, two.amountCandidates.map((c) => c.cents)], [0, "pick", [30000, 45000]]);
  const tt = P("Importe $500.00\nTotal $522.00");
  eq("dos con la misma prioridad: hay que elegir", [tt.amountCents, tt.amountStatus, tt.amountCandidates.length], [0, "pick", 2]);
  const odd = P("Compra por $1.250 en Soriana");
  eq("$1.250 es dudoso: ofrece 1.25 y 1,250", [odd.amountStatus, odd.amountCandidates.map((c) => c.cents)], ["pick", [125, 125000]]);
  const ok = P("Saldo $5,000.00\nSpotify $129.00");
  eq("el saldo ya no se ofrece como alternativa", ok.amountCandidates.map((c) => [c.cents, c.label]), [[12900, ""]]);
  const hoy = P("Abarrey Nogales\nGastaste $59.90 · Gastos de hoy $76.90");
  eq("«Gastos de hoy» no es alternativa: importe claro y una sola opción", [hoy.amountCents, hoy.amountStatus, hoy.amountCandidates.map((c) => c.cents)], [5990, "ok", [5990]]);
  const sub = P("TIENDA\nSUBTOTAL $450.00\nIVA $72.00\nTOTAL $522.00");
  eq("subtotal e IVA tampoco se ofrecen", sub.amountCandidates.map((c) => c.cents), [52200]);
  const solo = P("Saldo $5,000.00");
  eq("si lo único que hay es un saldo, se pide elegir (no se da por bueno)", [solo.amountCents, solo.amountStatus, solo.amountCandidates.length], [0, "pick", 1]);
  const real = P("Ticket $300.00 y $450.00\nGastos de hoy $900.00");
  eq("con ambigüedad real se ofrecen solo los posibles y no los acumulados", [real.amountStatus, real.amountCandidates.map((c) => c.cents)], ["pick", [30000, 45000]]);
  eq("sin importes", amt("Hola, ¿cómo estás?"), [0, "none"]);
  eq("importe cero se ignora", amt("Cargo $0.00"), [0, "none"]);
}

console.log("Fechas");
const D = (t, o) => { const r = P(t, o); return [r.date, r.dateSource]; };
eq("dd/mm/aaaa", D("Cargo $98.40 el 07/12/2026"), ["2026-12-07", "text"]);
eq("d/m/aa", D("Cargo $98.40 el 7/12/26"), ["2026-12-07", "text"]);
eq("dd-mm-aaaa", D("Cargo $98.40 el 07-12-2026"), ["2026-12-07", "text"]);
eq("dd.mm.aaaa", D("Cargo $98.40 el 07.12.2026"), ["2026-12-07", "text"]);
eq("aaaa-mm-dd", D("Cargo $98.40 2026-12-07"), ["2026-12-07", "text"]);
eq("7 dic 2026", D("Uber\nCargo $98.40\n7 dic 2026"), ["2026-12-07", "text"]);
eq("7 de diciembre de 2026", D("Cargo $98.40 el 7 de diciembre de 2026"), ["2026-12-07", "text"]);
eq("07-dic-26", D("Cargo $98.40 07-dic-26"), ["2026-12-07", "text"]);
eq("Dec 7, 2026", D("Charge $15.99 Dec 7, 2026"), ["2026-12-07", "text"]);
eq("sept con acento/punto: 3 sept. 2026", D("Cargo $98.40 3 sept. 2026"), ["2026-09-03", "text"]);
eq("sin año: 7 dic → el más reciente", D("Cargo $98.40 7 dic"), ["2026-12-07", "text"]);
eq("sin año y de fin de año: 28 dic cae en el año anterior", D("Cargo $98.40 28 dic"), ["2025-12-28", "text"]);
eq("la hora no se confunde con el año: 7 dic 14:30", D("Cargo $98.40 7 dic 14:30"), ["2026-12-07", "text"]);
eq("mes/día cuando no cabe de otra forma: 11/25/2026", D("Cargo $98.40 11/25/2026"), ["2026-11-25", "text"]);
eq("fecha futura se ignora (vence 25/12/2026)", D("Cargo $98.40 vence 25/12/2026"), ["2026-12-08", "today"]);
eq("día inválido se ignora (31/04/2026)", D("Cargo $98.40 31/04/2026"), ["2026-12-08", "today"]);
eq("12.50.30 no es fecha", D("Cargo $98.40 ref 12.50.30"), ["2026-12-08", "today"]);
{
  const amb = P("Soriana $300.00 el 10/11/2026");
  eq("10/11 con ambas lecturas recientes: dudosa y lo dice", [amb.dateSource, amb.date, /¿/.test(amb.dateNote)], ["text-ambiguous", "2026-11-10", true]);
  eq("03/12: la otra lectura (12 mar) no es reciente → no se molesta", D("Soriana $300.00 el 03/12/2026"), ["2026-12-03", "text"]);
  eq("05/05 no es ambigua", D("Soriana $300.00 el 05/05/2026"), ["2026-05-05", "text"]);
}
eq("sin fecha: hoy, estimada", D("Oxxo\nGastaste $85.00"), ["2026-12-08", "today"]);
eq("'ayer' se resuelve respecto a hoy y se marca como estimada", D("Oxxo\nGastaste $85.00 ayer"), ["2026-12-07", "relative"]);

console.log("Fecha de la captura (lastModified)");
const day = 86400000;
eq("hace 3 días, sin fecha en el texto: se usa y se marca", D("Oxxo\nGastaste $85.00", { fileTime: NOW - 3 * day }), ["2026-12-05", "file"]);
eq("hace 2 minutos: puede ser la hora de selección → hoy", D("Oxxo\nGastaste $85.00", { fileTime: NOW - 120000 }), ["2026-12-08", "today"]);
eq("hace 90 días: no es confiable", D("Oxxo\nGastaste $85.00", { fileTime: NOW - 90 * day }), ["2026-12-08", "today"]);
eq("del futuro: no es confiable", D("Oxxo\nGastaste $85.00", { fileTime: NOW + day }), ["2026-12-08", "today"]);
eq("sin dato (0): no se usa", D("Oxxo\nGastaste $85.00", { fileTime: 0 }), ["2026-12-08", "today"]);
eq("la fecha del texto gana a la del archivo", D("Oxxo $85.00 07/12/2026", { fileTime: NOW - 3 * day }), ["2026-12-07", "text"]);
eq("'ayer' respecto a la fecha del archivo", D("Oxxo\nGastaste $85.00 ayer", { fileTime: NOW - 3 * day }), ["2026-12-04", "relative"]);
eq("captureFileDate directo", [captureFileDate(NOW - 2 * day, NOW), captureFileDate(undefined, NOW), captureFileDate(NOW - 5 * 60000, NOW)], ["2026-12-06", null, null]);

console.log("Comercio y estado");
eq("comercio vacío = pendiente", P("Gastaste $85.00").merchantStatus, "pending");
eq("comercio normal = ok", P("OXXO\nGastaste $85.00").merchantStatus, "ok");
eq("comercio con importe pegado = dudoso", P("Compra $98.40 el 07/12/2026").merchantStatus, "guess");

console.log("Duplicados");
const mk = (o) => ({ type: "expense", amountCents: 8500, accountId: 1, date: "2026-12-08", merchant: "Oxxo", ...o });
const cand = mk({});
eq("mismo importe, cuenta, día y comercio → alta", captureDupMatch(cand, mk({}))?.level, "alta");
eq("el comercio ignora mayúsculas y acentos", captureDupMatch(mk({ merchant: "CINÉPOLIS" }), mk({ merchant: "cinepolis" }))?.level, "alta");
eq("'Oxxo' y 'Oxxo Centro' se consideran el mismo", captureDupMatch(cand, mk({ merchant: "Oxxo Centro" }))?.level, "alta");
eq("sin comercio en uno de los dos, misma cuenta y día → media", captureDupMatch(cand, mk({ merchant: "" }))?.level, "media");
eq("sin comercio en la captura, misma cuenta y día → media", captureDupMatch(mk({ merchant: "" }), mk({}))?.level, "media");
eq("mismo comercio y día, otra cuenta → media", captureDupMatch(cand, mk({ accountId: 2 }))?.level, "media");
eq("un día de diferencia, misma cuenta y comercio → media", captureDupMatch(cand, mk({ date: "2026-12-07" }))?.level, "media");
eq("un día de diferencia, misma cuenta, sin comercio → media", captureDupMatch(cand, mk({ date: "2026-12-09", merchant: "" }))?.level, "media");
// Falsos positivos que NO deben avisar
eq("otro importe → no", captureDupMatch(cand, mk({ amountCents: 8501 })), null);
eq("dos días de diferencia → no", captureDupMatch(cand, mk({ date: "2026-12-06" })), null);
eq("mismo importe pero comercios distintos (misma cuenta y día) → no", captureDupMatch(cand, mk({ merchant: "Starbucks" })), null);
eq("misma cuenta y día pero otra tienda conocida → no", captureDupMatch(mk({ merchant: "Soriana" }), mk({ merchant: "Walmart" })), null);
eq("otra cuenta y sin comercio en uno → no", captureDupMatch(cand, mk({ accountId: 2, merchant: "" })), null);
eq("un día de diferencia y otra cuenta → no", captureDupMatch(cand, mk({ accountId: 2, date: "2026-12-07" })), null);
eq("un día de diferencia y comercios distintos → no", captureDupMatch(cand, mk({ date: "2026-12-07", merchant: "Starbucks" })), null);
eq("sin importe → no", captureDupMatch(mk({ amountCents: 0 }), mk({ amountCents: 0 })), null);
eq("sin fecha → no", captureDupMatch(mk({ date: "" }), mk({})), null);
eq("comercios de 2 letras no se emparejan por inicio", captureDupMatch(mk({ merchant: "Ox" }), mk({ merchant: "Oxxo" })), null);

{
  const list = [
    mk({ id: 1, type: "income" }),
    mk({ id: 2, type: "transfer", toAccountId: 2 }),
    mk({ id: 3, date: "2026-12-07", merchant: "" }),
    mk({ id: 4 }),
    mk({ id: 5, amountCents: 100 }),
  ];
  const hit = findCaptureDuplicate(cand, list);
  eq("ignora ingresos y transferencias y prefiere la mejor coincidencia", [hit?.tx.id, hit?.level], [4, "alta"]);
  eq("sin coincidencias → null", findCaptureDuplicate(mk({ amountCents: 777 }), list), null);
  eq("lista vacía → null", findCaptureDuplicate(cand, []), null);
  eq("describe el movimiento", describeCaptureTx(mk({ id: 4 }), accts).startsWith("Oxxo · "), true);
  eq("texto de motivos", captureDupText({ reasons: ["mismo importe", "misma cuenta", "mismo día", "mismo comercio"] }), "Mismo importe, misma cuenta, mismo día y mismo comercio");
}

console.log(`\n${fail ? "FALLÓ" : "OK"} — ${pass} bien, ${fail} mal`);
process.exit(fail ? 1 : 0);
