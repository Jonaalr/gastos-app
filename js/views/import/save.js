/**
 * import/save.js — Guardado de los movimientos del estado de cuenta que no son un gasto normal:
 * reembolsos de una persona, pagos de préstamos/deudas y reembolsos de un gasto.
 * Reciben la cuenta del estado (accountId) y no dependen de la pantalla.
 */

// ---------- Guardar ----------
/** Abono de una persona: cobro + reembolso. Ya está en el saldo (viene del estado de cuenta). */
async function saveImportedReimbursement(accountId, r, batch, now) {
  let personId = r.personId;
  if (!personId) personId = await DB.add("people", { name: r.newPersonName.trim(), createdAt: now });
  const person = await DB.get("people", personId);
  const note = [r.comment && r.comment.trim(), r.m.rawDescription.replace(/\s+/g, " ")].filter(Boolean).join(" · ");
  const colId = await DB.add("collections", {
    personId,
    amountCents: r.m.amountCents,
    method: "transfer",
    date: r.m.date,
    note,
    accountId: accountId,
    cycleId: null,
    createdAt: now,
  });
  const txId = await saveTransactionWithBalances({
    type: "income",
    amountCents: r.m.amountCents,
    accountId: accountId,
    toAccountId: null,
    categoryId: null,
    merchant: `Reembolso · ${person ? person.name : "Persona"}`,
    note,
    date: r.m.date,
    isRecurring: false,
    recurringDay: null,
    attachment: null,
    source: "reembolso",
    reimbursement: true,
    collectionId: colId,
    pendingSplit: false,
    importKey: r.importKey,
    importBatch: batch,
    balanceApplied: false,
    createdAt: now,
  });
  const saved = await DB.get("collections", colId);
  saved.reimbursementTxId = txId;
  await DB.put("collections", saved);
}

/** Pago de un préstamo (te pagaron) o abono a una deuda: une el movimiento a un pago que ya existe o lo registra */
async function saveImportedLoanOrDebtPayment(accountId, r, batch, now) {
  const income = !!r.refund;
  const key = income ? "loans" : "debts";
  const list = await DB.getMeta(key, []);
  const target = list.find((x) => String(x.id) === String(r.payId));
  const name = target ? target.name : income ? "préstamo" : "deuda";
  const note = [r.comment && r.comment.trim(), r.m.rawDescription.replace(/\s+/g, " ")].filter(Boolean).join(" · ");
  const existingPay = target && r.payMode === "existing" ? (target.payments || []).find((p) => p.id === r.payExistingId) : null;

  // Abono a una deuda ya reflejado como gasto: ese gasto es el movimiento
  if (!income && existingPay && existingPay.transactionId) {
    const tx = await DB.get("transactions", existingPay.transactionId);
    if (tx && !tx.importKey) {
      tx.importKey = r.importKey;
      tx.importBatch = batch;
      tx.note = [tx.note, ...[r.m.rawDescription.replace(/\s+/g, " ")].filter((x) => !(tx.note || "").includes(x))].filter(Boolean).join(" · ");
      await DB.put("transactions", tx);
      existingPay.importKey = r.importKey;
      await DB.setMeta(key, list);
      return;
    }
  }
  const txId = await DB.add("transactions", {
    type: income ? "income" : "expense",
    amountCents: r.m.amountCents,
    accountId: accountId,
    toAccountId: null,
    categoryId: null,
    merchant: income ? `Pago de préstamo · ${name}` : `Abono: ${name}`,
    note: note || (income ? "Pago de préstamo" : "Abono a deuda"),
    date: r.m.date,
    isRecurring: false,
    recurringDay: null,
    attachment: null,
    split: null,
    source: income ? "prestamo" : "debt",
    reimbursement: income, // lo que te pagan de un préstamo no es ingreso
    pendingSplit: false,
    importKey: r.importKey,
    importBatch: batch,
    balanceApplied: false, // el saldo del banco ya lo incluye
    createdAt: now,
  });
  if (target) {
    if (existingPay) {
      existingPay.importKey = r.importKey;
      if (!income) existingPay.transactionId = txId;
    } else {
      target.payments = [...(target.payments || []), income
        ? { id: uid(), date: r.m.date, amountCents: r.m.amountCents, accountId: accountId, importKey: r.importKey }
        : { id: uid(), date: r.m.date, amountCents: r.m.amountCents, note, accountId: accountId, transactionId: txId, importKey: r.importKey }];
    }
    await DB.setMeta(key, list);
  }
}

/** Reembolso (o cargo eliminado) de un gasto: se liga a ese gasto y no cuenta como ingreso */
async function saveImportedRefundOfExpense(accountId, r, targetId, batch, now) {
  const target = await DB.get("transactions", targetId);
  await DB.add("transactions", {
    type: "income",
    amountCents: r.m.amountCents,
    accountId: accountId,
    toAccountId: null,
    categoryId: null,
    merchant: `Reembolso · ${target ? target.merchant || "gasto" : "gasto"}`,
    note: [r.comment && r.comment.trim(), r.m.rawDescription.replace(/\s+/g, " ")].filter(Boolean).join(" · "),
    date: r.m.date,
    isRecurring: false,
    recurringDay: null,
    attachment: null,
    source: "reembolso",
    reimbursement: true,
    reimbursesTxId: targetId,
    pendingSplit: false,
    importKey: r.importKey,
    importBatch: batch,
    balanceApplied: false,
    createdAt: now,
  });
}
