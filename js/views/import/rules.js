/**
 * import/rules.js — Reglas puras de la importación (sin pantalla): reparto de gastos compartidos, cambios de tarjeta, opciones de categoría.
 */

/** Reparto de un gasto compartido: [tu parte, parte de cada persona…]. Partes iguales o montos que tú pones */
function shareParts(row) {
  const ids = row.shareIds || [];
  const total = row.m.amountCents;
  if (!ids.length) return null;
  if (row.shareMode === "custom") {
    const eq = splitEvenly(total, ids.length + 1);
    const amounts = ids.map((id, i) => {
      const v = (row.shareAmounts || {})[id];
      return Number.isInteger(v) && v >= 0 ? v : eq[i + 1];
    });
    return [total - amounts.reduce((a, b) => a + b, 0), ...amounts];
  }
  return splitEvenly(total, ids.length + 1);
}

function cardChangeList(account, info) {
  const changes = [];
  if (info.limitCents && info.limitCents !== account.creditLimitCents) changes.push(`límite ${Money.format(info.limitCents)}`);
  const cutDay = info.cutDate ? DateUtil.parseISO(info.cutDate).getDate() : null;
  const dueDay = info.dueDate ? DateUtil.parseISO(info.dueDate).getDate() : null;
  if (cutDay && cutDay !== account.cutDay) changes.push(`corte día ${cutDay}`);
  if (dueDay && dueDay !== account.dueDay) changes.push(`pago límite día ${dueDay}`);
  return changes;
}

function categoryOptions(categories) {
  return categories.map((c) => ({ id: c.id, label: `${c.icon || ""} ${c.name}`.trim() }));
}

/** Descripciones genéricas de un banco ("Pago cuenta de tercero", "SPEI"…): no sirven para recordar una cuenta destino */
function isGenericTransferKey(key) {
  return /^(pago cuenta de tercero|pago cuenta tercero|transferencia|transferencias|interbancaria|transferencia interbancaria|spei enviado|spei recibido|spei|pago|abono|cargo|deposito|retiro)$/.test(String(key || "").trim());
}

/** Solo letras y números en minúsculas, sin acentos, separados por espacio */
function importNameTokens(x) {
  return String(x || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
}
/** ¿Dos nombres de comercio se parecen? (primera palabra igual y, si hay, la segunda) */
function importSameName(a, b) {
  const x = importNameTokens(a), y = importNameTokens(b);
  return !!(x.length && y.length && x[0] === y[0] && (x.length < 2 || y.length < 2 || x[1] === y[1]));
}

/** Compra a meses: "09 DE 12 MERCADO PAGO" -> { n: 9, total: 12 } (solo cargos) */
function parseCuota(m) {
  const c = /(\d{1,2})\s+DE\s+(\d{1,2})\s+/i.exec(String(m.rawDescription || ""));
  return c && m.kind === "charge" ? { n: parseInt(c[1], 10), total: parseInt(c[2], 10) } : null;
}

/** Cargo de la compra completa a meses ("TIENDA EJEMPLO 1 A 12 MESES S/I") -> clave del comercio, o null */
function msiPurchaseKey(m) {
  const raw = String(m.rawDescription || "");
  if (m.kind !== "charge" || !/\bA\s+\d{1,2}\s+MESES\b/i.test(raw)) return null;
  return StatementImporters.merchantKey(raw.split(";")[0].replace(/\s+A\s+\d{1,2}\s+MESES.*$/i, "")) || null;
}

/**
 * Gastos que ya registraste y que podrían ser este cargo del estado de cuenta (para unirlos en vez de duplicar).
 * Mismo monto cerca de la fecha; para domiciliados el monto puede variar hasta 25 por ciento; para cuotas a meses
 * también se busca la cuota que registraste aunque la fecha difiera.
 */
function findDupCandidates(m, manualTx, allTx) {
  const isDom = (t) => t.isRecurring || t.source === "recurring" || t.source === "domiciliado" || !!t.cycleId;
  const dayDiff = (t) => Math.abs(DateUtil.daysBetween(t.date, m.date));
  const named = (t) => importSameName(t.merchant, m.description) || importSameName(t.merchant, m.rawDescription);
  const candidates = manualTx
    .filter((t) => {
      const days = dayDiff(t);
      if (isDom(t) && named(t) && days <= 20 && Math.abs(t.amountCents - m.amountCents) <= t.amountCents * 0.25) return true;
      return t.amountCents === m.amountCents && days <= 3;
    })
    .sort((x, y) => dayDiff(x) - dayDiff(y));
  const cuota = parseCuota(m);
  if (cuota) {
    const have = new Set(candidates.map((c) => c.id));
    allTx
      .filter((t) => t.type === "expense" && !t.importKey && !have.has(t.id) && named(t))
      .filter((t) => {
        const noteN = /cuota\s*(\d{1,2})/i.exec(t.note || "");
        if (noteN && parseInt(noteN[1], 10) === cuota.n) return dayDiff(t) <= 120;
        return t.amountCents === m.amountCents && dayDiff(t) <= 45;
      })
      .forEach((t) => candidates.push(t));
  }
  return candidates;
}
