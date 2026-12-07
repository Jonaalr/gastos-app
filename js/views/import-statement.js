/**
 * import-statement.js — Importar movimientos desde un estado de cuenta en PDF.
 *
 * Flujo: elegir cuenta y PDF -> el PDF se lee AQUÍ, en el teléfono (no se sube a ningún lado)
 * -> pantalla de revisión (categoría por movimiento, duplicados marcados) -> guardar.
 * Los movimientos importados son historial: NO modifican el saldo de la cuenta.
 */

let pdfjsPromise = null;

/** Carga pdf.js solo cuando se necesita (pesa ~1.8 MB y no hace falta para abrir la app) */
function loadPdfJs() {
  if (!pdfjsPromise) {
    const base = new URL("vendor/pdfjs/", document.baseURI).href;
    pdfjsPromise = import(base + "pdf.min.js").then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = base + "pdf.worker.min.js";
      return mod;
    });
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}

function askPdfPassword(wasWrong) {
  return new Promise((resolve) => {
    const backdrop = el("div", { class: "sheet-backdrop" });
    const sheet = el("div", { class: "sheet" });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    sheet.innerHTML = `
      <div class="sheet-header"><h2>PDF protegido</h2></div>
      <div class="form-group">
        <label>${wasWrong ? "Contraseña incorrecta, intenta de nuevo" : "Escribe la contraseña del estado de cuenta"}</label>
        <input type="password" id="f-pdfpass" autocomplete="off">
      </div>
      <div class="btn-row">
        <button class="btn btn-secondary" id="f-pdfcancel">Cancelar</button>
        <button class="btn" id="f-pdfok">Abrir</button>
      </div>`;
    const done = (value) => { backdrop.remove(); resolve(value); };
    sheet.querySelector("#f-pdfok").addEventListener("click", () => done(sheet.querySelector("#f-pdfpass").value));
    sheet.querySelector("#f-pdfcancel").addEventListener("click", () => done(null));
    setTimeout(() => sheet.querySelector("#f-pdfpass").focus(), 50);
  });
}

async function readPdfLines(file) {
  const pdfjs = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({ data, verbosity: 0 });
  task.onPassword = async (updatePassword, reason) => {
    const password = await askPdfPassword(reason === 2);
    if (password === null) task.destroy();
    else updatePassword(password);
  };
  const doc = await task.promise;
  try {
    return await PdfLines.extractLines(doc);
  } finally {
    try { await task.destroy(); } catch (e) { /* liberar memoria; si falla no importa */ }
  }
}

function categoryOptions(categories) {
  return categories.map((c) => ({ id: c.id, label: `${c.icon || ""} ${c.name}`.trim() }));
}

async function renderImportStatement(root, params) {
  Router.guard = null;
  const [accounts, categories, allTx, memory, installmentPlans, transferMemory, peopleList, loansList, debtsList, personPayAcc, msiCountedList, skipKeysList] = await Promise.all([
    DB.getAll("accounts"),
    DB.getAll("categories"),
    DB.getAll("transactions"),
    DB.getMeta("merchantCategories", {}),
    DB.getMeta("installments", []),
    DB.getMeta("transferAccounts", {}),
    DB.getAll("people"),
    DB.getMeta("loans", []),
    DB.getMeta("debts", []),
    DB.getMeta("personPayAccount", {}), // personId -> cuenta donde te pagó la última vez
    DB.getMeta("msiCounted", []), // "cuenta|comercio" de compras a meses cuyo gasto ya se contó completo (sus cuotas no son gasto)
    DB.getMeta("importSkipKeys", []), // movimientos del estado consumidos sin crear gasto (cuotas ya contadas)
  ]);
  peopleList.sort((a, b) => a.name.localeCompare(b.name));
  const activeAccounts = accounts.filter((a) => !a.archived).sort(accountPickerCompare);
  const expenseCategories = categories.filter((c) => c.kind === "expense");
  const creditAccounts = activeAccounts.filter((a) => a.type === "credit");
  // Tarjeta destino de un pago: la que se nombra en la descripción ("Pago a tarjeta de crédito Nu" → Nu); si no, la primera
  const normTxt = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const guessCardForPayment = (m) => {
    const text = " " + normTxt(`${m.description} ${m.rawDescription || ""}`).replace(/[^a-z0-9]+/g, " ") + " ";
    const hit = creditAccounts.find((a) => {
      const words = [a.bank, ...String(a.name || "").split(/\s+/)].map((w) => normTxt(w).replace(/[^a-z0-9]+/g, "")).filter((w) => w.length >= 2 && !["credito", "debito", "tarjeta"].includes(w));
      return words.some((w) => text.includes(" " + w + " "));
    });
    if (hit) return hit.id;
    // Si no nombra ninguna: la tarjeta de crédito del mismo banco que el estado de cuenta (BBVA débito -> BBVA crédito)
    const stmtAcc = accounts.find((a) => a.id === state.accountId);
    const bankWords = [stmtAcc && stmtAcc.bank, stmtAcc && String(stmtAcc.name || "").split(/\s+/)[0], state.parsed && state.parsed.info && state.parsed.info.bank]
      .map((w) => normTxt(w).replace(/[^a-z0-9]+/g, "")).filter((w) => w.length >= 2);
    const sameBank = creditAccounts.find((a) => {
      const words = [a.bank, String(a.name || "").split(/\s+/)[0]].map((w) => normTxt(w).replace(/[^a-z0-9]+/g, "")).filter((w) => w.length >= 2);
      return words.some((w) => bankWords.includes(w));
    });
    return (sameBank || creditAccounts[0] || {}).id || null;
  };
  // Descripciones tan genéricas que sirven para cualquier persona ("Pago cuenta de tercero"): no se recuerda a qué cuenta fueron
  const isGenericTransferKey = (key) => /^(pago cuenta de tercero|pago cuenta tercero|transferencia|transferencias|interbancaria|transferencia interbancaria|spei enviado|spei recibido|spei|pago|abono|cargo|deposito|retiro)$/.test(String(key || "").trim());
  let catOptions = categoryOptions(expenseCategories);
  const incomeCategories = categories.filter((c) => c.kind === "income");
  let incomeCatOptions = categoryOptions(incomeCategories);

  const preselected = parseInt(params.get("account") || "0", 10) || null;
  const state = {
    accountId: preselected || (activeAccounts.find((a) => a.type === "credit") || activeAccounts[0] || {}).id || null,
    importer: null,
    parsed: null,
    rows: [],
    updateCard: false,
  };

  root.appendChild(
    el("div", { class: "topbar", style: "align-items:center;justify-content:flex-start;" }, [
      el("button", { type: "button", class: "import-back", "aria-label": "Regresar a Estados de cuenta", onclick: () => Router.navigate("/statements") }, "‹"),
      el("div", {}, [el("h1", {}, "Importar estado de cuenta"), el("div", { class: "subtitle" }, "El PDF se lee en tu teléfono, no se sube a ningún lado")]),
    ])
  );

  if (activeAccounts.length === 0) {
    root.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "empty-state" }, "Primero crea la cuenta o tarjeta a la que pertenece el estado de cuenta."),
        el("button", { class: "btn", onclick: () => Router.navigate("/accounts") }, "Ir a Cuentas"),
      ])
    );
    return;
  }

  // ---------- Paso 1: archivo (la cuenta se detecta sola y tú confirmas) ----------
  const accountSelect = el("select", { id: "imp-account" }, activeAccounts.map((a) => el("option", { value: a.id }, accountPickerLabel(a))));
  accountSelect.value = state.accountId;
  const fileInput = el("input", { type: "file", id: "imp-file", accept: "application/pdf,.pdf", style: "display:none;" });
  const status = el("div", { class: "field-hint", style: "margin-top:10px;" });
  const confirmBox = el("div", { style: "display:none;margin-top:12px;" });
  const changeBox = el("div", { style: "display:none;margin-top:12px;" }, [
    el("div", { class: "form-group" }, [el("label", {}, "¿A qué cuenta pertenece?"), accountSelect]),
    el("button", { class: "btn", id: "imp-use-account" }, "Usar esta cuenta"),
  ]);
  // Formatos agrupados: tarjetas de crédito y cuentas de débito
  const formatGroups = {};
  for (const imp of StatementImporters.list) {
    const parts = String(imp.label).split(" · ");
    const bank = parts[0];
    const kind = parts[1] || "Otros";
    (formatGroups[kind] = formatGroups[kind] || new Set()).add(bank);
  }
  const formatsBox = el("div", { class: "field-hint", style: "margin-top:14px;" },
    Object.entries(formatGroups).map(([kind, banks]) =>
      el("div", { style: "margin-top:4px;" }, `${kind.charAt(0).toUpperCase()}${kind.slice(1)}: ${[...banks].join(", ")}`)
    )
  );
  const pickCard = el("div", { class: "card" }, [
    el("button", { class: "btn", id: "imp-pick" }, "Elegir estado de cuenta (PDF)"),
    fileInput,
    status,
    confirmBox,
    changeBox,
    el("div", { class: "field-hint", style: "margin-top:14px;" }, "Formatos que reconozco:"),
    formatsBox,
  ]);
  root.appendChild(pickCard);
  const reviewBox = el("div", { id: "imp-review" });
  root.appendChild(reviewBox);


  accountSelect.addEventListener("change", () => {
    state.accountId = parseInt(accountSelect.value, 10);
  });
  // Confirmar la cuenta (detectada o elegida) y mostrar la revisión
  function useAccount() {
    confirmBox.style.display = "none";
    changeBox.style.display = "none";
    prepareRows();
    renderReview();
  }
  changeBox.querySelector("#imp-use-account").addEventListener("click", useAccount);
  root.querySelector("#imp-pick").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    reviewBox.innerHTML = "";
    confirmBox.style.display = "none";
    changeBox.style.display = "none";
    state.parsed = null;
    status.textContent = "Leyendo estado de cuenta…";
    try {
      const lines = await readPdfLines(file);
      if (lines.filter((l) => l.trim() && l !== "\f").length < 5) {
        status.textContent = "Este PDF no tiene texto (parece una foto o un escaneo), así que no puedo leerlo todavía.";
        return;
      }
      const importer = StatementImporters.detect(lines);
      if (!importer) {
        status.textContent = "Todavía no reconozco el formato de este estado de cuenta. Envíame un ejemplo de ese banco y lo agrego.";
        return;
      }
      const parsed = importer.parse(lines);
      state.lines = lines; // para guardar el avance y poder retomarlo
      if (parsed.movements.length === 0) {
        status.textContent = "Reconocí el estado de cuenta pero no encontré movimientos.";
        return;
      }
      state.importer = importer;
      state.parsed = parsed;
      // Detectar la cuenta: la que ya tiene el mismo número de tarjeta, o tu débito si es cuenta de débito
      let detected = activeAccounts.find((a) => parsed.info.last4 && a.statementLast4 === parsed.info.last4) || null;
      if (!detected && parsed.info.accountType === "debit") detected = activeAccounts.find((a) => a.type === "debit") || null;
      status.textContent = "";
      if (detected) {
        state.accountId = detected.id;
        accountSelect.value = detected.id;
        confirmBox.innerHTML = "";
        confirmBox.style.display = "block";
        confirmBox.appendChild(el("div", { class: "form-group" }, `Detecté que es tu cuenta: ${accountPickerLabel(detected)}. ¿Es la correcta?`));
        confirmBox.appendChild(el("div", { style: "display:flex;gap:10px;" }, [
          el("button", { class: "btn", id: "imp-ok-account", style: "flex:1;" }, "Sí, es esta"),
          el("button", { class: "btn btn-secondary", id: "imp-change-account", style: "flex:1;" }, "No, cambiar"),
        ]));
        confirmBox.querySelector("#imp-ok-account").addEventListener("click", useAccount);
        confirmBox.querySelector("#imp-change-account").addEventListener("click", () => {
          confirmBox.style.display = "none";
          changeBox.style.display = "block";
        });
      } else {
        // No la detecté: elige tú la cuenta
        changeBox.style.display = "block";
        status.textContent = "No pude detectar a qué cuenta pertenece. Elígela abajo.";
      }
    } catch (err) {
      console.error(err);
      status.textContent = err && err.name === "PasswordException" ? "No se pudo abrir: contraseña incorrecta." : "No pude leer ese archivo. ¿Es un PDF de estado de cuenta?";
    }
  });

  // ---------- Preparar filas (categorías y duplicados) ----------
  function prepareRows() {
    const { info, movements } = state.parsed;
    const importedKeys = new Set([...allTx.filter((t) => t.importKey).map((t) => t.importKey), ...skipKeysList]);
    const manualTx = allTx.filter((t) => t.accountId === state.accountId && t.type === "expense" && !t.importKey);
    const seen = {};

    // Compras a meses que el estado de cuenta muestra ("10 DE 12"): se sugieren y tú confirmas
    // Un estado viejo (cuota menor o igual a la que ya llevas) no cambia nada del plan: queda sin marcar
    state.installments = StatementImporters.installmentsFromMovements(movements).map((p) => {
      const ex = installmentPlans.find((x) => x.key === p.key && x.accountId === state.accountId);
      return { ...p, checked: !(ex && (ex.paidMonths || 0) >= p.current) };
    });

    state.rows = movements
      .filter((m) => m.kind !== "payment")
      .map((m, i) => {
        const base = `${info.last4}|${m.date}|${m.amountCents}|${StatementImporters.merchantKey(m.rawDescription)}`;
        seen[base] = (seen[base] || 0) + 1;
        const importKey = `${base}#${seen[base]}`;

        let dup = null;
        if (importedKeys.has(importKey)) dup = { label: "Ya importado" };
        else if (m.kind === "charge") {
          // Mismo monto cerca de la fecha; para domiciliados (cargos que se repiten) se acepta hasta 20 días de diferencia si el nombre se parece
          const tokens = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
          const sameName = (a, b) => { const x = tokens(a), y = tokens(b); return x.length && y.length && x[0] === y[0] && (x.length < 2 || y.length < 2 || x[1] === y[1]); };
          const isDom = (t) => t.isRecurring || t.source === "recurring" || t.source === "domiciliado" || !!t.cycleId;
          const candidates = manualTx
            .filter((t) => {
              const days = Math.abs(DateUtil.daysBetween(t.date, m.date));
              const named = sameName(t.merchant, m.description) || sameName(t.merchant, m.rawDescription);
              // Domiciliado: el monto puede haber cambiado un poco (hasta 25%) respecto a lo que registraste
              if (isDom(t) && named && days <= 20 && Math.abs(t.amountCents - m.amountCents) <= t.amountCents * 0.25) return true;
              return t.amountCents === m.amountCents && days <= 3;
            })
            .sort((x, y) => Math.abs(DateUtil.daysBetween(x.date, m.date)) - Math.abs(DateUtil.daysBetween(y.date, m.date)));
          // Compra a meses ("09 DE 12 ..."): también se busca la cuota que registraste con "Registrar cuota" o a mano, aunque la fecha difiera
          const cm = /(\d{1,2})\s+DE\s+(\d{1,2})\s+/i.exec(String(m.rawDescription || ""));
          if (cm) {
            const n = parseInt(cm[1], 10);
            const have = new Set(candidates.map((c) => c.id));
            allTx.filter((t) => t.type === "expense" && !t.importKey && !have.has(t.id) && (sameName(t.merchant, m.description) || sameName(t.merchant, m.rawDescription)))
              .filter((t) => {
                const days = Math.abs(DateUtil.daysBetween(t.date, m.date));
                const noteN = /cuota\s*(\d{1,2})/i.exec(t.note || "");
                if (noteN && parseInt(noteN[1], 10) === n) return days <= 120;
                return t.amountCents === m.amountCents && days <= 45;
              })
              .forEach((t) => candidates.push(t));
          }
          if (candidates.length) dup = { label: `Parecido a uno que ya registraste (${DateUtil.formatShort(candidates[0].date)})`, candidates };
        }

        // Pago a la tarjeta de crédito: transferencia con su tarjeta destino.
        // Otros movimientos: transferencia entre tus cuentas si lo marcaste antes para ese comercio.
        const cardPayment = m.kind === "transfer";
        const tkey = StatementImporters.merchantKey(m.description);
        const rememberedId = isGenericTransferKey(tkey) ? null : transferMemory[tkey];
        const remembered = !cardPayment && rememberedId && activeAccounts.some((a) => a.id === rememberedId) ? rememberedId : null;
        const transfer = cardPayment || !!remembered;
        const refund = m.kind === "refund" && !transfer;
        return {
          i,
          m,
          importKey,
          dup,
          msiKey: (() => { const raw = String(m.rawDescription || ""); if (m.kind !== "charge" || !/\bA\s+\d{1,2}\s+MESES\b/i.test(raw)) return null; return StatementImporters.merchantKey(raw.split(";")[0].replace(/\s+A\s+\d{1,2}\s+MESES.*$/i, "")) || null; })(),
          cuota: (() => { const c = /(\d{1,2})\s+DE\s+(\d{1,2})\s+/i.exec(String(m.rawDescription || "")); return c && m.kind === "charge" ? { n: parseInt(c[1], 10), total: parseInt(c[2], 10) } : null; })(),
          already: importedKeys.has(importKey), // este mismo movimiento ya se importó antes
          selected: false, // al abrir, nada seleccionado: marcas solo los que quieras importar
          refund,
          transfer,
          cardPayment,
          toAccountId: cardPayment ? guessCardForPayment(m) : remembered,
          categoryId: refund || transfer ? null : StatementImporters.suggestCategoryId(m.description, expenseCategories, memory),
          manual: false,
          shared: false,
          dupChoice: null, // id del gasto tuyo con el que lo relacionas · "other" = no se relaciona
          dupOpen: false, // panel de revisión abierto
          reimburse: false, // abono de una persona: reembolso (no ingreso)
          personChoice: "", // "" | id de persona | "__new"
          personId: null,
          newPersonName: "",
        };
      });

    // ¿Conviene ofrecer actualizar la tarjeta? Solo si este estado es MÁS RECIENTE que el último
    // que importaste para esta tarjeta. Los estados de meses pasados no cambian el corte ni el pago.
    const account = activeAccounts.find((a) => a.id === state.accountId);
    const isCredit = !!account && account.type === "credit";
    const lastCut = account && account.statementCutDate;
    state.staleStatement = isCredit && !!info.cutDate && !!lastCut && info.cutDate <= lastCut;
    const isNewest = !state.staleStatement;
    state.cardChanges = isCredit && isNewest ? cardChangeList(account, info) : [];
    state.updateCard = false; // siempre desmarcada: la decides tú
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

  // ---------- Borrador: el avance se guarda en este dispositivo para retomarlo si se recarga la página ----------
  const DRAFT_KEY = "gastos.importDraft.v1";
  const SKIP_FIELDS = new Set(["m", "dup", "i", "importKey", "already"]);
  function saveDraft() {
    if (!state.parsed || !state.lines || !state.rows.length) return;
    try {
      const rows = {};
      for (const r of state.rows) {
        const o = {};
        for (const [k, v] of Object.entries(r)) {
          if (SKIP_FIELDS.has(k)) continue;
          try { JSON.stringify(v); o[k] = v; } catch (e) { /* no se guarda lo que no se puede serializar */ }
        }
        rows[r.importKey] = o;
      }
      const draft = {
        savedAt: new Date().toISOString(),
        accountId: state.accountId,
        lines: state.lines,
        rows,
        installments: (state.installments || []).map((p) => ({ key: p.key, checked: p.checked })),
        updateCard: !!state.updateCard,
        summary: `${state.parsed.info.bank} · ${state.parsed.info.cardName}${state.parsed.info.last4 ? " ···" + state.parsed.info.last4 : ""}`,
        period: state.parsed.info.periodStart && state.parsed.info.periodEnd ? `${DateUtil.formatShort(state.parsed.info.periodStart)} – ${DateUtil.formatShort(state.parsed.info.periodEnd)}` : "",
        selected: state.rows.filter((r) => r.selected).length,
        total: state.rows.length,
      };
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch (e) { /* si no cabe o no hay almacenamiento, simplemente no se guarda */ }
  }
  let draftTimer = null;
  function scheduleSave() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 400); }
  function clearDraft() { clearTimeout(draftTimer); try { localStorage.removeItem(DRAFT_KEY); } catch (e) { /* nada */ } }
  function loadDraft() { try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || "null"); } catch (e) { return null; } }
  ["input", "change", "click"].forEach((ev) => reviewBox.addEventListener(ev, scheduleSave));

  // Se vuelve a leer el estado de cuenta con la versión actual de la app y se encima lo que ya habías decidido
  function resumeDraft(draft) {
    const importer = StatementImporters.detect(draft.lines);
    const parsed = importer ? importer.parse(draft.lines) : null;
    if (!parsed || !parsed.movements.length) { clearDraft(); status.textContent = "No pude retomar ese avance. Vuelve a elegir el estado de cuenta."; return false; }
    state.importer = importer;
    state.parsed = parsed;
    state.lines = draft.lines;
    state.accountId = activeAccounts.some((a) => a.id === draft.accountId) ? draft.accountId : state.accountId;
    accountSelect.value = state.accountId;
    prepareRows();
    for (const r of state.rows) {
      const saved = draft.rows && draft.rows[r.importKey];
      if (saved && !(r.already && !state.allowRe)) Object.assign(r, saved);
    }
    for (const p of state.installments || []) {
      const sp = (draft.installments || []).find((x) => x.key === p.key);
      if (sp) p.checked = sp.checked;
    }
    state.updateCard = !!draft.updateCard && state.cardChanges.length > 0;
    return true;
  }

  // ¿Quedó una importación a medias?
  const pendingDraft = loadDraft();
  if (pendingDraft && pendingDraft.lines) {
    const when = pendingDraft.savedAt ? new Date(pendingDraft.savedAt).toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    const draftCard = el("div", { class: "card imp-already", id: "imp-draft" }, [
      el("div", { style: "font-weight:700;margin-bottom:4px;" }, "Tienes una importación sin terminar"),
      el("div", { class: "field-hint" }, `${pendingDraft.summary}${pendingDraft.period ? " · " + pendingDraft.period : ""} · ${pendingDraft.selected} de ${pendingDraft.total} movimientos marcados${when ? " · guardado " + when : ""}`),
    ]);
    const go2 = el("button", { type: "button", class: "btn", style: "margin-top:10px;width:100%;", id: "imp-draft-resume" }, "Continuar donde iba");
    const drop = el("button", { type: "button", class: "imp-dup-btn", style: "margin-top:8px;width:100%;", id: "imp-draft-drop" }, "Descartar y empezar de nuevo");
    go2.addEventListener("click", () => { if (resumeDraft(pendingDraft)) { draftCard.remove(); renderReview(); } });
    drop.addEventListener("click", () => { clearDraft(); draftCard.remove(); });
    draftCard.append(go2, drop);
    root.insertBefore(draftCard, pickCard);
  }

  // ---------- Paso 2: revisión ----------
  function renderReview() {
    // Ya hay movimientos revisados: avisar antes de salir de la pantalla
    Router.guard = { active: true, message: "Vas a salir de la importación. Tu avance queda guardado en este dispositivo y podrás retomarlo al volver. ¿Salir?" };
    reviewBox.innerHTML = "";
    const { info, reconciliation, warnings, movements } = state.parsed;
    const payments = movements.filter((m) => m.kind === "payment");
    const period = info.periodStart && info.periodEnd ? `${DateUtil.formatShort(info.periodStart)} – ${DateUtil.formatShort(info.periodEnd)} ${DateUtil.parseISO(info.periodEnd).getFullYear()}` : "";

    // Resumen
    const summary = el("div", { class: "card" }, [
      el("div", { class: "flex-between" }, [
        el("div", {}, [el("div", { class: "title", style: "font-weight:700;" }, `${info.bank} · ${info.cardName}${info.last4 ? " ···" + info.last4 : ""}`), el("div", { class: "meta text-dim", style: "font-size:12px;margin-top:2px;" }, period)]),
      ]),
      el(
        "div",
        { class: `imp-check-badge ${reconciliation.ok ? "ok" : "warn"}` },
        reconciliation.ok
          ? `Cuadra con tu estado de cuenta · cargos ${Money.format(reconciliation.expectedCharges)}`
          : `No cuadra con los totales del estado de cuenta (leí cargos ${Money.format(reconciliation.parsedCharges)}${reconciliation.expectedCharges !== null ? " de " + Money.format(reconciliation.expectedCharges) : ""}). Revisa la lista antes de importar.`
      ),
      ...warnings.map((w) => el("div", { class: "field-hint", style: "color:var(--warn);" }, w)),
    ]);

    if (state.cardChanges.length) {
      const chk = el("input", { type: "checkbox", id: "imp-updatecard" });
      chk.checked = state.updateCard;
      chk.addEventListener("change", () => { state.updateCard = chk.checked; });
      summary.appendChild(
        el("label", { class: "checkbox-row", style: "margin-top:12px;" }, [
          chk,
          el("span", { style: "font-size:13px;" }, `Actualizar mi tarjeta con este estado (más reciente): ${state.cardChanges.join(" · ")}`),
        ])
      );
    } else if (state.staleStatement) {
      summary.appendChild(
        el("div", { class: "field-hint", style: "margin-top:12px;" }, "Este estado es más antiguo que el último que importaste para esta tarjeta, así que no cambio su día de corte ni de pago.")
      );
    }
    reviewBox.appendChild(summary);

    // Aviso: este estado de cuenta (o parte de él) ya se importó antes
    const nAlready = state.rows.filter((r) => r.already).length;
    if (nAlready) {
      const all = nAlready === state.rows.length;
      // ¿Cuándo y desde qué estado entraron? (para que puedas comprobar que sí es el mismo)
      const keyed = new Set(state.rows.filter((r) => r.already).map((r) => r.importKey));
      const prev = allTx.filter((t) => keyed.has(t.importKey));
      const batches = [...new Set(prev.map((t) => t.importBatch).filter(Boolean))];
      const dates = prev.map((t) => (t.createdAt || "").slice(0, 10)).filter(Boolean).sort();
      const origin = `Entraron${dates.length ? ` el ${DateUtil.formatShort(dates[0])}` : ""}${batches.length ? ` desde el estado ${batches.map((b) => b.replace(/^.*-(\d{4}-\d{2}-\d{2}|s\/f)$/, "corte $1")).join(", ")}` : " (sin marca de estado de cuenta)"}.`;
      const box = el("div", { class: "card imp-already" }, [
        el("div", { style: "font-weight:700;margin-bottom:4px;" }, all ? "Este estado de cuenta ya lo importaste" : `${nAlready} de ${state.rows.length} movimientos ya los importaste`),
        el("div", { class: "field-hint" }, state.allowRe
          ? "Los ya importados están habilitados: si los vuelves a importar quedarán duplicados."
          : all
            ? "No hace falta importarlo otra vez: quedarían todos los cargos duplicados. Los movimientos están bloqueados."
            : "Esos quedaron bloqueados para no duplicarlos; solo se importarán los nuevos."),
        el("div", { class: "field-hint", style: "margin-top:4px;" }, origin),
      ]);
      const toggle = el("button", { type: "button", class: "imp-dup-btn", style: "margin-top:8px;" }, state.allowRe ? "Volver a bloquear los ya importados" : "Importar de todos modos");
      toggle.addEventListener("click", () => { state.allowRe = !state.allowRe; if (!state.allowRe) state.rows.forEach((r) => { if (r.already) r.selected = false; }); renderReviewKeepScroll(); });
      box.appendChild(toggle);
      reviewBox.appendChild(box);
    }

    const installBox = renderInstallmentBox();
    if (installBox) reviewBox.appendChild(installBox);

    // Lista de movimientos
    const head = el("div", { class: "section-header" }, [
      el("div", { class: "section-heading" }, `Movimientos (${state.rows.length})`),
      el("div", {}, [
        el("button", { class: "link-btn", onclick: () => setAll(true) }, "Todos"),
        el("span", { class: "text-dim" }, "  ·  "),
        el("button", { class: "link-btn", onclick: () => setAll(false) }, "Ninguno"),
      ]),
    ]);
    reviewBox.appendChild(head);

    const list = el("div", { class: "card imp-list" });
    for (const row of state.rows) list.appendChild(renderRow(row));
    reviewBox.appendChild(list);

    // Pagos (informativo)
    if (payments.length) {
      const total = payments.reduce((s, m) => s + m.amountCents, 0);
      const details = el("details", { class: "card imp-payments" }, [
        el("summary", {}, `Movimientos entre tus propias cuentas y cajitas (${payments.length}) · ${Money.format(total)} · no se importan`),
        el("div", { class: "field-hint", style: "margin:8px 0;" }, "Son transferencias a o desde tus otras cuentas y movimientos de tus cajitas; si los registras desde la cuenta de origen, importarlos aquí los contaría dos veces."),
        ...payments.map((m) => el("div", { class: "imp-pay-row" }, [el("span", {}, `${DateUtil.formatShort(m.date)} · ${m.description}`), el("span", {}, Money.format(m.amountCents))])),
      ]);
      reviewBox.appendChild(details);
    }

    // Barra inferior
    const bar = el("div", { class: "imp-bar" }, [el("div", { class: "imp-bar-info", id: "imp-bar-info" }), el("button", { class: "btn", id: "imp-go" }, "Importar")]);
    reviewBox.appendChild(bar);
    bar.querySelector("#imp-go").addEventListener("click", doImport);
    refreshBar();
    scheduleSave();
  }

  /** Tarjeta con las compras a meses detectadas: cuota en la que vas y total de cuotas */
  function renderInstallmentBox() {
    const plans = state.installments || [];
    if (!plans.length) return null;
    const items = plans.map((p) => {
      const existing = installmentPlans.find((x) => x.key === p.key && x.accountId === state.accountId);
      const remaining = p.total - p.current;
      const paid = existing ? existing.paidMonths || 0 : 0;
      const status = existing
        ? paid >= p.current
          ? `Ya tienes esta compra a meses y va en la cuota ${paid} de ${existing.totalMonths}: este estado trae la ${p.current}, es anterior y no cambia nada (no cuenta como pago extra)`
          : `Ya tienes esta compra a meses (va en la cuota ${paid}): avanzará a la cuota ${p.current} de ${p.total}`
        : `Nueva compra a meses: cuota ${p.current} de ${p.total}`;
      const countedPlan = msiCountedList.includes(`${state.accountId}|${p.key}`) || state.rows.some((o) => o.msiKey === p.key && (o.selected || o.already));
      const chk = el("input", { type: "checkbox" });
      chk.checked = p.checked;
      chk.addEventListener("change", () => { p.checked = chk.checked; });
      return el("label", { class: "checkbox-row imp-plan" }, [
        chk,
        el("span", { style: "font-size:13px;" }, [
          el("div", { style: "font-weight:600;" }, p.name),
          el("div", { class: "field-hint" }, `${countedPlan ? "El gasto ya se cuenta completo en la compra; las cuotas solo avanzan la cuenta de cuotas. " : ""}${status} · ${Money.format(p.monthlyCents)} al mes ${existing && paid >= p.current ? "" : ` · faltan ${remaining} ${remaining === 1 ? "cuota" : "cuotas"}`}`),
        ]),
      ]);
    });
    return el("div", { class: "card" }, [
      el("div", { class: "section-heading", style: "margin-bottom:6px;" }, "Compras a meses detectadas"),
      el("div", { class: "field-hint", style: "margin-bottom:8px;" }, "Esto solo actualiza en qué cuota vas; el cargo de la cuota se importa abajo como un gasto más. Nunca retrocede."),
      ...items,
    ]);
  }

  /** Gastos a los que puede corresponder un reembolso: los de este estado de cuenta y los que ya tienes en esta cuenta */
  function reimburseCandidates(row, all = false) {
    const amt = row.m.amountCents;
    const near = (d) => Math.abs(DateUtil.daysBetween(d, row.m.date));
    const list = [];
    for (const o of state.rows) {
      if (o.i === row.i || o.m.kind !== "charge" || o.refund) continue;
      const oc = categories.find((c) => c.id === o.categoryId);
      list.push({ value: `r:${o.i}`, exact: o.m.amountCents === amt, cents: o.m.amountCents, d: near(o.m.date), cat: oc ? oc.name : "", raw: o.m.rawDescription || "", label: `${o.name || o.m.description} · ${DateUtil.formatShort(o.m.date)} · ${Money.format(o.m.amountCents)} (de este estado de cuenta)` });
    }
    for (const t of allTx) {
      if (t.type !== "expense") continue; // de cualquier mes y de cualquier cuenta (p. ej. lo pagaste en efectivo), ya importado o registrado a mano
      const acc = t.accountId !== state.accountId ? accounts.find((a) => a.id === t.accountId) : null;
      const tc = categories.find((c) => c.id === t.categoryId);
      list.push({ value: `t:${t.id}`, exact: t.amountCents === amt, cents: t.amountCents, d: near(t.date), acct: acc ? acc.name : "", cat: tc ? tc.name : "", raw: "", label: `${t.merchant || "Gasto"} · ${DateUtil.formatShort(t.date)} · ${Money.format(t.amountCents)}` });
    }
    list.sort((a, b) => (b.exact - a.exact) || (a.d - b.d));
    // Todos los del mismo monto (de cualquier mes) y, además, los 60 más cercanos en fecha
    return all ? list : list.filter((c, i) => c.exact || i < 60);
  }

  /** Hoja para elegir el gasto de un reembolso: buscador, filtros y lista */
  function openExpensePicker(row, everything) {
    const fold = (x) => String(x).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const backdrop = el("div", { class: "sheet-backdrop" });
    const sheet = el("div", { class: "sheet imp-picker" });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    let filter = everything.some((c) => c.exact) ? "exact" : "all";
    let picked = row.reimbTarget || "";
    const close = () => backdrop.remove();
    backdrop.addEventListener("pointerdown", (e) => { if (e.target === backdrop) close(); });

    const search = el("input", { type: "search", class: "imp-pick-search", placeholder: "Nombre, categoría, monto o fecha", autocomplete: "off" });
    const chips = el("div", { class: "imp-pick-chips" });
    const listBox = el("div", { class: "imp-pick-sheet-list" });
    const useBtn = el("button", { type: "button", class: "btn", style: "width:100%;" }, "Usar este gasto");
    const filters = [["exact", "Mismo monto"], ["stmt", "Este estado"], ["all", "Todos"]];

    function paint() {
      chips.innerHTML = "";
      for (const [k, text] of filters) {
        const b = el("button", { type: "button", class: `imp-pick-chip${filter === k ? " on" : ""}` }, text);
        b.addEventListener("click", () => { filter = k; paint(); });
        chips.appendChild(b);
      }
      const q = fold(search.value).split(/\s+/).filter(Boolean);
      let shown = everything.filter((c) => (filter === "exact" ? c.exact : filter === "stmt" ? c.value.startsWith("r:") : true));
      shown = shown.filter((c) => { const hay = fold(`${c.label} ${c.cat || ""} ${c.raw || ""} ${(c.cents || 0) / 100}`); return q.every((w) => hay.includes(w)); }).slice(0, 80);
      listBox.innerHTML = "";
      if (!shown.length) listBox.appendChild(el("div", { class: "field-hint", style: "padding:14px;" }, "No encontré gastos con eso. Prueba con otro filtro."));
      for (const c of shown) {
        const on = picked === c.value;
        const parts = c.label.replace(" (de este estado de cuenta)", "").split(" · ");
        const item = el("button", { type: "button", class: `imp-pick-sheet-item${on ? " on" : ""}` }, [
          el("span", { class: "imp-pick-radio", "aria-hidden": "true" }),
          el("span", { class: "imp-pick-label" }, [
            el("div", { class: "imp-dup-main" }, parts[0]),
            el("div", { class: "field-hint" }, [parts[1], c.value.startsWith("r:") ? "Este estado" : "", c.cat || "", c.acct || ""].filter(Boolean).join(" · ")),
          ]),
          el("span", { class: "imp-pick-amt" }, parts[2] || ""),
        ]);
        item.addEventListener("click", () => { picked = c.value; paint(); });
        listBox.appendChild(item);
      }
      useBtn.disabled = !picked;
    }
    search.addEventListener("input", paint);
    useBtn.addEventListener("click", () => { row.reimbTarget = picked; close(); renderReviewKeepScroll(); });
    const closeBtn = el("button", { type: "button", class: "link-btn" }, "Cerrar");
    closeBtn.addEventListener("click", close);

    // Registrar el gasto aquí mismo (p. ej. una comida que pagaste en efectivo y no habías registrado)
    const newBtn = el("button", { type: "button", class: "imp-dup-btn", style: "width:100%;margin:6px 0;" }, "+ Registrar el gasto aquí");
    const form = el("div", { class: "imp-share-panel", style: "display:none;" });
    const fName = el("input", { class: "imp-cat", placeholder: "¿Qué fue? (ej. Comida)" });
    const fAmt = el("input", { class: "imp-cat", type: "number", inputmode: "decimal", step: "0.01", value: (row.m.amountCents / 100).toFixed(2) });
    const cashDefault = activeAccounts.find((a) => a.type === "cash") || activeAccounts.find((a) => a.id === state.accountId) || activeAccounts[0];
    const fAcc = el("select", { class: "imp-cat" }, activeAccounts.map((a) => el("option", { value: a.id }, accountPickerLabel(a))));
    if (cashDefault) fAcc.value = String(cashDefault.id);
    const fDate = el("input", { class: "imp-cat", type: "date", value: row.m.date });
    const fCat = el("select", { class: "imp-cat" }, [el("option", { value: "" }, "Sin categoría"), ...catOptions.map((c) => el("option", { value: c.id }, c.label))]);
    const fSave = el("button", { type: "button", class: "btn", style: "width:100%;margin-top:8px;" }, "Guardar y usar este gasto");
    const lab = (t) => el("div", { class: "field-hint", style: "margin:8px 0 2px;" }, t);
    form.append(lab("Nombre"), fName, lab("Monto que pagaste"), fAmt, lab("Cuenta con la que pagaste"), fAcc, lab("Fecha"), fDate, lab("Categoría"), fCat, fSave);
    newBtn.addEventListener("click", () => { form.style.display = form.style.display === "none" ? "block" : "none"; if (form.style.display === "block") fName.focus(); });
    fSave.addEventListener("click", async () => {
      const name = fName.value.trim();
      const cents = Math.round(parseFloat(fAmt.value || "0") * 100);
      if (!name) { toast("Escribe qué fue el gasto", "error"); return; }
      if (!(cents > 0)) { toast("Escribe el monto del gasto", "error"); return; }
      if (!fDate.value) { toast("Elige la fecha", "error"); return; }
      fSave.disabled = true;
      const record = {
        type: "expense", amountCents: cents, accountId: parseInt(fAcc.value, 10), toAccountId: null,
        categoryId: fCat.value ? parseInt(fCat.value, 10) : null, merchant: name, note: "", date: fDate.value,
        isRecurring: false, recurringDay: null, attachment: null, source: "manual", pendingSplit: false,
        createdAt: new Date().toISOString(),
      };
      const id = await saveTransactionWithBalances(record, null);
      allTx.push({ ...record, id });
      row.reimbTarget = `t:${id}`;
      toast("Gasto registrado", "success");
      close();
      renderReviewKeepScroll();
    });
    sheet.append(
      el("div", { class: "sheet-header" }, [el("h2", {}, "Elige el gasto"), closeBtn]),
      search, chips, listBox, newBtn, form, useBtn
    );
    paint();
    if (typeof liftSheetAboveKeyboard === "function") liftSheetAboveKeyboard(backdrop, sheet);
  }

  /** Con quién se repartió antes un gasto del mismo comercio (o el domiciliado parecido) */
  function suggestSharePeople(row) {
    const key = StatementImporters.merchantKey(row.m.description);
    const known = new Set(peopleList.map((p) => p.id));
    const withSplit = allTx
      .filter((t) => t.type === "expense" && t.split && t.split.participants && t.split.participants.length)
      .filter((t) => (row.dup && row.dup.candidates && row.dup.candidates.some((c) => c.id === t.id)) || StatementImporters.merchantKey(t.merchant || "") === key)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const last = withSplit[0];
    return last ? last.split.participants.map((p) => p.personId).filter((id) => known.has(id)) : [];
  }

  /** Préstamos que te deben (si el movimiento es un abono) o deudas que tú pagas (si es un cargo) */
  function payTargets(row) {
    const income = !!row.refund;
    const list = income ? loansList : debtsList;
    return list.map((x) => {
      const owed = income ? loanStatus(x).owed : debtRemainingCents(x);
      const matches = (x.payments || []).filter((p) => !p.importKey && p.amountCents === row.m.amountCents && Math.abs(DateUtil.daysBetween(p.date, row.m.date)) <= 10);
      return { id: x.id, name: x.name, owed, matches };
    }).filter((t) => t.owed > 0 || t.matches.length);
  }

  /** La otra cuenta tuya que nombra el movimiento ("Spei enviado mifel" -> tu cuenta Mifel); prefiere cuentas que no sean de crédito */
  function guessOwnAccount(row) {
    const clean = (x) => normTxt(x).replace(/[^a-z0-9]+/g, " ").trim();
    const text = ` ${clean(`${row.m.description} ${row.m.rawDescription || ""}`)} `;
    const flat = text.replace(/ /g, "");
    // Palabras que salen en casi cualquier movimiento ("pago", "cuenta", "tercero"…) no identifican a un banco
    const generic = new Set(["credito", "debito", "tarjeta", "cuenta", "cuentas", "ahorro", "ahorros", "efectivo", "banco", "bank", "digital", "mexico", "pago", "pagos", "tercero", "terceros", "rendimientos", "rendimiento", "transferencia", "spei", "enviado", "recibido", "interbancaria", "inversion", "inversiones", "nomina"]);
    const hits = activeAccounts.filter((a) => a.id !== state.accountId).filter((a) => {
      const phrases = [a.bank, a.name].map(clean).filter((x) => x.length >= 3);
      const wholePhrase = phrases.some((ph) => text.includes(` ${ph} `) || flat.includes(ph.replace(/ /g, "")));
      if (wholePhrase) return true;
      const words = phrases.flatMap((ph) => ph.split(" ")).filter((w) => w.length >= 2 && !generic.has(w));
      return words.some((w) => (w.length >= 4 ? text.includes(` ${w}`) || flat.includes(w) : text.includes(` ${w} `)));
    });
    return (hits.find((a) => a.type !== "credit") || hits[0] || {}).id || null;
  }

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

  /** Hoja para elegir el tipo del movimiento (ingreso, reembolso, pago de préstamo, entre mis cuentas…) */
  function openTypeSheet(title, options, current, onPick) {
    const backdrop = el("div", { class: "sheet-backdrop" });
    const sheet = el("div", { class: "sheet imp-cep-sheet" });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.addEventListener("pointerdown", (e) => { if (e.target === backdrop) close(); });
    const closeBtn = el("button", { type: "button", class: "link-btn" }, "Cerrar");
    closeBtn.addEventListener("click", close);
    const items = options.map(([key, label, desc]) => {
      const b = el("button", { type: "button", class: `imp-pick-sheet-item${key === current ? " on" : ""}` }, [
        el("span", { class: "imp-pick-radio", "aria-hidden": "true" }),
        el("span", { class: "imp-pick-label" }, [el("div", { class: "imp-dup-main" }, label), el("div", { class: "field-hint" }, desc)]),
      ]);
      b.addEventListener("click", () => { close(); onPick(key); });
      return b;
    });
    sheet.append(el("div", { class: "sheet-header" }, [el("h2", {}, title), closeBtn]), el("div", { class: "imp-pick-sheet-list", style: "margin-top:8px;" }, items));
  }

  /** Copia un texto al portapapeles (con respaldo para navegadores que no dejan usar la API) */
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* respaldo */ }
    try {
      const ta = el("textarea", { style: "position:fixed;opacity:0;" });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (e) { return false; }
  }

  /** Hoja con los datos para buscar el CEP en Banxico: tocas un dato y se copia */
  function openCepSheet(cep) {
    const backdrop = el("div", { class: "sheet-backdrop" });
    const sheet = el("div", { class: "sheet imp-cep-sheet" });
    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.addEventListener("pointerdown", (e) => { if (e.target === backdrop) close(); });
    const closeBtn = el("button", { type: "button", class: "link-btn" }, "Cerrar");
    closeBtn.addEventListener("click", close);
    const fields = [
      ["Fecha de la transferencia", cep.dateMx],
      ["Clave de rastreo", cep.tracking],
      ["Institución emisora", cep.issuer],
      ["Institución receptora", cep.receiver],
      ["Monto", cep.amount],
      [cep.incoming ? "Cuenta de quien envió (CLABE)" : "Cuenta beneficiaria (CLABE)", cep.otherClabe],
    ].filter(([, v]) => v);
    const rows = fields.map(([label, value]) => {
      const b = el("button", { type: "button", class: "imp-cep-row" }, [
        el("span", { class: "imp-cep-label" }, label),
        el("span", { class: "imp-cep-value" }, value),
        el("span", { class: "imp-cep-copy" }, "Copiar"),
      ]);
      b.addEventListener("click", async () => {
        const ok = await copyText(value);
        toast(ok ? `Copiado: ${label}` : "No pude copiar; mantén presionado el dato para copiarlo", ok ? "success" : "error");
      });
      return b;
    });
    const open = el("a", { class: "btn", href: "https://www.banxico.org.mx/cep/", target: "_blank", rel: "noopener noreferrer", style: "display:block;text-align:center;text-decoration:none;margin-top:10px;" }, "Abrir página del CEP");
    sheet.append(
      el("div", { class: "sheet-header" }, [el("h2", {}, "Ver quién fue (CEP)"), closeBtn]),
      el("div", { class: "field-hint", style: "margin-bottom:8px;" }, "Toca cada dato para copiarlo y pégalo en la página de Banxico. Ahí verás quién envió o recibió el dinero."),
      ...rows,
      open
    );
  }

  /** Transferencias que ya tienes con el mismo monto cerca de la fecha (para unirlas en vez de duplicarlas) */
  function xferCandidates(row) {
    const m = row.m;
    const claimed = new Set(state.rows.filter((o) => o !== row && typeof o.xferChoice === "number").map((o) => o.xferChoice));
    return allTx
      .filter((t) => t.type === "transfer" && !t.importKey && !claimed.has(t.id) && t.amountCents === m.amountCents && Math.abs(DateUtil.daysBetween(t.date, m.date)) <= 3 && (t.accountId === state.accountId || t.toAccountId === state.accountId))
      .sort((a, b) => Math.abs(DateUtil.daysBetween(a.date, m.date)) - Math.abs(DateUtil.daysBetween(b.date, m.date)));
  }

  /** Una cuota "N DE M" cuya compra completa ya cuenta como gasto (en este estado o en uno anterior): no es un gasto nuevo */
  function cuotaCounted(row) {
    if (!row.cuota || row.transfer || row.refund) return false;
    const key = StatementImporters.merchantKey(row.m.description);
    if (!key) return false;
    if (msiCountedList.includes(`${state.accountId}|${key}`)) return true;
    return state.rows.some((o) => o.msiKey === key && (o.selected || o.already));
  }

  function renderRow(row) {
    const m = row.m;
    const chk = el("input", { type: "checkbox" });
    chk.checked = row.selected;
    const locked = row.already && !state.allowRe; // ya importado: bloqueado para no duplicar
    if (locked) { chk.checked = false; chk.disabled = true; row.selected = false; }
    chk.addEventListener("change", () => { row.selected = chk.checked; wrap.classList.toggle("off", !row.selected); refreshBar(); });

    // Ingresos: categoría de ingreso (Sueldo, Regalo, Herencia…). Transferencias y reembolsos: sin categoría.
    const isIncome = row.refund && !row.reimburse;
    const shownOptions = isIncome ? incomeCatOptions : catOptions;
    const select = el("select", { class: "imp-cat" }, [
      el("option", { value: "" }, "Sin categoría"),
      ...shownOptions.map((o) => el("option", { value: o.id }, o.label)),
      el("option", { value: "__new__" }, "+ Nueva categoría…"),
    ]);
    select.value = row.categoryId || "";
    if (row.transfer || row.reimburse) select.style.display = "none";
    select.addEventListener("change", () => {
      if (select.value === "__new__") {
        // Crear la categoría; al guardarla queda asignada a este movimiento
        select.value = row.categoryId || "";
        openCategoryEditSheet({
          kind: isIncome ? "income" : "expense",
          onSaved: async () => {
            const list = (await DB.getAll("categories")).filter((c) => c.kind === (isIncome ? "income" : "expense"));
            if (isIncome) incomeCatOptions = categoryOptions(list); else catOptions = categoryOptions(list);
            const newest = list.sort((a, b) => b.id - a.id)[0];
            if (newest) { row.categoryId = newest.id; row.manual = true; }
            renderReviewKeepScroll();
          },
        });
        return;
      }
      const id = select.value ? parseInt(select.value, 10) : null;
      row.categoryId = id;
      row.manual = true;
      // Aplicar a los demás movimientos del mismo comercio que no hayas tocado
      const key = StatementImporters.merchantKey(m.description);
      let changed = 0;
      for (const other of state.rows) {
        if (other !== row && !other.manual && !other.refund && StatementImporters.merchantKey(other.m.description) === key) {
          other.categoryId = id;
          changed++;
        }
      }
      if (changed) renderReviewKeepScroll();
    });

    // Comentario libre: para anotar de qué fue un gasto que no reconoces por el nombre
    const comment = el("input", { type: "text", class: "imp-comment", placeholder: "Comentario: ¿de qué fue?", value: row.comment || "" });
    comment.addEventListener("input", () => { row.comment = comment.value; });

    // Nombre del movimiento: lápiz junto al nombre; al tocarlo se edita ahí mismo
    let nameEl;
    if (row.editingName) {
      nameEl = el("input", { type: "text", class: "imp-name-edit", value: row.name ?? m.description });
      nameEl.addEventListener("input", () => { row.name = nameEl.value; });
      nameEl.addEventListener("keydown", (e) => { if (e.key === "Enter") nameEl.blur(); });
      nameEl.addEventListener("blur", () => { row.editingName = false; renderReviewKeepScroll(); });
      setTimeout(() => nameEl.focus(), 0);
    } else {
      nameEl = el("span", { class: "imp-desc" }, row.name ?? m.description);
    }
    const pencilBtn = el("button", { type: "button", class: "imp-pencil", "aria-label": "Cambiar nombre del movimiento" }, "✎");
    pencilBtn.addEventListener("click", (e) => {
      e.preventDefault();
      row.editingName = true;
      renderReviewKeepScroll();
    });
    const nameWrap = el("span", { class: "imp-name-wrap" }, [nameEl, pencilBtn]);

    // Detalle tal cual viene en el estado de cuenta
    const detailBtn = el("button", { type: "button", class: `imp-detail${row.showDetail ? " on" : ""}`, "aria-label": "Ver detalle del movimiento" }, [
      el("span", { "aria-hidden": "true", style: "font-size:18px;line-height:1;" }, "≡"),
    ]);
    detailBtn.addEventListener("click", (e) => {
      e.preventDefault();
      row.showDetail = !row.showDetail;
      renderReviewKeepScroll();
    });
    // CEP de Banxico: solo en SPEI con clave de rastreo (icono de banco junto al de detalle)
    const cepRaw = row.cardPayment ? null : StatementImporters.cepInfo(m, state.parsed && state.parsed.info && state.parsed.info.bank);
    let cepIconBtn = null;
    if (cepRaw) {
      cepIconBtn = el("button", { type: "button", class: "imp-detail", title: "Quién fue (CEP de Banxico)", "aria-label": "Ver quién fue en el CEP de Banxico" });
      cepIconBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10l9-6 9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8"/><path d="M3 20h18"/></svg>';
      cepIconBtn.addEventListener("click", (e) => { e.preventDefault(); openCepSheet({ ...cepRaw, incoming: m.kind === "refund" }); });
    }
    const accountOfRow = activeAccounts.find((a) => a.id === state.accountId);
    const detail = el("div", { class: "imp-detail-box" }, [
      el("div", { class: "imp-detail-k" }, "Fecha"), el("div", {}, DateUtil.formatShort(m.date)),
      el("div", { class: "imp-detail-k" }, "Descripción"), el("div", { class: "imp-detail-v" }, m.rawDescription.replace(/\s+/g, " ")),
      el("div", { class: "imp-detail-k" }, "Cuenta"), el("div", {}, accountOfRow ? accountPickerLabel(accountOfRow) : "—"),
      el("div", { class: "imp-detail-k" }, "Monto"), el("div", {}, Money.format(m.amountCents)),
    ]);

    // Compartido: lo marcas aquí y luego lo repartes en Movimientos (ahí eliges con quién)
    const shareBtn = el("button", { type: "button", class: `imp-share${row.shared ? " on" : ""}` }, row.shared ? "✓ Compartido" : "Compartido");
    shareBtn.addEventListener("click", (e) => {
      e.preventDefault();
      row.shared = !row.shared;
      if (row.shared && !row.shareIds) row.shareIds = suggestSharePeople(row);
      renderReviewKeepScroll();
    });

    // Con quién se comparte: personas (partes iguales contigo)
    let sharePanel = null;
    if (row.shared && !row.transfer && !row.refund && typeof row.dupChoice !== "number") {
      const ids = row.shareIds || (row.shareIds = []);
      const chips = peopleList.map((p) => {
        const on = ids.includes(p.id);
        const b = el("button", { type: "button", class: `imp-pick-chip${on ? " on" : ""}` }, p.name);
        b.addEventListener("click", (e) => {
          e.preventDefault();
          row.shareIds = on ? ids.filter((x) => x !== p.id) : [...ids, p.id];
          renderReviewKeepScroll();
        });
        return b;
      });
      const newInput = el("input", { class: "imp-cat", placeholder: "Agregar persona nueva", style: "flex:1;min-width:0;" });
      const addBtn = el("button", { type: "button", class: "imp-dup-btn", style: "flex:none;padding:0 14px;" }, "Agregar");
      addBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        const name = newInput.value.trim();
        if (!name) return;
        const existing = peopleList.find((p) => p.name.toLowerCase() === name.toLowerCase());
        let person = existing;
        if (!person) {
          const id = await DB.add("people", { name, createdAt: new Date().toISOString() });
          person = { id, name };
          peopleList.push(person);
          peopleList.sort((a, b) => a.name.localeCompare(b.name));
        }
        if (!(row.shareIds || []).includes(person.id)) row.shareIds = [...(row.shareIds || []), person.id];
        renderReviewKeepScroll();
      });
      const n = (row.shareIds || []).length;
      const parts = n ? shareParts(row) : null;
      const custom = row.shareMode === "custom";
      const modeBtn = (mode, text) => {
        const b = el("button", { type: "button", class: `imp-dup-btn${(custom ? "custom" : "equal") === mode ? " primary" : ""}` }, text);
        b.addEventListener("click", (e) => {
          e.preventDefault();
          row.shareMode = mode;
          if (mode === "custom" && !row.shareAmounts) { const eq = splitEvenly(row.m.amountCents, (row.shareIds || []).length + 1); row.shareAmounts = {}; (row.shareIds || []).forEach((id, i) => { row.shareAmounts[id] = eq[i + 1]; }); }
          renderReviewKeepScroll();
        });
        return b;
      };
      const amountRows = custom && n ? (row.shareIds || []).map((pid, idx) => {
        const person = peopleList.find((x) => x.id === pid);
        if (!person) return null;
        const inp = el("input", { class: "imp-cat imp-share-amt", type: "number", inputmode: "decimal", step: "0.01", min: "0", value: (parts[idx + 1] / 100).toFixed(2), "aria-label": `Cuánto le toca a ${person.name}` });
        inp.addEventListener("change", () => {
          const cents = Math.max(0, Math.round(parseFloat(inp.value || "0") * 100));
          row.shareAmounts = { ...(row.shareAmounts || {}), [pid]: cents };
          renderReviewKeepScroll();
        });
        return el("div", { class: "imp-share-amt-row" }, [el("span", { style: "flex:1;min-width:0;font-weight:600;" }, person.name), inp]);
      }).filter(Boolean) : [];
      const over = parts && parts[0] < 0;
      sharePanel = el("div", { class: "imp-share-panel" }, [
        el("div", { class: "field-hint", style: "margin:4px 0;" }, "Compartido con"),
        el("div", { class: "imp-pick-chips" }, chips.length ? chips : [el("span", { class: "field-hint" }, "Aún no tienes personas; agrega una abajo.")]),
        el("div", { style: "display:flex;gap:8px;margin-top:8px;" }, [newInput, addBtn]),
        ...(n ? [el("div", { class: "imp-dup-btns", style: "margin-top:8px;" }, [modeBtn("equal", "Partes iguales"), modeBtn("custom", "Montos distintos")])] : []),
        ...(amountRows.length ? [el("div", { class: "field-hint", style: "margin:8px 0 2px;" }, "Cuánto le toca a cada uno"), ...amountRows] : []),
        el("div", { class: `field-hint${over ? " imp-share-over" : ""}`, style: "margin-top:6px;" }, n ? (over ? `Los montos suman más que el gasto (${Money.format(row.m.amountCents)}). Baja alguno.` : custom ? `Tú ${Money.format(parts[0])} · ${(row.shareIds || []).map((pid, i) => `${(peopleList.find((x) => x.id === pid) || {}).name || "—"} ${Money.format(parts[i + 1])}`).join(" · ")}` : `Tú ${Money.format(parts[0])} · cada uno ${Money.format(parts[1])}`) : "Si no eliges a nadie, se queda como pendiente por repartir."),
        ...(n ? [el("div", { class: "imp-share-pay" }, [
          el("div", { class: "field-hint", style: "margin:10px 0 4px;" }, "¿Ya te pagó alguien su parte?"),
          ...ids.map((pid, idx) => {
            const person = peopleList.find((x) => x.id === pid);
            if (!person) return null;
            const paidAcc = (row.sharePaid || {})[pid];
            const on = !!paidAcc;
            const chk = el("input", { type: "checkbox" });
            chk.checked = on;
            chk.addEventListener("change", () => {
              row.sharePaid = { ...(row.sharePaid || {}) };
              if (chk.checked) { const last = personPayAcc[pid]; row.sharePaid[pid] = last && activeAccounts.some((a) => a.id === last) ? last : state.accountId; } else delete row.sharePaid[pid];
              renderReviewKeepScroll();
            });
            const line = el("label", { class: `imp-share-paid${on ? " on" : ""}` }, [chk, el("span", { style: "flex:1;min-width:0;" }, `${person.name} · ${Money.format(parts[idx + 1])}`), el("span", {}, on ? "Ya pagó" : "Aún no")]);
            const kids2 = [line];
            if (on) {
              const sel = el("select", { class: "imp-cat", "aria-label": "Cuenta donde entró su pago" }, activeAccounts.map((a) => el("option", { value: a.id }, accountPickerLabel(a))));
              sel.value = String(paidAcc);
              sel.addEventListener("change", () => { row.sharePaid = { ...row.sharePaid, [pid]: parseInt(sel.value, 10) }; });
              kids2.push(el("div", { class: "field-hint", style: "margin:4px 0 2px;" }, `¿En qué cuenta entró el pago de ${person.name}?${personPayAcc[pid] === paidAcc ? " (la de la última vez)" : ""}`), sel);
            }
            return el("div", { class: "imp-share-paid-wrap" }, kids2);
          }).filter(Boolean),
          Object.keys(row.sharePaid || {}).length ? el("div", { class: "field-hint", style: "margin-top:6px;" }, "Si su pago aparece como renglón de un estado de cuenta, mejor márcalo ahí con “Reembolso de…” para no duplicarlo.") : null,
        ].filter(Boolean))] : []),
      ]);
    }

    // Transferencia entre tus cuentas (SPEI a otro banco, etc.): no es gasto ni ingreso
    const otherAccounts = activeAccounts.filter((a) => a.id !== state.accountId);
    const transferOn = () => {
      const key = StatementImporters.merchantKey(m.description);
      row.payLink = false;
      row.reimburse = false;
      row.transfer = true;
      row.refund = false;
      row.categoryId = null;
      row.toAccountId = guessOwnAccount(row) || (otherAccounts[0] ? otherAccounts[0].id : null);
      // Mismo comercio en los demás movimientos sin tocar
      for (const other of state.rows) {
        if (other !== row && !other.manual && !other.transfer && !other.cardPayment && StatementImporters.merchantKey(other.m.description) === key) {
          other.transfer = true; other.refund = false; other.categoryId = null; other.toAccountId = row.toAccountId;
        }
      }
    };
    const transferOff = () => {
      row.transfer = false;
      row.refund = m.kind === "refund";
      row.toAccountId = null;
      row.categoryId = row.refund ? null : StatementImporters.suggestCategoryId(m.description, expenseCategories, memory);
    };

    // Pago de un préstamo (te pagaron) o abono a una deuda (tú pagaste): se une al pago que ya registraste o se registra aquí
    const payTargetsNow = row.transfer || row.cardPayment || row.reimburse ? [] : payTargets(row);
    const payOn = () => {
      const targets = payTargets({ refund: m.kind === "refund", m });
      row.payLink = true;
      row.categoryId = null;
      const t = targets.find((x) => x.matches.length) || targets[0];
      row.payId = t ? t.id : null;
      row.payMode = t && t.matches.length ? "existing" : "new";
      row.payExistingId = t && t.matches.length ? t.matches[0].id : null;
      row.payDecided = false;
    };
    const payOff = () => {
      row.payLink = false;
      row.categoryId = row.refund ? null : StatementImporters.suggestCategoryId(m.description, expenseCategories, memory);
    };

    // Abono de una persona (te pagó algo): reembolso ligado a ella, no ingreso
    const reimburseOn = () => {
      row.reimburse = true;
      row.payLink = false;
      row.transfer = false; row.refund = true; row.categoryId = null;
      // Si hay un gasto con el mismo monto, se propone; tú puedes cambiarlo
      const best = reimburseCandidates(row).find((c) => c.exact);
      row.reimburseKind = best ? "expense" : "person";
      row.reimbTarget = best ? best.value : "";
    };

    // Posible duplicado: una tira compacta; la abres para ver el gasto parecido y tú decides (nada se une solo)
    let dupPanel = null;
    const _cc = cuotaCounted(row);
    const linkedId = typeof row.dupChoice === "number" ? row.dupChoice : null;
    if (row.dup && row.dup.candidates && !row.transfer && !row.refund && !_cc) {
      const cands = row.dup.candidates;
      const linkedTx = linkedId ? cands.find((c) => c.id === linkedId) : null;
      const first = linkedTx || cands[0];
      const when = (t) => `${t.merchant || "Sin nombre"} · ${DateUtil.formatShort(t.date)}`;
      const linkIco = () => { const i = el("span", { class: "imp-dup-ico", "aria-hidden": "true" }); i.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1"/></svg>'; return i; };
      const set = (choice) => { row.dupChoice = choice; row.dupOpen = false; if (typeof choice === "number") { row.selected = true; for (const o of state.rows) if (o !== row && o.dupChoice === choice) o.dupChoice = null; } renderReviewKeepScroll(); };
      const kids = [];
      if (linkedTx) {
        const undo = el("button", { type: "button", class: "imp-dup-undo" }, "Deshacer");
        undo.addEventListener("click", (e) => { e.preventDefault(); set(null); });
        kids.push(el("div", { class: "imp-dup-strip ok" }, [linkIco(), el("span", { class: "imp-dup-txt" }, `Unido a ${when(linkedTx)}`), undo]));
        kids.push(el("div", { class: "field-hint" }, "No se crea otro gasto. Conserva tu categoría, comentario y reparto."));
      } else if (row.dupChoice === "other" && !row.dupOpen) {
        const change = el("button", { type: "button", class: "imp-dup-undo" }, "Cambiar");
        change.addEventListener("click", (e) => { e.preventDefault(); set(null); row.dupOpen = true; renderReviewKeepScroll(); });
        kids.push(el("div", { class: "imp-dup-strip neutral" }, [el("span", { class: "imp-dup-txt" }, "Se importa como gasto nuevo"), change]));
      } else {
        const label = cands.length === 1 ? `Parecido a ${when(first)}` : `${cands.length} gastos parecidos`;
        const strip = el("button", { type: "button", class: "imp-dup-strip warn", "aria-expanded": row.dupOpen ? "true" : "false" }, [
          linkIco(),
          el("span", { class: "imp-dup-txt" }, label),
          el("span", { class: "imp-dup-chev", "aria-hidden": "true" }, row.dupOpen ? "▴" : "▾"),
        ]);
        strip.addEventListener("click", (e) => { e.preventDefault(); row.dupOpen = !row.dupOpen; renderReviewKeepScroll(); });
        kids.push(strip);
        if (row.dupOpen) {
          for (const sim of cands) {
            const simCat = sim.categoryId ? expenseCategories.find((c) => c.id === sim.categoryId) : null;
            const people = sim.split && sim.split.participants ? sim.split.participants.length : 0;
            const meta = [simCat ? categoryLabel(simCat) : "Sin categoría", DateUtil.formatShort(sim.date), Money.format(sim.amountCents), people ? `Compartido con ${people}` : "", sim.source === "recurring" || sim.isRecurring ? "Domiciliado" : ""].filter(Boolean).join(" · ");
            const same = el("button", { type: "button", class: "imp-dup-btn primary" }, "Es el mismo");
            same.addEventListener("click", (e) => { e.preventDefault(); set(sim.id); });
            const btns = [same];
            if (cands.length === 1) {
              const other = el("button", { type: "button", class: "imp-dup-btn" }, "Es otro gasto");
              other.addEventListener("click", (e) => { e.preventDefault(); set("other"); });
              btns.push(other);
            }
            kids.push(el("div", { class: "imp-dup-card" }, [
              el("div", {}, [el("div", { class: "imp-dup-main" }, sim.merchant || "Sin nombre"), el("div", { class: "field-hint" }, meta), ...(sim.note ? [el("div", { class: "field-hint" }, `“${sim.note}”`)] : []), ...(sim.amountCents !== row.m.amountCents ? [el("div", { class: "field-hint", style: "font-weight:700;" }, `El monto cambió: al unir se actualiza de ${Money.format(sim.amountCents)} a ${Money.format(row.m.amountCents)}`)] : [])]),
              el("div", { class: "imp-dup-btns" }, btns),
            ]));
          }
          if (cands.length > 1) {
            const other = el("button", { type: "button", class: "imp-dup-btn" }, "Es otro gasto");
            other.addEventListener("click", (e) => { e.preventDefault(); set("other"); });
            kids.push(el("div", { class: "imp-dup-btns" }, [other]));
          }
        }
      }
      dupPanel = el("div", { class: "imp-dup" }, kids);
    }

    // Tipo del movimiento: un solo botón "Tipo ▾" que abre una hoja con las opciones
    const isIncomeKind = m.kind === "refund";
    const curType = row.transfer ? "transfer" : row.reimburse ? "reimburse" : row.payLink ? "pay" : "base";
    const typeLabels = {
      base: isIncomeKind ? "Ingreso" : "Gasto",
      reimburse: "Reembolso de…",
      pay: isIncomeKind ? "Pago de préstamo" : "Abono a deuda",
      transfer: "Entre mis cuentas",
    };
    const canPay = payTargets({ refund: isIncomeKind, m }).length > 0 || row.payLink;
    const typeOptions = [
      ["base", typeLabels.base, isIncomeKind ? "Dinero que ganaste o te dieron" : "Algo que compraste o pagaste"],
      ...(isIncomeKind ? [["reimburse", "Reembolso de…", "Alguien te devolvió un gasto o su parte"]] : []),
      ...(canPay ? [["pay", typeLabels.pay, isIncomeKind ? "Te pagan algo que prestaste" : "Pagas una deuda que registraste"]] : []),
      ["transfer", "Entre mis cuentas", "Dinero que pasas de una cuenta tuya a otra; no es gasto ni ingreso"],
    ];
    const pickType = (t) => {
      if (t === curType) return;
      if (curType === "transfer") transferOff();
      else if (curType === "pay") payOff();
      else if (curType === "reimburse") row.reimburse = false;
      if (t === "transfer") transferOn();
      else if (t === "pay") payOn();
      else if (t === "reimburse") reimburseOn();
      renderReviewKeepScroll();
    };
    const typePill = row.cardPayment ? null : el("button", { type: "button", class: `imp-type-pill${curType === "base" ? "" : " set"}` }, `${typeLabels[curType]} ▾`);
    if (typePill) typePill.addEventListener("click", (e) => { e.preventDefault(); openTypeSheet(isIncomeKind ? "¿Qué es este abono?" : "¿Qué es este cargo?", typeOptions, curType, pickType); });
    const tags = row.cardPayment ? [] : [typePill, ...(row.transfer || row.payLink || row.refund ? [] : [shareBtn])];
    const counted = cuotaCounted(row);
    if (row.cuota) tags.push(el("span", { class: "imp-tag" }, `Cuota ${row.cuota.n} de ${row.cuota.total}`));
    if (row.msiKey) tags.push(el("span", { class: "imp-tag" }, "Compra a meses · se cuenta completa"));
    if (counted) tags.push(el("span", { class: "imp-tag warn" }, "Ya contada · no es gasto"));
    if (m.holder === "digital") tags.push(el("span", { class: "imp-tag" }, "Tarjeta digital"));
    if (row.already) tags.push(el("span", { class: "imp-tag warn" }, "Ya importado"));
    if (row.cardPayment) tags.push(el("span", { class: "imp-tag" }, "Pago de tarjeta · no es gasto"));

    // Tarjeta destino del pago (solo transferencias)
    const destList = row.cardPayment ? creditAccounts : otherAccounts;
    // Panel del pago de préstamo / abono a deuda
    let payPanel = null;
    if (row.payLink && !row.reimburse && !row.transfer) {
      const targets = payTargetsNow.length ? payTargetsNow : payTargets(row);
      const cur = targets.find((t) => t.id === row.payId) || targets[0] || null;
      const pickEl = el("select", { class: "imp-cat" }, targets.map((t) => el("option", { value: t.id }, `${t.name} · ${row.refund ? "te deben" : "faltan"} ${Money.format(t.owed)}`)));
      if (cur) pickEl.value = cur.id;
      pickEl.addEventListener("change", () => {
        row.payId = pickEl.value;
        const t = targets.find((x) => x.id === pickEl.value);
        row.payMode = t && t.matches.length ? "existing" : "new";
        row.payExistingId = t && t.matches.length ? t.matches[0].id : null;
        row.payDecided = false;
        renderReviewKeepScroll();
      });
      const kids = [el("div", { class: "field-hint", style: "margin:6px 0 4px;" }, row.refund ? "¿De qué préstamo es este pago?" : "¿A qué deuda es este abono?"), pickEl];
      if (cur && cur.matches.length) {
        const pay = cur.matches.find((p) => p.id === row.payExistingId) || cur.matches[0];
        if (row.payDecided) {
          // Ya elegiste: tira verde con "Cambiar" (como en gastos parecidos)
          kids.length = 0;
          const undo = el("button", { type: "button", class: "imp-dup-undo" }, "Cambiar");
          undo.addEventListener("click", (e) => { e.preventDefault(); row.payDecided = false; renderReviewKeepScroll(); });
          const txt = row.payMode === "existing"
            ? `Unido a tu pago del ${DateUtil.formatShort(pay.date)} · ${cur.name}`
            : `Pago nuevo de ${cur.name}`;
          kids.push(el("div", { class: "imp-dup-strip ok" }, [el("span", { style: "flex:1;min-width:0;" }, `✓ ${txt}`), undo]));
          kids.push(el("div", { class: "field-hint", style: "margin-top:6px;" }, row.payMode === "existing" ? "No se registra otro pago ni cambia el saldo de la cuenta." : "Se registra en Préstamos y deudas al importar."));
        } else {
          const mkMode = (mode, text) => {
            const b = el("button", { type: "button", class: "imp-dup-btn" }, text);
            b.addEventListener("click", (e) => { e.preventDefault(); row.payMode = mode; row.payDecided = true; renderReviewKeepScroll(); });
            return b;
          };
          kids.push(el("div", { class: "field-hint", style: "margin:8px 0 4px;" }, `Ya tienes un pago registrado: ${DateUtil.formatShort(pay.date)} · ${Money.format(pay.amountCents)}`));
          kids.push(el("div", { class: "imp-dup-btns" }, [mkMode("existing", "Es ese pago"), mkMode("new", "Es otro pago")]));
        }
      } else {
        kids.push(el("div", { class: "field-hint", style: "margin-top:6px;" }, "No tienes un pago igual registrado: se registrará aquí y baja lo que falta."));
      }
      payPanel = el("div", { class: "imp-share-panel" }, kids);
    }

    let reimbursePanel = null;
    if (row.refund && row.reimburse) {
      const kind = row.reimburseKind || "person";
      const kindBtn = (k, text) => {
        const b = el("button", { type: "button", class: `imp-dup-btn${kind === k ? " primary" : ""}` }, text);
        b.addEventListener("click", (e) => { e.preventDefault(); row.reimburseKind = k; renderReviewKeepScroll(); });
        return b;
      };
      const children = [
        el("div", { class: "field-hint", style: "margin:6px 0 4px;" }, "Este abono es un reembolso de…"),
        el("div", { class: "imp-dup-btns" }, [kindBtn("expense", "Un gasto"), kindBtn("person", "Una persona")]),
      ];
      if (kind === "expense") {
        const everything = reimburseCandidates(row, true);
        const chosen = everything.find((c) => c.value === row.reimbTarget) || null;
        const clean = (c) => c.label.replace(" (de este estado de cuenta)", "");
        const open = el("button", { type: "button", class: "imp-dup-btn" }, chosen ? "Cambiar gasto" : "Elegir gasto");
        open.addEventListener("click", (e) => { e.preventDefault(); openExpensePicker(row, everything); });
        children.push(el("div", { class: `imp-pick-card${chosen ? " on" : ""}` }, [
          el("div", { class: "imp-pick-k" }, chosen ? "Gasto elegido" : "Gasto del reembolso"),
          el("div", {}, [
            el("div", { class: "imp-dup-main" }, chosen ? clean(chosen) : "Aún no eliges el gasto"),
            ...(chosen && chosen.exact ? [el("span", { class: "imp-tag ok" }, "Mismo monto")] : []),
            ...(chosen && chosen.acct ? [el("span", { class: "imp-tag", style: "margin-left:6px;" }, chosen.acct)] : []),
            ...(chosen && chosen.value.startsWith("r:") ? [el("span", { class: "imp-tag", style: "margin-left:6px;" }, "Este estado")] : []),
          ]),
          open,
        ]));
      } else {
        const personSel = el("select", { class: "imp-cat" }, [
          el("option", { value: "" }, "Elige la persona"),
          ...peopleList.map((p) => el("option", { value: String(p.id) }, p.name)),
          el("option", { value: "__new" }, "+ Nueva persona"),
        ]);
        personSel.value = row.personChoice || "";
        personSel.addEventListener("change", () => {
          row.personChoice = personSel.value;
          row.personId = personSel.value && personSel.value !== "__new" ? Number(personSel.value) : null;
          renderReviewKeepScroll();
        });
        children.push(el("div", { class: "field-hint", style: "margin:8px 0 2px;" }, "¿De quién?"), personSel);
        if (row.personChoice === "__new") {
          const newInput = el("input", { class: "imp-cat", placeholder: "Nombre de la persona" });
          newInput.value = row.newPersonName || "";
          newInput.addEventListener("input", () => { row.newPersonName = newInput.value; });
          children.push(newInput);
        }
      }
      reimbursePanel = el("div", {}, children);
    }

    const destSelect = row.transfer
      ? el("select", { class: "imp-cat" }, destList.length
          ? destList.map((a) => el("option", { value: a.id }, accountPickerLabel(a)))
          : [el("option", { value: "" }, row.cardPayment ? "Crea la tarjeta para registrar este pago" : "No tienes otra cuenta activa")])
      : null;
    if (destSelect) {
      destSelect.value = row.toAccountId || "";
      destSelect.addEventListener("change", () => { row.toAccountId = parseInt(destSelect.value, 10) || null; });
    }

    const incomingTransfer = row.transfer && !row.cardPayment && m.kind === "refund";
    const xferCands = row.transfer && !row.cardPayment ? xferCandidates(row) : [];
    const linkedXfer = typeof row.xferChoice === "number" && xferCands.some((t) => t.id === row.xferChoice); // ya unida a una existente: no hay que elegir cuenta
    let xferPanel = null;
    if (xferCands.length) {
      const accName = (id) => (accounts.find((a) => a.id === id) || {}).name || "—";
      const descr = (t) => `${DateUtil.formatShort(t.date)} · ${accName(t.accountId)} → ${accName(t.toAccountId)} · ${Money.format(t.amountCents)}`;
      const setX = (v) => { row.xferChoice = v; row.xferOpen = false; renderReviewKeepScroll(); };
      const chosenTx = typeof row.xferChoice === "number" ? xferCands.find((t) => t.id === row.xferChoice) : null;
      if (chosenTx) {
        const undo = el("button", { type: "button", class: "imp-dup-undo" }, "Deshacer");
        undo.addEventListener("click", (e) => { e.preventDefault(); setX(null); });
        xferPanel = el("div", {}, [el("div", { class: "imp-dup-strip ok" }, [el("span", { style: "flex:1;min-width:0;" }, `✓ Unida a la transferencia del ${DateUtil.formatShort(chosenTx.date)}`), undo]), el("div", { class: "field-hint", style: "margin-top:4px;" }, `${descr(chosenTx)} · no se crea otra ni cambian los saldos.`)]);
      } else if (row.xferChoice === "other") {
        const chg = el("button", { type: "button", class: "imp-dup-undo" }, "Cambiar");
        chg.addEventListener("click", (e) => { e.preventDefault(); setX(null); });
        xferPanel = el("div", { class: "imp-dup-strip neutral" }, [el("span", { style: "flex:1;min-width:0;" }, "Se importa como transferencia nueva"), chg]);
      } else {
        xferPanel = el("div", {}, [
          el("div", { class: "imp-dup-strip warn", style: "cursor:default;" }, [el("span", { style: "flex:1;min-width:0;" }, `Ya tienes una transferencia igual (${DateUtil.formatShort(xferCands[0].date)})`)]),
          ...xferCands.map((t) => el("div", { class: "imp-dup-card" }, [
            el("div", { class: "imp-dup-main" }, t.merchant || "Transferencia"),
            el("div", { class: "field-hint" }, descr(t)),
            el("div", { class: "imp-dup-btns" }, [
              (() => { const b = el("button", { type: "button", class: "imp-dup-btn primary" }, "Es la misma"); b.addEventListener("click", (e) => { e.preventDefault(); setX(t.id); }); return b; })(),
              (() => { const b = el("button", { type: "button", class: "imp-dup-btn" }, "Es otra"); b.addEventListener("click", (e) => { e.preventDefault(); setX("other"); }); return b; })(),
            ]),
          ])),
        ]);
      }
    }
    let cuotaHint = null;
    if (counted) {
      cuotaHint = el("div", { class: "field-hint", style: "margin:4px 0;" }, "Esta cuota es parte de la compra a meses que ya cuenta como un solo gasto. Al importar NO se crea otro gasto: solo avanza en qué cuota vas.");
    } else if (row.msiKey) {
      cuotaHint = el("div", { class: "field-hint", style: "margin:4px 0;" }, "Es la compra completa: se registra una sola vez (con su reparto y bonificaciones). Las cuotas mensuales de esta compra ya no cuentan como gasto.");
    } else if (row.cuota && !row.transfer && !row.refund) {
      const key = StatementImporters.merchantKey(m.description);
      const plan = installmentPlans.find((x) => x.key === key && x.accountId === state.accountId);
      const txt = plan
        ? (plan.paidMonths || 0) >= row.cuota.n
          ? `Tu compra a meses "${plan.name}" ya va en la cuota ${plan.paidMonths}. Esta es una cuota anterior: se guarda solo como gasto del ${DateUtil.formatShort(m.date)} y el avance de cuotas no cambia.`
          : `Tu compra a meses "${plan.name}" va en la cuota ${plan.paidMonths || 0}; al importar avanza a la ${row.cuota.n}.`
        : `No tienes esta compra a meses registrada; se crea desde "Compras a meses detectadas".`;
      cuotaHint = el("div", { class: "field-hint", style: "margin:4px 0;" }, txt);
    }
    const amountClass = row.transfer ? "transfer" : row.refund ? "income" : "expense";
    const amountSign = row.transfer ? "⇄ " : row.refund ? "+" : "-";
    const wrap = el("div", { class: `imp-row${row.selected ? "" : " off"}` }, [
      el("label", { class: "imp-check" }, [chk]),
      el("div", { class: "imp-main" }, [
        el("div", { class: "imp-top" }, [nameWrap, el("span", { class: `imp-amount ${amountClass}` }, `${amountSign}${Money.format(m.amountCents)}`), ...(cepIconBtn ? [cepIconBtn] : []), detailBtn]),
        el("div", { class: "imp-sub" }, [el("span", {}, DateUtil.formatShort(m.date)), ...tags]),
        ...(row.showDetail ? [detail] : []),
        ...(cuotaHint ? [cuotaHint] : []),
        ...(dupPanel ? [dupPanel] : []),
        ...(sharePanel ? [sharePanel] : []),
        ...(destSelect && !linkedXfer ? [el("div", { class: "field-hint", style: "margin:6px 0 2px;" }, row.cardPayment ? "Tarjeta a la que se pagó" : incomingTransfer ? "Cuenta de la que vino" : "Cuenta a la que se fue")] : []),
        ...(destSelect && !linkedXfer ? [destSelect] : []),
        ...(xferPanel ? [xferPanel] : []),
        ...(row.transfer || row.reimburse || row.payLink || linkedId ? [] : [select]),
        ...(reimbursePanel ? [reimbursePanel] : []),
        ...(payPanel ? [payPanel] : []),
        comment,
      ]),
    ]);
    return wrap;
  }

  function renderReviewKeepScroll() {
    const y = window.scrollY;
    renderReview();
    window.scrollTo(0, y);
  }

  function setAll(value) {
    state.rows.forEach((r) => { r.selected = value && !(r.already && !state.allowRe); });
    renderReviewKeepScroll();
  }

  // Lo que se importará: seleccionados, salvo pagos de tarjeta sin tarjeta destino
  function importable() {
    return state.rows.filter((r) => r.selected && !(r.already && !state.allowRe) && !(r.transfer && !r.toAccountId));
  }

  function refreshBar() {
    const chosen = importable();
    // Los pagos de tarjeta no son gasto: no suman al total
    const total = chosen.filter((r) => !r.transfer).reduce((s, r) => s + (r.refund ? -r.m.amountCents : r.m.amountCents), 0);
    const info = reviewBox.querySelector("#imp-bar-info");
    const go = reviewBox.querySelector("#imp-go");
    if (info) info.textContent = chosen.length ? `${chosen.length} movimientos · ${Money.format(total)}` : "Nada seleccionado";
    if (go) go.disabled = chosen.length === 0;
  }

  // ---------- Guardar ----------
  /** Abono de una persona: cobro + reembolso. Ya está en el saldo (viene del estado de cuenta). */
  async function saveImportedReimbursement(r, batch, now) {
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
      accountId: state.accountId,
      cycleId: null,
      createdAt: now,
    });
    const txId = await saveTransactionWithBalances({
      type: "income",
      amountCents: r.m.amountCents,
      accountId: state.accountId,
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
  async function saveImportedLoanOrDebtPayment(r, batch, now) {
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
      accountId: state.accountId,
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
          ? { id: uid(), date: r.m.date, amountCents: r.m.amountCents, accountId: state.accountId, importKey: r.importKey }
          : { id: uid(), date: r.m.date, amountCents: r.m.amountCents, note, accountId: state.accountId, transactionId: txId, importKey: r.importKey }];
      }
      await DB.setMeta(key, list);
    }
  }

  /** Reembolso (o cargo eliminado) de un gasto: se liga a ese gasto y no cuenta como ingreso */
  async function saveImportedRefundOfExpense(r, targetId, batch, now) {
    const target = await DB.get("transactions", targetId);
    await DB.add("transactions", {
      type: "income",
      amountCents: r.m.amountCents,
      accountId: state.accountId,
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

  async function doImport() {
    const go = reviewBox.querySelector("#imp-go");
    go.disabled = true;
    go.textContent = "Importando…";
    const { info } = state.parsed;
    const chosen = importable();
    const sinPrestamo = chosen.some((r) => r.payLink && !r.payId);
    if (sinPrestamo) {
      toast("Elige el préstamo o la deuda de cada pago", "error");
      go.disabled = false;
      go.textContent = "Importar";
      return;
    }
    const isRefundRow = (r) => r.reimburse && r.refund;
    const sinPersona = chosen.some((r) => isRefundRow(r) && r.reimburseKind !== "expense" && !r.personId && !(r.personChoice === "__new" && (r.newPersonName || "").trim()));
    const sinGasto = chosen.some((r) => isRefundRow(r) && r.reimburseKind === "expense" && !r.reimbTarget);
    const gastoFuera = chosen.some((r) => isRefundRow(r) && r.reimburseKind === "expense" && /^r:/.test(r.reimbTarget || "") && !chosen.some((o) => `r:${o.i}` === r.reimbTarget));
    const repartoMal = chosen.some((r) => r.shared && !r.transfer && !r.refund && r.shareIds && r.shareIds.length && (shareParts(r) || [0])[0] < 0);
    const problema = repartoMal ? "En un gasto compartido los montos suman más que el total" : sinPersona ? "Elige de quién es cada reembolso" : sinGasto ? "Elige de qué gasto es cada reembolso" : gastoFuera ? "Un reembolso apunta a un gasto de este estado de cuenta que no marcaste para importar" : null;
    if (problema) {
      toast(problema, "error");
      go.disabled = false;
      go.textContent = "Importar";
      return;
    }
    const reimp = chosen.filter((r) => r.already);
    if (reimp.length && !confirm(`${reimp.length} movimiento${reimp.length === 1 ? "" : "s"} que ya importaste antes. Si continúas quedarán duplicados. ¿Importar de todos modos?`)) {
      go.disabled = false;
      go.textContent = "Importar";
      return;
    }
    // Movimientos parecidos a un gasto que ya tienes y sin decidir: avisar antes de crear duplicados
    const sinDecidir = chosen.filter((r) => (r.dup && r.dup.candidates && !r.transfer && !r.refund && r.dupChoice == null) || (r.transfer && !r.cardPayment && r.xferChoice == null && xferCandidates(r).length));
    if (sinDecidir.length && !confirm(`${sinDecidir.length} movimiento${sinDecidir.length === 1 ? "" : "s"} se parece${sinDecidir.length === 1 ? "" : "n"} a gastos que ya tienes y no decidiste si son el mismo. Si continúas se importarán como gastos nuevos (puede quedar duplicado). ¿Continuar?`)) {
      go.disabled = false;
      go.textContent = "Importar";
      return;
    }
    const batch = `${info.bank}-${info.last4}-${info.cutDate || "s/f"}`;
    // Guardar el periodo real del estado (no solo las fechas de los movimientos) para el cuadro de estados
    if (info.periodStart && info.periodEnd) {
      const per = { ...(await DB.getMeta("statementPeriods", {})) };
      per[batch] = { from: info.periodStart, to: info.periodEnd };
      await DB.setMeta("statementPeriods", per);
    }
    const now = new Date().toISOString();
    const monthCount = {};
    let linked = 0;

    try {
      const idByRow = {}; // movimiento del estado de cuenta -> id del gasto guardado (para ligar reembolsos)
      const refundsOfExpenses = [];
      const skipNow = [];
      for (const r of chosen) {
        if (cuotaCounted(r)) { skipNow.push(r.importKey); continue; } // ya contada en la compra completa: no crea otro gasto
        if (r.payLink && !r.transfer && !r.reimburse) {
          await saveImportedLoanOrDebtPayment(r, batch, now);
          const mk0 = DateUtil.monthKey(r.m.date);
          monthCount[mk0] = (monthCount[mk0] || 0) + 1;
          continue;
        }
        if (r.reimburse && r.refund) {
          if (r.reimburseKind === "expense") refundsOfExpenses.push(r);
          else await saveImportedReimbursement(r, batch, now);
          continue;
        }
        if (r.transfer && typeof r.xferChoice === "number") {
          // Es la transferencia que ya registraste: se le pone la marca del estado de cuenta, sin crear otra ni mover saldos
          const existingX = await DB.get("transactions", r.xferChoice);
          if (existingX && !existingX.importKey) {
            existingX.importKey = r.importKey;
            existingX.importBatch = batch;
            await DB.put("transactions", existingX);
            idByRow[r.i] = existingX.id;
            linked++;
            continue;
          }
        }
        if (typeof r.dupChoice === "number" && !r.transfer && !r.refund) {
          // Es el gasto que ya registraste: se le pone la marca del estado de cuenta, sin crear otro ni mover saldos
          const existing = await DB.get("transactions", r.dupChoice);
          if (existing && !existing.importKey) {
            existing.importKey = r.importKey;
            existing.importBatch = batch;
            const raw = r.m.rawDescription.replace(/\s+/g, " ");
            const extra = [r.comment && r.comment.trim(), raw].filter(Boolean).filter((x) => !(existing.note || "").includes(x));
            existing.note = [existing.note, ...extra].filter(Boolean).join(" · ");
            if (existing.amountCents !== r.m.amountCents) {
              // El monto real del estado de cuenta manda: se corrige el gasto, su reparto y el saldo
              const old = { ...existing };
              const ratio = r.m.amountCents / existing.amountCents;
              if (existing.split) {
                const others = existing.split.participants.map((p) => ({ ...p, shareCents: Math.round(p.shareCents * ratio) }));
                existing.split = { ...existing.split, participants: others, myShareCents: r.m.amountCents - others.reduce((x, p) => x + p.shareCents, 0) };
              }
              existing.amountCents = r.m.amountCents;
              if (existing.balanceApplied === false) await DB.put("transactions", existing);
              else await saveTransactionWithBalances(existing, old);
            } else {
              await DB.put("transactions", existing);
            }
            idByRow[r.i] = existing.id;
            linked++;
            continue;
          }
        }
        const shareIds = r.shared && !r.transfer && !r.refund ? r.shareIds || [] : [];
        if (shareIds.length) {
          const parts = shareParts(r);
          r.sharedSplit = { myShareCents: parts[0], participants: shareIds.map((personId, i) => ({ personId, shareCents: parts[i + 1], paid: false })) };
        }
        // Quienes ya pagaron su parte: se registra su pago (historial: no mueve saldos)
        if (r.sharedSplit) {
          for (const part of r.sharedSplit.participants) {
            const accId = (r.sharePaid || {})[part.personId];
            if (!accId || part.shareCents <= 0) continue;
            const person = peopleList.find((x) => x.id === part.personId);
            const colId = await DB.add("collections", { personId: part.personId, amountCents: part.shareCents, method: "transfer", date: r.m.date, note: `Parte de ${r.name && r.name.trim() ? r.name.trim() : r.m.description}`, accountId: accId, cycleId: null, createdAt: now });
            const reimbId = await DB.add("transactions", {
              type: "income", amountCents: part.shareCents, accountId: accId, toAccountId: null, categoryId: null,
              merchant: `Reembolso · ${person ? person.name : "—"}`, note: `Parte de ${r.name && r.name.trim() ? r.name.trim() : r.m.description}`,
              date: r.m.date, isRecurring: false, recurringDay: null, attachment: null, source: "reembolso", reimbursement: true,
              collectionId: colId, pendingSplit: false, importBatch: batch, balanceApplied: false, createdAt: now,
            });
            const col = await DB.get("collections", colId);
            col.reimbursementTxId = reimbId;
            await DB.put("collections", col);
            part.paid = true;
            part.collectionId = colId;
          }
        }
        idByRow[r.i] = await DB.add("transactions", {
          type: r.transfer ? "transfer" : r.refund ? "income" : "expense",
          amountCents: r.m.amountCents,
          // Transferencia que ENTRÓ a esta cuenta: sale de la otra cuenta y llega a esta
          accountId: r.transfer && r.m.kind === "refund" && !r.cardPayment ? r.toAccountId : state.accountId,
          toAccountId: r.transfer ? (r.m.kind === "refund" && !r.cardPayment ? state.accountId : r.toAccountId) : null,
          categoryId: r.transfer || r.reimburse ? null : r.categoryId,
          merchant: r.name && r.name.trim() ? r.name.trim() : r.m.description,
          note: [r.comment && r.comment.trim(), r.m.rawDescription.replace(/\s+/g, " ")].filter(Boolean).join(" · "),
          date: r.m.date,
          isRecurring: false,
          recurringDay: null,
          attachment: null,
          source: "import",
          split: r.sharedSplit || null,
          pendingSplit: !!r.shared && !r.refund && !r.transfer && !r.sharedSplit,
          importKey: r.importKey,
          importBatch: batch,
          balanceApplied: false, // historial: el saldo de la cuenta ya lo incluye
          createdAt: now,
        });
        const mk = DateUtil.monthKey(r.m.date);
        monthCount[mk] = (monthCount[mk] || 0) + 1;
      }
      // Reembolsos de un gasto: ya existen todos los gastos de este estado de cuenta
      for (const r of refundsOfExpenses) {
        const [kindKey, rawId] = r.reimbTarget.split(":");
        const targetId = kindKey === "r" ? idByRow[Number(rawId)] : Number(rawId);
        if (targetId) await saveImportedRefundOfExpense(r, targetId, batch, now);
      }

      // Recordar la categoría elegida para cada comercio (para los próximos estados de cuenta)
      const mem = { ...(await DB.getMeta("merchantCategories", {})) };
      for (const r of chosen) {
        if (r.categoryId && !r.refund && !r.transfer && typeof r.dupChoice !== "number") mem[StatementImporters.merchantKey(r.m.description)] = r.categoryId;
      }
      await DB.setMeta("merchantCategories", mem);
      // Recordar a qué cuenta fue cada transferencia entre tus cuentas
      const tmem = { ...(await DB.getMeta("transferAccounts", {})) };
      for (const r of chosen) {
        if (r.transfer && !r.cardPayment && r.toAccountId && typeof r.xferChoice !== "number" && !isGenericTransferKey(StatementImporters.merchantKey(r.m.description))) tmem[StatementImporters.merchantKey(r.m.description)] = r.toAccountId;
      }
      await DB.setMeta("transferAccounts", tmem);
      // Recordar en qué cuenta te pagó cada persona (para sugerirla la próxima vez)
      const pmem = { ...(await DB.getMeta("personPayAccount", {})) };
      for (const r of chosen) {
        if (r.shared && r.sharePaid) for (const [pid, acc] of Object.entries(r.sharePaid)) if (acc) pmem[pid] = acc;
      }
      await DB.setMeta("personPayAccount", pmem);

      // Recordar: compras a meses contadas completas y cuotas consumidas sin gasto
      const newCounted = chosen.filter((r) => r.msiKey).map((r) => `${state.accountId}|${r.msiKey}`);
      if (newCounted.length) await DB.setMeta("msiCounted", [...new Set([...msiCountedList, ...newCounted])]);
      if (skipNow.length) await DB.setMeta("importSkipKeys", [...new Set([...skipKeysList, ...skipNow])]);

      // Compras a meses confirmadas: crear el plan o avanzar su cuota actual
      const checkedPlans = (state.installments || []).filter((p) => p.checked);
      if (checkedPlans.length) {
        const plans = [...(await DB.getMeta("installments", []))];
        for (const p of checkedPlans) {
          const existing = plans.find((x) => x.key === p.key && x.accountId === state.accountId);
          if (existing) {
            existing.totalMonths = p.total;
            existing.monthlyCents = p.monthlyCents;
            existing.paidMonths = Math.max(existing.paidMonths || 0, p.current);
          } else {
            plans.push({
              id: uid(),
              name: p.name,
              key: p.key,
              accountId: state.accountId,
              totalMonths: p.total,
              monthlyCents: p.monthlyCents,
              totalCents: p.monthlyCents * p.total,
              paidMonths: p.current,
              createdAt: now,
            });
          }
        }
        await DB.setMeta("installments", plans);
      }

      // Datos de la cuenta: últimos 4 dígitos (para reconocerla la próxima vez) y, si lo pediste, límite/corte/pago
      const account = await DB.get("accounts", state.accountId);
      if (account) {
        if (info.last4) account.statementLast4 = info.last4;
        if (state.updateCard && account.type === "credit") {
          if (info.limitCents) account.creditLimitCents = info.limitCents; // lo gastado no cambia: el saldo sigue igual
          if (info.cutDate) {
            account.cutDay = DateUtil.parseISO(info.cutDate).getDate();
            account.cutRefDate = DateUtil.nextOccurrence(account.cutDay);
          }
          if (info.dueDate) {
            account.dueDay = DateUtil.parseISO(info.dueDate).getDate();
            account.dueRefDate = DateUtil.nextOccurrence(account.dueDay);
          }
          if (info.cutDate) account.statementCutDate = info.cutDate; // para no volver a pisar con estados viejos
        }
        await DB.put("accounts", account);
      }

      const topMonth = Object.entries(monthCount).sort((a, b) => b[1] - a[1])[0];
      const skipped = state.rows.filter((r) => r.selected && r.transfer && !r.toAccountId).length;
      toast(`${chosen.length - linked} movimientos importados${linked ? ` · ${linked} unidos a gastos que ya tenías` : ""}${skipped ? ` · ${skipped} pago(s) sin tarjeta, no importados` : ""}`, "success");
      clearDraft();
      Router.guard = null;
      Router.navigate(`/transactions?month=${topMonth ? topMonth[0] : DateUtil.monthKey()}`);
    } catch (err) {
      console.error(err);
      toast("No se pudo importar. Intenta de nuevo.", "error");
      go.disabled = false;
      go.textContent = "Importar";
    }
  }
}

window.renderImportStatement = renderImportStatement;
