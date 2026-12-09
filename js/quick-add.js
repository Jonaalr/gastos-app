/**
 * quick-add.js — Registro rápido de un gasto.
 *
 * El botón + abre esta hoja: monto con teclado propio, tus comercios frecuentes como botones,
 * y la cuenta y categoría ya sugeridas según tu historial. Un gasto habitual queda en
 * monto -> comercio -> Guardar. Lo demás (reparto, nota, domiciliado) vive en "Más opciones".
 * Ingreso y Transferencia usan la misma hoja, cada uno solo con los campos que necesita.
 *
 * También se usa como confirmación corta de una captura o un dictado.
 */

function qaNorm(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Cuentas desde las que se puede pagar un gasto (mismo criterio que el formulario completo) */
function expenseAccounts(accounts) {
  return accounts.filter((a) => !a.archived && (a.type !== "savings" || a.spendable)).sort(accountPickerCompare);
}

/**
 * Hábitos de gasto a partir del historial (últimos 180 días):
 *  - list: comercios ordenados por frecuencia y recencia, con su cuenta y categoría habituales
 *  - find(texto): el comercio del historial que corresponde a un texto (exacto o por inicio)
 *  - lastAccountId: la cuenta del último gasto que registraste tú (no importado)
 *  - topCategoryIds: categorías de gasto que más usas (frecuencia con peso por recencia)
 *  - lastIncomeAccountId, topIncomeCategoryIds: lo mismo para ingresos (sin reembolsos en el orden)
 *  - lastTransfer: { accountId, toAccountId } de la última transferencia que registraste
 */
async function loadSpendingHabits() {
  const txs = await DB.getAll("transactions");
  const today = DateUtil.todayISO();
  const map = new Map();
  let lastAccountId = null;
  let lastStamp = "";
  const catScore = new Map();
  let lastIncomeAccountId = null;
  let lastIncomeStamp = "";
  let lastTransfer = null;
  let lastTransferStamp = "";
  const incomeCatScore = new Map();
  for (const t of txs) {
    if (t.type === "income" || t.type === "transfer") {
      const mine = t.balanceApplied !== false; // registrado por ti, no importado
      const stamp = t.createdAt || "";
      if (t.type === "income") {
        if (mine && stamp > lastIncomeStamp) { lastIncomeStamp = stamp; lastIncomeAccountId = t.accountId; }
        if (t.categoryId && t.date && !t.reimbursement) {
          const age = DateUtil.daysBetween(t.date.slice(0, 10), today);
          if (age <= 365 && age >= -1) incomeCatScore.set(t.categoryId, (incomeCatScore.get(t.categoryId) || 0) + 1 / (1 + Math.max(0, age) / 30));
        }
      } else if (mine && t.toAccountId && stamp > lastTransferStamp) {
        lastTransferStamp = stamp;
        lastTransfer = { accountId: t.accountId, toAccountId: t.toAccountId };
      }
      continue;
    }
    if (t.type !== "expense") continue;
    const manual = t.balanceApplied !== false;
    if (t.categoryId && t.date) {
      const age = DateUtil.daysBetween(t.date.slice(0, 10), today);
      if (age <= 180 && age >= -1) catScore.set(t.categoryId, (catScore.get(t.categoryId) || 0) + 1 / (1 + Math.max(0, age) / 30));
    }
    if (manual && !t.isRecurring && (t.createdAt || "") > lastStamp) {
      lastStamp = t.createdAt || "";
      lastAccountId = t.accountId;
    }
    const name = (t.merchant || "").trim();
    if (!name || t.isRecurring || t.cycleId || !t.date) continue;
    const days = DateUtil.daysBetween(t.date.slice(0, 10), today);
    if (days > 180 || days < -1) continue;
    const key = qaNorm(name);
    if (!key) continue;
    let e = map.get(key);
    if (!e) {
      e = { key, name, score: 0, count: 0, stamp: "", accountId: null, cats: new Map() };
      map.set(key, e);
    }
    e.count += 1;
    e.score += (manual ? 2 : 1) / (1 + Math.max(0, days) / 30);
    const stamp = t.date + (t.createdAt || "");
    if (stamp > e.stamp) {
      e.stamp = stamp;
      e.name = name;
      e.accountId = t.accountId;
    }
    if (t.categoryId) e.cats.set(t.categoryId, (e.cats.get(t.categoryId) || 0) + 1);
  }
  const list = [...map.values()].sort((a, b) => b.score - a.score);
  for (const e of list) {
    e.categoryId = [...e.cats.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }
  function find(text) {
    const k = qaNorm(text);
    if (!k) return null;
    if (map.has(k)) return map.get(k);
    if (k.length < 3) return null;
    // "oxxo centro" -> "oxxo", o lo que llevas escrito -> el comercio que empieza igual
    return list.find((e) => e.key.length >= 3 && (k.startsWith(e.key) || e.key.startsWith(k))) || null;
  }
  const topCategoryIds = [...catScore.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const topIncomeCategoryIds = [...incomeCatScore.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return { list, find, lastAccountId, topCategoryIds, lastIncomeAccountId, topIncomeCategoryIds, lastTransfer };
}

/** Categoría sugerida para un comercio: primero tu historial, luego las reglas de la categoría */
async function suggestCategoryFor(merchant, habits, kind = "expense") {
  const hit = kind === "expense" && habits ? habits.find(merchant) : null;
  if (hit && hit.categoryId) return hit.categoryId;
  if (kind === "expense" && window.StatementImporters && StatementImporters.merchantKey) {
    // Lo que elegiste al importar estados de cuenta para este mismo comercio
    const memory = await DB.getMeta("merchantCategories", {});
    const remembered = memory[StatementImporters.merchantKey(merchant)];
    if (remembered && (await DB.get("categories", remembered))) return remembered;
  }
  return suggestCategory(merchant, kind);
}

/** Mientras el teclado del iPhone está abierto, sube la hoja para que no la tape */
function liftSheetAboveKeyboard(backdrop, sheet) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const fit = () => {
    const covered = Math.round(window.innerHeight - vv.height - vv.offsetTop);
    const open = covered > 80;
    backdrop.style.paddingBottom = open ? `${covered}px` : "";
    sheet.style.maxHeight = open ? `${Math.round(vv.height - 8)}px` : "";
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  return () => {
    vv.removeEventListener("resize", fit);
    vv.removeEventListener("scroll", fit);
  };
}

/**
 * Abre el registro rápido.
 * prefill: { amountCents, merchant, date, accountId, categoryId, source, notice, capture } (captura o dictado)
 * capture (solo capturas): { amountStatus, candidates, merchantStatus, dateSource, dateNote, bankName } para marcar
 * lo leído, lo estimado y lo pendiente, y ofrecer los importes posibles.
 */
async function openQuickAdd({ prefill = null, existing = null, onSaved = null } = {}) {
  const allAccounts = (await DB.getAll("accounts")).filter((a) => !a.archived);
  const accounts = expenseAccounts(allAccounts);
  if (accounts.length === 0) {
    toast("Primero crea una cuenta en Dinero → Cuentas", "error");
    return;
  }
  // Mismos criterios que el formulario completo: ingreso sin tarjetas de crédito; transferencia, todas
  const incomeAccounts = allAccounts.filter((a) => a.type !== "credit").sort(accountPickerCompare);
  const transferAccounts = allAccounts.slice().sort(accountPickerCompare);
  const [habits, categories, incomeCategories] = await Promise.all([
    loadSpendingHabits(),
    DB.getAllByIndex("categories", "kind", "expense"),
    DB.getAllByIndex("categories", "kind", "income"),
  ]);
  const inList = (list) => (id) => (list.some((a) => a.id === id) ? id : null);
  const validAccount = inList(accounts);
  const validIncome = inList(incomeAccounts);
  const validTransfer = inList(transferAccounts);

  // Editar: los movimientos simples se corrigen aquí mismo (teclado, categoría, fecha, cuenta); el resto, en el formulario completo
  const edit = !!existing;
  if (edit) {
    const catOk = !existing.categoryId || (existing.type === "income" ? incomeCategories : categories).some((c) => c.id === existing.categoryId);
    const accOk = existing.type === "expense" ? validAccount(existing.accountId) : existing.type === "income" ? validIncome(existing.accountId)
      : validTransfer(existing.accountId) && validTransfer(existing.toAccountId);
    if (!txIsSimple(existing) || !catOk || !accOk || !/^\d{4}-\d{2}-\d{2}/.test(existing.date || "")) {
      openTransactionSheet({ existing, onSaved });
      return;
    }
    prefill = { amountCents: existing.amountCents, merchant: existing.type === "transfer" ? existing.note || "" : existing.merchant || "", date: existing.date.slice(0, 10), accountId: existing.accountId, categoryId: existing.categoryId, source: "edit" };
  }
  const originalExisting = edit ? DB.snapshot(existing) : null;
  const session = edit ? await DB.openForm() : null;

  const today = DateUtil.todayISO();
  const state = {
    type: "expense",
    amount: "",
    date: (prefill?.date || today).slice(0, 10),
    // Si la captura reconoció el banco, esa cuenta manda; si no, se sugiere por historial
    accountTouched: edit || !!validAccount(prefill?.accountId),
    categoryTouched: edit || !!prefill?.categoryId,
    incomeCatTouched: edit,
  };
  if (prefill?.amountCents) {
    state.amount = (prefill.amountCents / 100).toFixed(2).replace(/\.00$/, "");
  }
  // Captura: qué se leyó bien, qué es estimado y qué falta (para marcarlo y pedir que lo confirmes)
  const cap = prefill?.capture || null;
  const DATE_HINTS = { today: "Fecha estimada", file: "Fecha de la imagen", relative: "Fecha estimada", "text-ambiguous": "¿Día o mes? Revísala" };
  const capFields = cap
    ? {
        amount: cap.amountStatus === "ok" ? ["ok", ""] : ["pend", "¿Cuál es el importe?"],
        date: cap.dateSource === "text" ? ["ok", ""] : ["est", DATE_HINTS[cap.dateSource] || "Fecha estimada"],
        merchant: cap.merchantStatus === "ok" ? ["ok", ""] : cap.merchantStatus === "guess" ? ["est", "Revisa el comercio"] : ["pend", "No pude leer el comercio"],
      }
    : null;
  // Los importes a elegir solo aparecen cuando de verdad hay duda
  const capCands = cap && cap.amountStatus === "pick" ? cap.candidates : [];
  let dupTxs = null; // gastos ya guardados, para avisar si esta captura parece repetida

  const backdrop = el("div", { class: "sheet-backdrop" });
  const sheet = el("div", { class: `sheet qa-sheet qa-is-expense${cap ? " qa-cap" : ""}${edit ? " qa-edit" : ""}` });
  backdrop.appendChild(sheet);
  const unlift = liftSheetAboveKeyboard(backdrop, sheet);
  const close = () => {
    unlift();
    backdrop.remove();
  };
  // Solo se cierra si el toque empezó y terminó fuera de la hoja (la hoja cambia de alto al escribir)
  let downOutside = false;
  backdrop.addEventListener("pointerdown", (e) => { downOutside = e.target === backdrop; });
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop && downOutside) close();
  });

  const dayISO = (n) => {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return DateUtil.toISO(d);
  };
  const dateChoices = [
    [dayISO(0), "Hoy"],
    [dayISO(1), "Ayer"],
    [dayISO(2), "Antier"],
  ];
  if (!dateChoices.some(([iso]) => iso === state.date)) dateChoices.unshift([state.date, DateUtil.formatShort(state.date)]);
  const opts = (list) => list.map((a) => `<option value="${a.id}">${escapeHtml(accountPickerLabel(a))}</option>`).join("");
  const catOpts = (list) => `<option value="">Sin categoría</option>${list.map((c) => `<option value="${c.id}">${escapeHtml(categoryLabel(c))}</option>`).join("")}`;

  sheet.innerHTML = `
    <div class="sheet-header qa-header">
      <h2 id="qa-title">${edit ? "Editar movimiento" : "Nuevo gasto"}</h2>
      <div class="qa-tools">
        ${edit
          ? '<button type="button" class="qa-tool qa-del" id="qa-delete">Eliminar</button>'
          : `<button type="button" class="qa-tool qa-only-expense" id="qa-capture">${svgIcon("camera", 16)}<span>Capturas</span></button>
        <button type="button" class="qa-tool qa-only-expense" id="qa-voice">${svgIcon("mic", 16)}<span>Dictar</span></button>`}
        <button type="button" class="sheet-close" id="qa-close" aria-label="Cerrar">✕</button>
      </div>
    </div>
    ${prefill?.notice && !capFields ? `<div class="capture-notice">${escapeHtml(prefill.notice)}</div>` : ""}

    <div class="cap-dup qa-only-expense" id="cap-dup" hidden></div>

    <div class="segmented qa-type"${edit ? " hidden" : ""}>
      <button type="button" class="active" data-type="expense">Gasto</button>
      <button type="button" data-type="income">Ingreso</button>
      <button type="button" data-type="transfer">Transferencia</button>
    </div>

    <div class="qa-amount" id="qa-amount" aria-live="polite"><span class="qa-cur">$</span><span id="qa-amount-val">0</span></div>
    ${cap && cap.amountStatus === "ok" ? `<div class="cap-src qa-only-expense" id="cap-src">${svgIcon("camera", 12)}<span>De la captura</span></div>` : ""}
    ${capCands.length ? `<div class="cap-cands qa-only-expense" id="cap-cands"><span class="cap-cands-label">¿Cuál es el importe?</span>${capCands.map((c) => `<button type="button" class="cap-cand" data-cents="${c.cents}">${Money.format(c.cents)}${c.label ? `<small>${escapeHtml(c.label)}</small>` : ""}</button>`).join("")}</div>` : ""}

    <div class="qa-where">
      <input type="text" id="qa-merchant" placeholder="¿En dónde? (opcional)" autocomplete="off" autocapitalize="words" value="${escapeHtml(prefill?.merchant || "")}">
      <div class="qa-date"><select id="qa-date" aria-label="Fecha">
        ${dateChoices.map(([iso, label]) => `<option value="${iso}" ${iso === state.date ? "selected" : ""}>${label}</option>`).join("")}
        <option value="__other__">Otra fecha…</option>
      </select></div>
    </div>
    <div class="cap-hints qa-only-expense" id="cap-hints" hidden></div>
    <div class="qa-chips qa-only-expense" id="qa-chips"></div>

    <div class="qa-cats qa-not-transfer" id="qa-cats" role="group" aria-label="Categoría"><div class="qa-cats-row" id="qa-cats-row"></div><button type="button" class="chip qa-cat qa-cat-more" id="qa-cat-more" aria-haspopup="dialog">＋ Más</button></div>
    <div class="qa-hidden" aria-hidden="true">
      <select id="qa-category">${catOpts(categories)}</select>
      <select id="qa-category-in">${catOpts(incomeCategories)}</select>
    </div>

    <div class="qa-meta qa-only-expense${edit ? " qa-edit-meta" : ""}">
      <div class="qa-account"><select id="qa-account" aria-label="Cuenta">${opts(accounts)}</select></div>
      <button type="button" class="qa-split" id="qa-split"${edit ? " hidden" : ""}>${svgIcon("users", 16)}<span>Repartir</span></button>
    </div>
    <div class="qa-meta qa-only-income">
      <div class="qa-account"><select id="qa-account-in" aria-label="Cuenta donde entra">${opts(incomeAccounts)}</select></div>
    </div>
    <div class="qa-transfer qa-only-transfer">
      <div class="qa-tr-row"><span class="qa-tr-label">Desde</span><div class="qa-account"><select id="qa-from" aria-label="Cuenta de origen">${opts(transferAccounts)}</select></div>
        <button type="button" class="qa-swap" id="qa-swap" aria-label="Intercambiar cuentas">⇅</button></div>
      <div class="qa-tr-row qa-tr-to"><span class="qa-tr-label">Hacia</span><div class="qa-account"><select id="qa-to" aria-label="Cuenta de destino">${opts(transferAccounts)}</select></div></div>
      <div class="qa-tr-info" id="qa-tr-info"></div>
    </div>

    <div class="qa-keypad" id="qa-keypad">
      ${["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "back"]
        .map((k) => `<button type="button" class="qa-key" data-key="${k}" ${k === "back" ? 'aria-label="Borrar"' : ""}>${k === "back" ? svgIcon("backspace", 22) : k}</button>`)
        .join("")}
    </div>

    <div class="btn-row qa-actions sheet-actions">
      <button type="button" class="btn btn-secondary" id="qa-more">Más opciones</button>
      <button type="button" class="btn" id="qa-save">${edit ? "Guardar cambios" : "Guardar"}</button>
    </div>
  `;
  document.body.appendChild(backdrop);

  const $ = (sel) => sheet.querySelector(sel);
  const accSel = $("#qa-account");
  const catSel = $("#qa-category");
  const incAccSel = $("#qa-account-in");
  const incCatSel = $("#qa-category-in");
  const fromSel = $("#qa-from");
  const toSel = $("#qa-to");
  const merchantInput = $("#qa-merchant");
  const setSelect = (sel, value) => {
    if (value === null || value === undefined || ![...sel.options].some((o) => o.value === String(value))) return false;
    sel.value = String(value);
    sel.dispatchEvent(new Event("change", { bubbles: true })); // refresca el botón del menú
    return true;
  };
  const num = (sel) => (sel.value ? parseInt(sel.value, 10) : null);

  // ---------- Monto ----------
  const amountCents = () => Money.toCents(state.amount || "0");
  function drawAmount() {
    const [int, dec] = state.amount.split(".");
    const intText = (int || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    $("#qa-amount-val").textContent = state.amount.includes(".") ? `${intText}.${dec || ""}` : intText;
    $("#qa-amount").classList.toggle("empty", !state.amount);
    sheet.querySelectorAll(".cap-cand").forEach((b) => b.classList.toggle("active", parseInt(b.dataset.cents, 10) === amountCents()));
    drawTransferInfo();
    refreshDup();
  }
  function pressKey(k) {
    let a = state.amount;
    if (k === "back") a = a.slice(0, -1);
    else if (k === ".") {
      if (!a.includes(".")) a = (a || "0") + ".";
    } else if (a.includes(".")) {
      if (a.split(".")[1].length < 2) a += k;
    } else if (a === "0") a = k;
    else if (a.length < 7) a += k;
    state.amount = a;
    $("#cap-src")?.remove();
    confirmField("amount");
    drawAmount();
  }
  sheet.querySelectorAll(".qa-key").forEach((btn) => btn.addEventListener("click", () => pressKey(btn.dataset.key)));
  // Tocar el monto regresa al teclado de números (cierra el teclado de letras)
  $("#qa-amount").addEventListener("click", () => merchantInput.blur());

  // ---------- Captura: indicaciones discretas junto al campo (solo lo estimado o dudoso) ----------
  function drawHints() {
    const box = $("#cap-hints");
    if (!box || !capFields) return;
    box.innerHTML = "";
    for (const f of ["merchant", "date"]) {
      const [kind, text] = capFields[f];
      if (kind !== "ok" && !capFields[f].confirmed) box.appendChild(el("span", { class: `cap-hint cap-hint-${f}`, "data-f": f }, text));
    }
    box.hidden = !box.children.length;
    updateTight();
  }
  // En pantallas bajas, si la captura trae algo extra (indicaciones, importes a elegir, aviso) la hoja se compacta;
  // sin nada extra queda idéntica al registro manual
  function updateTight() {
    const h = $("#cap-hints");
    sheet.classList.toggle("qa-tight", !!capCands.length || !!(h && !h.hidden) || sheet.classList.contains("qa-dup"));
  }
  drawHints();
  updateSaveState();
  // Con varios importes posibles, Guardar espera a que elijas uno (o lo escribas)
  function updateSaveState() {
    const blocked = state.type === "expense" && !!capFields && capFields.amount[0] === "pend";
    const btn = $("#qa-save");
    btn.disabled = blocked;
    btn.classList.toggle("is-blocked", blocked);
    btn.setAttribute("aria-disabled", blocked ? "true" : "false");
  }
  // El usuario tocó o corrigió ese dato: deja de estar «pendiente» o «estimado»
  function confirmField(f) {
    if (!capFields || !capFields[f] || capFields[f][0] === "ok") return;
    capFields[f] = ["ok", ""];
    capFields[f].confirmed = true;
    drawHints();
    updateSaveState();
  }
  sheet.querySelectorAll(".cap-cand").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.amount = (parseInt(btn.dataset.cents, 10) / 100).toFixed(2).replace(/\.00$/, "");
      $("#cap-src")?.remove();
      confirmField("amount");
      drawAmount();
    })
  );

  // ---------- Captura: aviso de posible duplicado (se puede guardar de todos modos) ----------
  function refreshDup() {
    const box = $("#cap-dup");
    if (!box) return;
    let hit = null;
    if (dupTxs && state.type === "expense" && amountCents() > 0) {
      hit = findCaptureDuplicate({ amountCents: amountCents(), accountId: num(accSel), date: state.date, merchant: merchantInput.value }, dupTxs);
    }
    box.hidden = !hit;
    sheet.classList.toggle("qa-dup", !!hit);
    updateTight();
    $("#qa-save").textContent = hit ? "Guardar de todos modos" : "Guardar";
    if (!hit) return;
    box.innerHTML = `<strong>${hit.level === "alta" ? "Parece que ya registraste este gasto" : "Podría estar repetido"}</strong>
      <span>Se parece a: ${escapeHtml(describeCaptureTx(hit.tx, allAccounts))}</span>`;
  }
  if (prefill?.source === "ocr") DB.getAll("transactions").then((list) => { dupTxs = list; refreshDup(); });

  // ---------- Sugerencias por historial ----------
  let applying = false;
  async function applyHabit(text) {
    if (state.type === "transfer") return;
    applying = true;
    if (state.type === "income") {
      // Ingreso: solo la categoría (tu historial de ingresos o las reglas de la categoría)
      if (!state.incomeCatTouched) {
        const catId = await suggestCategoryFor(text, habits, "income");
        if (catId) setSelect(incCatSel, catId);
      }
      applying = false;
      return;
    }
    const hit = habits.find(text);
    if (hit && !state.accountTouched) setSelect(accSel, validAccount(hit.accountId));
    if (!state.categoryTouched) {
      const catId = await suggestCategoryFor(text, habits);
      if (catId) setSelect(catSel, catId);
    }
    applying = false;
  }
  accSel.addEventListener("change", () => { if (!applying) { state.accountTouched = true; } refreshDup(); });
  catSel.addEventListener("change", () => { if (!applying) state.categoryTouched = true; drawCats(); });
  incCatSel.addEventListener("change", () => { if (!applying) state.incomeCatTouched = true; drawCats(); });

  // ---------- Categoría con un toque (gasto o ingreso) ----------
  // Fila deslizable con todas las categorías: primero las que más usas; sin historial, el orden
  // de tus categorías. "＋ Más" abre la lista completa en una ventana.
  const kinds = {
    expense: { sel: catSel, list: categories, top: habits.topCategoryIds, touch: () => { state.categoryTouched = true; } },
    income: { sel: incCatSel, list: incomeCategories, top: habits.topIncomeCategoryIds, touch: () => { state.incomeCatTouched = true; } },
  };
  for (const k of Object.values(kinds)) {
    k.byId = new Map(k.list.map((c) => [c.id, c]));
    k.ranked = [...k.top.filter((id) => k.byId.has(id)), ...k.list.map((c) => c.id).filter((id) => !k.top.includes(id))];
  }
  function drawCats(reveal) {
    const box = $("#qa-cats-row");
    const moreBtn = $("#qa-cat-more");
    const k = kinds[state.type];
    const keepLeft = box.scrollLeft;
    box.innerHTML = "";
    if (!k) return;
    const current = num(k.sel);
    let activeChip = null;
    for (const id of k.ranked) {
      const c = k.byId.get(id);
      if (!c) continue;
      const on = id === current;
      const chip = el("button", { type: "button", class: `chip qa-cat${on ? " active" : ""}`, "aria-pressed": on ? "true" : "false" }, [
        c.icon ? el("span", { class: "qa-cat-ico" }, c.icon) : null,
        el("span", { class: "qa-cat-name" }, c.name),
      ]);
      chip.addEventListener("click", () => {
        k.touch();
        setSelect(k.sel, on ? "" : id); // tocar la elegida la quita (Sin categoría)
      });
      if (on) activeChip = chip;
      box.appendChild(chip);
    }
    moreBtn.hidden = !k.ranked.length;
    moreBtn.onclick = () => openCatPicker(k);
    box.scrollLeft = keepLeft; // redibujar no debe mover la fila
    if (reveal && activeChip) {
      const r = activeChip.getBoundingClientRect(), br = box.getBoundingClientRect();
      if (r.left < br.left + 18 || r.right > br.right - 18) box.scrollLeft += r.left - br.left - 18;
    }
  }

  // Ventana con todas las categorías; al elegir una vuelve al registro rápido con ella marcada.
  function openCatPicker(k) {
    const current = num(k.sel);
    const backdrop = el("div", { class: "picker-backdrop catpick-backdrop" });
    const popup = el("div", { class: "picker-popup catpick", role: "dialog", "aria-modal": "true", "aria-label": "Categorías" });
    const close = () => backdrop.remove();
    const choose = (id) => {
      k.touch();
      setSelect(k.sel, id === null ? "" : id);
      close();
      drawCats(true);
    };
    popup.appendChild(el("div", { class: "catpick-head" }, [
      el("div", { class: "catpick-title" }, "Categorías"),
      el("button", { type: "button", class: "catpick-x", "aria-label": "Cerrar", onclick: close }, "✕"),
    ]));
    const list = el("div", { class: "catpick-list" });
    for (const id of k.ranked) {
      const c = k.byId.get(id);
      if (!c) continue;
      const on = id === current;
      const row = el("button", { type: "button", class: `catpick-row${on ? " active" : ""}`, "aria-pressed": on ? "true" : "false" }, [
        el("span", { class: "catpick-ico" }, c.icon || ""),
        el("span", { class: "catpick-name" }, c.name),
        on ? el("span", { class: "catpick-check", "aria-hidden": "true" }, "✓") : null,
      ]);
      row.addEventListener("click", () => choose(id));
      list.appendChild(row);
    }
    if (current) list.appendChild(el("button", { type: "button", class: "catpick-row catpick-none", onclick: () => choose(null) }, "Sin categoría"));
    popup.appendChild(list);
    backdrop.appendChild(popup);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
    document.body.appendChild(backdrop);
    list.querySelector(".active")?.scrollIntoView({ block: "center" });
  }

  // La fila de comercios frecuentes ya no se muestra (solo categorías); escribir el comercio sigue sugiriendo categoría y cuenta.
  function drawChips() {
    const box = $("#qa-chips");
    if (box) { box.innerHTML = ""; box.style.display = "none"; }
  }
  merchantInput.addEventListener("input", () => {
    confirmField("merchant");
    refreshDup();
    if (state.type !== "expense") return;
    drawChips();
    if (habits.list.some((e) => e.key === qaNorm(merchantInput.value))) applyHabit(merchantInput.value);
  });
  merchantInput.addEventListener("blur", () => { if (merchantInput.value.trim()) applyHabit(merchantInput.value); });
  // Con el teclado de letras abierto, el de números se guarda para dejar espacio
  // (con un pequeño retraso, para que la hoja no cambie de tamaño a medio toque)
  let typingTimer = null;
  const setTyping = (on) => {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => sheet.classList.toggle("qa-typing", on), on ? 250 : 120);
  };
  merchantInput.addEventListener("focus", () => setTyping(true));
  merchantInput.addEventListener("blur", () => setTyping(false));
  merchantInput.addEventListener("keydown", (e) => { if (e.key === "Enter") merchantInput.blur(); });

  // ---------- Transferencia: origen y destino ----------
  // Nunca la misma cuenta: al elegir en un lado la que está en el otro, se intercambian
  let lastFrom = null;
  let lastTo = null;
  const otherThan = (id) => transferAccounts.find((a) => a.id !== id)?.id ?? null;
  function syncPair(changed) {
    if (num(fromSel) === num(toSel)) {
      if (changed === "from") setSelect(toSel, lastFrom !== num(fromSel) && lastFrom !== null ? lastFrom : otherThan(num(fromSel)));
      else setSelect(fromSel, lastTo !== num(toSel) && lastTo !== null ? lastTo : otherThan(num(toSel)));
    }
    lastFrom = num(fromSel);
    lastTo = num(toSel);
    drawTransferInfo();
  }
  fromSel.addEventListener("change", () => { if (!applying) syncPair("from"); });
  toSel.addEventListener("change", () => { if (!applying) syncPair("to"); });
  $("#qa-swap").addEventListener("click", () => {
    const f = num(fromSel);
    const t = num(toSel);
    applying = true;
    setSelect(fromSel, t);
    setSelect(toSel, f);
    applying = false;
    syncPair("swap");
  });
  // Saldo de la cuenta de origen y cómo quedaría (mismo cálculo que el formulario completo)
  function drawTransferInfo() {
    const box = $("#qa-tr-info");
    if (!box || state.type !== "transfer") return;
    box.innerHTML = "";
    if (transferAccounts.length < 2) {
      box.appendChild(el("div", { class: "tr-warn" }, "Necesitas al menos dos cuentas para transferir."));
      return;
    }
    const acc = transferAccounts.find((a) => a.id === num(fromSel));
    if (!acc) return;
    const isCredit = acc.type === "credit" && typeof creditInfo === "function";
    const current = isCredit ? creditInfo(acc).available : acc.balanceCents;
    const after = current - amountCents();
    box.appendChild(el("div", { class: `tr-line tr-after${after < 0 ? " neg" : ""}` }, [
      el("span", {}, `En ${acc.name} te quedaría`),
      el("strong", {}, Money.format(after)),
    ]));
    if (after < 0) box.appendChild(el("div", { class: "tr-warn" }, "Esta transferencia dejaría la cuenta en negativo."));
  }

  // Valores iniciales: cuenta de la captura, o la del comercio, o la última que usaste
  applying = true;
  setSelect(accSel, validAccount(prefill?.accountId) || validAccount(habits.lastAccountId) || accounts[0].id);
  if (prefill?.categoryId) setSelect(catSel, prefill.categoryId);
  if (incomeAccounts.length) setSelect(incAccSel, validIncome(habits.lastIncomeAccountId) || incomeAccounts[0].id);
  // Transferencia: el último par que usaste; si no hay, tu cuenta habitual hacia otra
  const lt = habits.lastTransfer;
  const pairOk = lt && validTransfer(lt.accountId) && validTransfer(lt.toAccountId) && lt.accountId !== lt.toAccountId;
  const from0 = pairOk ? lt.accountId : validTransfer(habits.lastAccountId) || transferAccounts[0].id;
  setSelect(fromSel, from0);
  setSelect(toSel, pairOk ? lt.toAccountId : otherThan(from0) ?? from0);
  if (edit && existing.type === "income") { setSelect(incAccSel, existing.accountId); setSelect(incCatSel, existing.categoryId); }
  if (edit && existing.type === "transfer") { setSelect(fromSel, existing.accountId); setSelect(toSel, existing.toAccountId); }
  lastFrom = num(fromSel);
  lastTo = num(toSel);
  applying = false;
  if (!edit && merchantInput.value.trim()) await applyHabit(merchantInput.value);
  drawAmount();
  drawChips();
  drawCats(edit);

  // ---------- Tipo de movimiento (sin salir de la hoja) ----------
  const TITLES = edit ? { expense: "Editar gasto", income: "Editar ingreso", transfer: "Editar transferencia" } : { expense: "Nuevo gasto", income: "Nuevo ingreso", transfer: "Nueva transferencia" };
  const PLACEHOLDERS = { expense: "¿En dónde? (opcional)", income: "¿De dónde? (opcional)", transfer: "Descripción (opcional)" };
  function setType(type) {
    if (type === state.type) return;
    state.type = type;
    sheet.classList.remove("qa-is-expense", "qa-is-income", "qa-is-transfer");
    sheet.classList.add(`qa-is-${type}`);
    sheet.querySelectorAll(".qa-type button").forEach((b) => b.classList.toggle("active", b.dataset.type === type));
    $("#qa-title").textContent = TITLES[type];
    merchantInput.placeholder = PLACEHOLDERS[type];
    if (type === "expense") drawChips();
    $("#qa-cats-row").scrollLeft = 0;
    drawCats(edit);
    drawTransferInfo();
    refreshDup();
    updateSaveState();
  }
  sheet.querySelectorAll(".qa-type button").forEach((btn) => btn.addEventListener("click", () => setType(btn.dataset.type)));
  if (edit) { if (existing.type !== "expense") setType(existing.type); $("#qa-title").textContent = TITLES[existing.type]; }

  // ---------- Pasar al formulario completo ----------
  const currentPrefill = (extra = {}) => {
    const desc = merchantInput.value.trim();
    const base = { amountCents: amountCents(), date: state.date, source: prefill?.source || "manual" };
    if (state.type === "income") return { ...base, type: "income", merchant: desc, accountId: num(incAccSel), categoryId: num(incCatSel), ...extra };
    if (state.type === "transfer") return { ...base, type: "transfer", note: desc, accountId: num(fromSel), toAccountId: num(toSel), ...extra };
    return { ...base, type: "expense", merchant: desc, accountId: num(accSel), categoryId: num(catSel), ...extra };
  };
  const openFull = (extra) => {
    close();
    if (edit) {
      // Lo que ya corregiste aquí se conserva como borrador; lo guardado sigue siendo la referencia para los saldos
      const c = currentPrefill();
      openTransactionSheet({ existing: originalExisting, draft: { amountCents: c.amountCents, date: c.date, accountId: c.accountId, toAccountId: c.toAccountId ?? originalExisting.toAccountId, categoryId: c.categoryId ?? null, merchant: c.merchant ?? originalExisting.merchant, note: c.note ?? originalExisting.note }, onSaved });
      return;
    }
    openTransactionSheet({ prefill: currentPrefill(extra), onSaved });
  };
  $("#qa-more").addEventListener("click", () => openFull());
  $("#qa-split").addEventListener("click", () => openFull({ splitOpen: true }));
  $("#qa-date").addEventListener("change", (e) => {
    if (e.target.value === "__other__") openFull();
    else { state.date = e.target.value; confirmField("date"); refreshDup(); }
  });
  $("#qa-close").addEventListener("click", close);
  if (!edit) {
    $("#qa-capture").addEventListener("click", () => { close(); pickCaptureImage(); });
    $("#qa-voice").addEventListener("click", () => { close(); openVoiceSheet(); });
  } else {
    $("#qa-delete").addEventListener("click", () => confirmDeleteTransaction(originalExisting, { onDone: () => { close(); if (onSaved) onSaved(); } }));
  }

  // Con teclado físico (iPad o computadora) también se escribe el monto directo
  const onKey = (e) => {
    if (!document.body.contains(sheet)) return document.removeEventListener("keydown", onKey);
    const tag = (e.target && e.target.tagName) || ""; // la tecla viene de un campo de texto: no es para el monto
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.querySelector(".fsel-backdrop")) return;
    if (/^[0-9]$/.test(e.key) || e.key === ".") pressKey(e.key);
    else if (e.key === "Backspace") pressKey("back");
    else if (e.key === "Enter") $("#qa-save").click();
    else return;
    e.preventDefault();
  };
  document.addEventListener("keydown", onKey);

  // ---------- Guardar ----------
  let saving = false;
  $("#qa-save").addEventListener("click", async () => {
    if (saving || $("#qa-save").disabled) return;
    const amount = amountCents();
    if (!amount || amount <= 0) {
      toast("Escribe el monto", "error");
      $("#qa-amount").classList.remove("shake");
      void $("#qa-amount").offsetWidth;
      $("#qa-amount").classList.add("shake");
      return;
    }
    const desc = merchantInput.value.trim();
    const common = {
      amountCents: amount,
      date: state.date,
      isRecurring: false,
      recurringDay: null,
      split: null,
      pendingSplit: false,
      source: prefill?.source || "manual",
      createdAt: new Date().toISOString(),
    };
    let record;
    let msg;
    if (state.type === "income") {
      if (!incAccSel.value) { toast("Necesitas una cuenta que no sea tarjeta de crédito para recibir ingresos", "error"); return; }
      record = { ...common, type: "income", accountId: num(incAccSel), toAccountId: null, categoryId: num(incCatSel), merchant: desc, note: "" };
      msg = `Ingreso guardado · ${Money.format(amount)}${desc ? ` de ${desc}` : ""}`;
    } else if (state.type === "transfer") {
      const from = num(fromSel);
      const to = num(toSel);
      if (transferAccounts.length < 2 || !from || !to) { toast("Necesitas al menos dos cuentas para transferir", "error"); return; }
      if (from === to) { toast("Elige dos cuentas distintas", "error"); return; }
      record = { ...common, type: "transfer", accountId: from, toAccountId: to, categoryId: null, merchant: "", note: desc };
      const name = (id) => transferAccounts.find((a) => a.id === id)?.name || "";
      msg = `Transferencia guardada · ${Money.format(amount)} de ${name(from)} a ${name(to)}`;
    } else {
      record = { ...common, type: "expense", accountId: num(accSel), toAccountId: null, categoryId: num(catSel), merchant: desc, note: "" };
      msg = `Guardado · ${Money.format(amount)}${desc ? ` en ${desc}` : ""}`;
    }
    saving = true;
    if (edit) {
      // Conserva todo lo demás del movimiento (id, creación, origen…) y cambia solo lo corregido
      const next = { ...originalExisting, type: record.type, amountCents: record.amountCents, date: record.date, accountId: record.accountId, toAccountId: record.toAccountId, categoryId: record.categoryId };
      if (record.type === "transfer") next.note = record.note;
      else next.merchant = record.merchant;
      const same = ["amountCents", "date", "accountId", "toAccountId", "categoryId", "merchant", "note"].every((k) => (next[k] ?? null) === (originalExisting[k] ?? null));
      if (same) { close(); return; }
      try {
        await session.guard(() => saveTransactionWithBalances(next, originalExisting));
      } catch (e) {
        saving = false;
        throw e; // los errores de "cambió en otra pestaña" los explica el aviso general
      }
      toast("Cambios guardados", "success");
      close();
      if (onSaved) onSaved();
      return;
    }
    await saveTransactionWithBalances(record);
    toast(msg, "success");
    close();
    if (onSaved) onSaved();
  });
}

window.openQuickAdd = openQuickAdd;
window.loadSpendingHabits = loadSpendingHabits;
window.suggestCategoryFor = suggestCategoryFor;
window.expenseAccounts = expenseAccounts;
