/**
 * transaction-form.js — Sheet (modal) compartido para crear/editar una transacción.
 * Lo usan dashboard, transactions, calendar, etc.
 *
 * Pago entre varios: un gasto puede repartirse entre personas. Se guarda
 *   split = { myShareCents, participants: [{ personId, shareCents }] }
 * El saldo de la cuenta siempre baja por el total; tu gasto real es solo tu parte.
 */

async function openTransactionSheet({ existing = null, draft = null, prefill = null, onSaved = null } = {}) {
  const session = await DB.openForm();                        // R1: este formulario conserva SU generación (la de la pantalla desde la que se abrió)
  const originalExisting = existing ? DB.snapshot(existing) : null;
  const accounts = (await DB.getAll("accounts")).filter((a) => !a.archived);
  if (accounts.length === 0) {
    toast("Primero crea una cuenta en Ajustes → Cuentas", "error");
    return;
  }

  // Historial: última cuenta usada y categoría habitual de cada comercio (solo al crear)
  const habits = existing ? null : await loadSpendingHabits();
  const lastUsedAccount = habits && (prefill?.type || "expense") === "expense" ? accounts.find((a) => a.id === habits.lastAccountId) : null;

  // draft: cambios aún sin guardar que vienen de la edición rápida (existing sigue siendo lo guardado, para ajustar saldos)
  const data = existing ? (draft ? { ...existing, ...draft } : existing) : {
    type: prefill?.type || "expense",
    amountCents: prefill?.amountCents || 0,
    accountId: prefill?.accountId || lastUsedAccount?.id || accounts[0].id,
    toAccountId: prefill?.toAccountId || null,
    categoryId: prefill?.categoryId || null,
    merchant: prefill?.merchant || "",
    note: prefill?.note || "",
    date: prefill?.date || DateUtil.todayISO(),
    isRecurring: prefill?.isRecurring || false,
    recurringDay: null,
    source: prefill?.source || "manual",
    split: null,
  };

  const backdrop = el("div", { class: "sheet-backdrop" });
  const sheet = el("div", { class: "sheet" });
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);

  function close() {
    backdrop.remove();
  }
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });

  async function renderCategoryOptions(kind) {
    const cats = await DB.getAllByIndex("categories", "kind", kind);
    let html = `<option value="">Sin categoría</option>`;
    for (const c of cats) html += `<option value="${c.id}">${categoryLabel(c)}</option>`;
    html += `<option value="__new__">+ Nueva categoría…</option>`;
    return html;
  }

  let catOptionsExpense = await renderCategoryOptions("expense");
  let catOptionsIncome = await renderCategoryOptions("income");
  async function refreshCategoryOptions() {
    catOptionsExpense = await renderCategoryOptions("expense");
    catOptionsIncome = await renderCategoryOptions("income");
  }

  // "+ Nueva categoría…": abre la hoja de categoría y, al guardar, la deja seleccionada
  function wireNewCategory() {
    const sel = sheet.querySelector("#f-category");
    if (!sel) return;
    sel.addEventListener("change", async () => {
      if (sel.value !== "__new__") return;
      const kind = currentType === "income" ? "income" : "expense";
      sel.value = "";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      openCategoryEditSheet({
        kind,
        onSaved: async () => {
          await refreshCategoryOptions();
          const latest = (await DB.getAllByIndex("categories", "kind", kind))
            .sort((a, b) => b.id - a.id)[0];
          const target = sheet.querySelector("#f-category");
          if (!target) return;
          target.innerHTML = currentType === "income" ? catOptionsIncome : catOptionsExpense;
          if (latest) target.value = String(latest.id);
          target.dispatchEvent(new Event("change", { bubbles: true }));
        },
      });
    });
  }

  // Gasto: sin cuentas de rendimiento (salvo las marcadas "puedo pagar gastos"). Ingreso: sin tarjetas de crédito. Transferencia: todas.
  // Siempre en orden alfabético.
  function accountOptions(selectedId, type = data.type) {
    return accounts
      .filter((a) => (type === "expense" ? a.type !== "savings" || a.spendable : type === "income" ? a.type !== "credit" : true))
      .slice()
      .sort(accountPickerCompare)
      .map((a) => `<option value="${a.id}" ${a.id === selectedId ? "selected" : ""}>${accountPickerLabel(a)}</option>`)
      .join("");
  }

  // ---------- Estado del reparto ----------
  let people = (await DB.getAll("people")).sort((a, b) => a.name.localeCompare(b.name));
  // Domiciliado: cargo pendiente y quiénes ya lo pagaron (se muestran marcados)
  let pending = null;
  if (data.isRecurring && data.id) {
    await computeReceivables(); // asegura que existan los ciclos
    pending = await pendingCycleInfo(data.id);
  }
  // Cargo ya ligado a un domiciliado: quiénes ya pagaron este cargo (lo que muestra Pagos)
  const linkedPaid = !data.isRecurring && data.cycleId && data.split ? await cyclePaidIds(data.cycleId, data.split) : null;
  const split = {
    enabled: !!data.split || !!(prefill && prefill.splitOpen),
    // "Yo" participo en el gasto. Se apaga cuando pagaste algo que es solo de otras personas.
    includeMe: data.split ? data.split.myShareCents > 0 || data.split.participants.length === 0 : true,
    selected: new Set(data.split ? data.split.participants.map((p) => p.personId) : []),
    mode: data.split ? "manual" : "equal",
    manual: new Map(data.split ? data.split.participants.map((p) => [p.personId, p.shareCents]) : []),
    // En un domiciliado los pagos se llevan por ciclo (Dinero), no con "Ya te pagó"
    paid: new Set(data.isRecurring ? (pending ? [...pending.paidIds] : []) : linkedPaid ? [...linkedPaid] : data.split ? data.split.participants.filter((p) => p.paid).map((p) => p.personId) : []),
    paidInitial: new Set(pending ? [...pending.paidIds] : linkedPaid ? [...linkedPaid] : []), // ya pagados al abrir (su pago ya está registrado)
    pendingCycleId: pending ? pending.cycle.id : linkedPaid ? data.cycleId : null,
    paidAcc: new Map(), // personId -> cuenta donde entró su pago
    oldPay: false, // pago de un mes anterior: queda en el historial y no cambia el saldo
  };
  const payAccounts = () => accounts.filter((a) => !a.archived && a.type !== "credit").sort(accountPickerCompare);
  const defaultPayAccountId = () => payAccounts()[0]?.id || null;

  /** Calcula el reparto a partir del monto y la forma elegida. Devuelve error o el reparto. */
  function computeSplit() {
    const total = Money.toCents(sheet.querySelector("#f-amount").value);
    const ids = [...split.selected];
    if (ids.length === 0) return { error: "Elige al menos una persona para dividir el gasto" };

    if (split.mode === "equal") {
      // Partes iguales entre las personas y tú (o solo entre ellas, si tú no participas)
      const parts = splitEvenly(total, ids.length + (split.includeMe ? 1 : 0));
      return {
        total,
        myShareCents: split.includeMe ? parts[ids.length] : 0,
        participants: ids.map((personId, i) => ({ personId, shareCents: parts[i] })),
      };
    }

    const participants = ids.map((personId) => ({ personId, shareCents: split.manual.get(personId) ?? 0 }));
    const others = participants.reduce((s, p) => s + p.shareCents, 0);
    const myShareCents = total - others;
    if (myShareCents < 0) return { error: "Lo que te deben suma más que el total del gasto" };
    return { total, myShareCents, participants };
  }

  function updateSplitSummary() {
    const box = sheet.querySelector("#split-summary");
    if (!box) return;
    const res = computeSplit();
    if (res.error) {
      box.innerHTML = `<span style="color:var(--warn);">${escapeHtml(res.error)}</span>`;
      return;
    }
    // Te deben: solo lo que aún no te han pagado (las casillas marcadas ya no cuentan)
    const owed = res.participants.filter((p) => !split.paid.has(p.personId)).reduce((s, p) => s + p.shareCents, 0);
    const paidCents = res.participants.filter((p) => split.paid.has(p.personId)).reduce((s, p) => s + p.shareCents, 0);
    box.innerHTML = `Tu parte <b>${Money.format(res.myShareCents)}</b> · Te deben <b>${Money.format(owed)}</b>${paidCents ? ` · Ya te pagaron <b>${Money.format(paidCents)}</b>` : ""}`;
  }

  function renderSplitBox() {
    const box = sheet.querySelector("#split-box");
    if (!box) return;
    const res = computeSplit();
    const shares = new Map(!res.error ? res.participants.map((p) => [p.personId, p.shareCents]) : []);
    const nameOf = (id) => people.find((p) => p.id === id)?.name || "—";

    const meChip = split.mode === "equal" ? `<button type="button" class="chip ${split.includeMe ? "on" : ""}" data-me="1">Yo</button>` : "";
    const chips = meChip + people
      .map((p) => `<button type="button" class="chip ${split.selected.has(p.id) ? "on" : ""}" data-person="${p.id}">${escapeHtml(p.name)}</button>`)
      .join("");

    const recurringNow = !!sheet.querySelector("#f-recurring")?.checked;
    const rows = [...split.selected]
      .map((id) => {
        const paid = split.paid.has(id);
        const value = split.mode === "manual" ? Money.toInputValue(split.manual.get(id) ?? shares.get(id) ?? 0) : Money.toInputValue(shares.get(id) ?? 0);
        const accSel = paid && !split.paidInitial.has(id)
          ? `<div class="split-acc"><div class="field-hint" style="margin:0 0 4px;font-size:12px;">¿En qué cuenta tuya recibiste el pago de ${escapeHtml(nameOf(id))}?</div><select data-paid-acc="${id}" aria-label="¿En qué cuenta entró el pago?"><option value="">¿En qué cuenta entró?</option>${payAccounts()
              .map((a) => `<option value="${a.id}" ${a.id === (split.paidAcc.get(id) || defaultPayAccountId()) ? "selected" : ""}>${escapeHtml(accountPickerLabel(a))}</option>`)
              .join("")}</select></div>`
          : "";
        const chk = `<label class="split-paid${paid ? " on" : ""}"><input type="checkbox" class="split-paid-chk" data-paid="${id}" ${paid ? "checked" : ""}><span>Ya pagó</span></label>`;
        return `<div class="split-row">
          <span>${escapeHtml(nameOf(id))}</span>
          <div class="split-amt">
            <input type="number" inputmode="decimal" step="0.01" data-share="${id}" value="${value}" ${split.mode === "equal" || paid ? "readonly" : ""}>
            ${chk}
          </div>
        </div>${accSel}`;
      })
      .join("") + (recurringNow && split.selected.size ? `<div class="field-hint" style="margin:6px 0;">Se registra en el cargo pendiente de cada persona.</div>` : "");

    box.innerHTML = `
      <div class="field-hint" style="margin:0 0 6px;">¿Entre quiénes se reparte?</div>
      <div class="split-chips">${chips}</div>
      ${people.length === 0 ? '<div class="field-hint" style="margin:0 0 6px;">Aún no tienes personas. Agrega una abajo.</div>' : ""}
      ${!split.includeMe && split.mode === "equal" ? '<div class="field-hint" style="margin:0 0 6px;">Tú no participas: todo el gasto te lo deben.</div>' : ""}
      <div class="split-add">
        <input type="text" id="f-newperson" placeholder="Nombre de una persona">
        <button type="button" class="btn btn-secondary btn-sm" id="f-addperson" style="width:auto;">Agregar</button>
      </div>
      <div class="segmented split-mode" style="margin:10px 0;">
        <button type="button" data-mode="equal" class="${split.mode === "equal" ? "active" : ""}">Partes iguales</button>
        <button type="button" data-mode="manual" class="${split.mode === "manual" ? "active" : ""}">Montos</button>
      </div>
      ${rows ? `<div class="split-rows">${rows}</div>` : ""}
      ${[...split.selected].some((id) => split.paid.has(id) && !split.paidInitial.has(id))
        ? `<label class="checkbox-row" style="margin:10px 0 0;"><input type="checkbox" id="split-old-pay" ${split.oldPay ? "checked" : ""}> Pago de un mes anterior (no cambiar el saldo de la cuenta)</label>`
        : ""}
      <div class="field-hint" id="split-summary" style="margin-top:10px;font-size:13px;"></div>
    `;
    box.querySelector("#split-old-pay")?.addEventListener("change", (e) => { split.oldPay = e.target.checked; });

    const meBtn = box.querySelector("[data-me]");
    if (meBtn) meBtn.addEventListener("click", () => { split.includeMe = !split.includeMe; renderSplitBox(); });

    box.querySelectorAll("[data-person]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = parseInt(btn.dataset.person, 10);
        if (split.selected.has(id)) split.selected.delete(id);
        else split.selected.add(id);
        renderSplitBox();
      });
    });

    box.querySelectorAll("[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.mode === "manual" && split.mode !== "manual") {
          // Al pasar a montos, parto de lo que salía en partes iguales para que no cambie de golpe
          const eq = computeSplit();
          if (!eq.error) for (const p of eq.participants) split.manual.set(p.personId, p.shareCents);
        }
        split.mode = btn.dataset.mode;
        renderSplitBox();
      });
    });

    box.querySelectorAll("[data-share]").forEach((input) => {
      input.addEventListener("input", () => {
        split.manual.set(parseInt(input.dataset.share, 10), Money.toCents(input.value));
        updateSplitSummary();
      });
    });

    box.querySelectorAll("[data-paid]").forEach((input) => {
      input.addEventListener("change", () => {
        const id = parseInt(input.dataset.paid, 10);
        if (input.checked) {
          split.paid.add(id);
          if (!split.paidAcc.get(id)) split.paidAcc.set(id, defaultPayAccountId());
        } else split.paid.delete(id);
        renderSplitBox();
      });
    });
    box.querySelectorAll("[data-paid-acc]").forEach((sel) => {
      sel.addEventListener("change", () => {
        split.paidAcc.set(parseInt(sel.dataset.paidAcc, 10), sel.value ? parseInt(sel.value, 10) : null);
      });
    });

    box.querySelector("#f-addperson").addEventListener("click", async () => {
      const name = box.querySelector("#f-newperson").value.trim().replace(/\s+/g, " ");
      if (!name) {
        toast("Escribe el nombre de la persona", "error");
        return;
      }
      const found = people.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (found) {
        split.selected.add(found.id);
      } else {
        const id = await DB.add("people", { name, createdAt: new Date().toISOString() });
        people = [...people, { id, name }].sort((a, b) => a.name.localeCompare(b.name));
        split.selected.add(id);
      }
      renderSplitBox();
    });

    updateSplitSummary();
  }

  // Domiciliado: la fecha que se muestra es el próximo cargo (la misma que ves en Pagos)
  const nextDue = data.isRecurring && data.id && data.recurringDay ? DateUtil.nextOccurrence(data.recurringDay) : null;
  // Gastos recientes que este ingreso puede reembolsar (solo para ingresos)
  const reimbCutoff = DateUtil.daysAgoISO ? DateUtil.daysAgoISO(120) : new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  const reimbExpenses = (await DB.getAll("transactions"))
    .filter((t) => t.type === "expense" && t.date >= reimbCutoff)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
    .slice(0, 300);
  const reimbOptions = `<option value="">Ninguno</option>` + reimbExpenses
    .map((t) => `<option value="${t.id}" ${data.reimbursesTxId === t.id ? "selected" : ""}>${DateUtil.formatShort(t.date)} · ${escapeHtml(t.merchant || "Gasto")} · ${Money.format(t.amountCents)}</option>`)
    .join("");
  sheet.innerHTML = `
    <div class="sheet-header">
      <h2>${existing ? "Editar" : "Nueva"} transacción</h2>
      <button class="sheet-close" data-close>✕</button>
    </div>
    ${prefill?.notice && !existing ? `<div class="capture-notice">${escapeHtml(prefill.notice)}</div>` : ""}

    <div class="segmented" id="type-segmented">
      <button type="button" data-type="expense" class="${data.type === "expense" ? "active" : ""}">Gasto</button>
      <button type="button" data-type="income" class="${data.type === "income" ? "active" : ""}">Ingreso</button>
      <button type="button" data-type="transfer" class="${data.type === "transfer" ? "active" : ""}">Transferencia</button>
    </div>

    <div class="form-group mt-8">
      <label>Monto (MXN)</label>
      <input type="number" inputmode="decimal" step="0.01" id="f-amount" value="${data.amountCents ? Money.toInputValue(data.amountCents) : ""}" placeholder="0.00">
    </div>

    <div class="form-group">
      <label id="label-account">Cuenta</label>
      <select id="f-account">${accountOptions(data.accountId)}</select>
      <div id="transfer-balance" class="tr-balance" style="display:${data.type === "transfer" ? "block" : "none"}"></div>
    </div>

    <div class="form-group" id="group-to-account" style="display:${data.type === "transfer" ? "block" : "none"}">
      <label>Cuenta destino</label>
      <select id="f-to-account">${accountOptions(data.toAccountId, "transfer")}</select>
    </div>

    <div class="form-group" id="group-merchant" style="display:${data.type === "transfer" ? "none" : "block"}">
      <label>Comercio / descripción</label>
      <input type="text" id="f-merchant" value="${data.merchant || ""}" placeholder="Ej. Costco, Oxxo...">
    </div>

    <div class="form-group" id="group-category" style="display:${data.type === "transfer" ? "none" : "block"}">
      <label>Categoría</label>
      <select id="f-category">${data.type === "income" ? catOptionsIncome : catOptionsExpense}</select>
    </div>

    <div class="form-group" id="group-reimb" style="display:${data.type === "income" ? "block" : "none"}">
      <label>¿Es reembolso de un gasto?</label>
      <select id="f-reimb">${reimbOptions}</select>
      <div class="field-hint">Si eliges un gasto, este ingreso no cuenta como ingreso en tus reportes.</div>
    </div>

    <div class="form-group" id="group-split" style="display:${data.type === "expense" ? "block" : "none"}">
      <label class="checkbox-row">
        <input type="checkbox" id="f-split" ${split.enabled ? "checked" : ""}>
        <span>Pago entre varios (se reparte con otras personas)</span>
      </label>
      <div id="split-box" style="display:${split.enabled ? "block" : "none"};margin-top:10px;"></div>
    </div>

    <div class="form-group">
      <label>Fecha</label>
      <input type="date" id="f-date" value="${nextDue || data.date?.slice(0, 10) || DateUtil.todayISO()}">
      ${nextDue ? `<div class="field-hint">Próximo cargo. Si la cambias, cambia el día del mes del domiciliado.</div>` : ""}
    </div>

    <div class="form-group">
      <label>Nota (opcional)</label>
      <textarea id="f-note">${data.note || ""}</textarea>
    </div>

    <div class="form-group" id="group-recurring" style="display:${data.type === "expense" ? "block" : "none"}">
      <label class="checkbox-row">
        <input type="checkbox" id="f-recurring" ${data.isRecurring ? "checked" : ""}>
        <span>Este es un pago domiciliado (recurrente cada mes)</span>
      </label>
    </div>

    <div class="btn-row mt-8 sheet-actions">
      ${existing ? '<button class="btn btn-danger btn-sm" id="f-delete" style="flex:0 0 auto;">Eliminar</button>' : ""}
      <button class="btn" id="f-save">Guardar</button>
    </div>
  `;

  wireNewCategory();
  if (data.categoryId) {
    const catSelect = sheet.querySelector("#f-category");
    if (catSelect) catSelect.value = data.categoryId;
  }

  sheet.querySelector("[data-close]").addEventListener("click", close);

  let currentType = data.type;
  sheet.querySelectorAll("#type-segmented button").forEach((btn) => {
    btn.addEventListener("click", async () => {
      currentType = btn.dataset.type;
      sheet.querySelectorAll("#type-segmented button").forEach((b) => b.classList.toggle("active", b === btn));
      sheet.querySelector("#group-to-account").style.display = currentType === "transfer" ? "block" : "none";
      sheet.querySelector("#group-merchant").style.display = currentType === "transfer" ? "none" : "block";
      sheet.querySelector("#group-category").style.display = currentType === "transfer" ? "none" : "block";
      sheet.querySelector("#group-split").style.display = currentType === "expense" ? "block" : "none";
      sheet.querySelector("#group-reimb").style.display = currentType === "income" ? "block" : "none";
      sheet.querySelector("#group-recurring").style.display = currentType === "expense" ? "block" : "none";
      sheet.querySelector("#label-account").textContent = currentType === "transfer" ? "Cuenta origen" : "Cuenta";
      const acctSel = sheet.querySelector("#f-account");
      const keep = parseInt(acctSel.value, 10);
      acctSel.innerHTML = accountOptions(keep, currentType);
      if (acctSel.value !== String(keep) && acctSel.options.length) acctSel.selectedIndex = 0;
      const catSelect = sheet.querySelector("#f-category");
      catSelect.innerHTML = currentType === "income" ? catOptionsIncome : catOptionsExpense;
      refreshTransferBalance();
    });
  });

  // Pago entre varios
  // Al activar el reparto se proponen las personas: las de la última vez con este comercio,
  // o la única persona que tienes registrada
  async function suggestSplitPeople() {
    if (split.selected.size > 0 || people.length === 0) return;
    const merchant = (sheet.querySelector("#f-merchant").value || "").trim().toLowerCase();
    const known = new Set(people.map((p) => p.id));
    if (merchant) {
      const last = (await DB.getAll("transactions"))
        .filter((t) => t.type === "expense" && t.split && t.split.participants.length && (t.merchant || "").trim().toLowerCase() === merchant)
        .sort((a, b) => ((b.date || "") + (b.createdAt || "")).localeCompare((a.date || "") + (a.createdAt || "")))[0];
      if (last) {
        for (const part of last.split.participants) if (known.has(part.personId)) split.selected.add(part.personId);
        if (split.selected.size) { split.includeMe = last.split.myShareCents > 0; return; }
      }
    }
    if (people.length === 1) split.selected.add(people[0].id);
  }
  sheet.querySelector("#f-split").addEventListener("change", async (e) => {
    split.enabled = e.target.checked;
    sheet.querySelector("#split-box").style.display = split.enabled ? "block" : "none";
    if (split.enabled) {
      await suggestSplitPeople();
      renderSplitBox();
    }
  });
  if (split.enabled && !data.split) suggestSplitPeople().then(renderSplitBox);
  sheet.querySelector("#f-amount").addEventListener("input", () => {
    if (split.enabled) renderSplitBox();
    refreshTransferBalance();
  });
  sheet.querySelector("#f-account").addEventListener("change", refreshTransferBalance);

  // Saldo de la cuenta origen y cómo quedaría después de la transferencia
  function refreshTransferBalance() {
    const box = sheet.querySelector("#transfer-balance");
    if (!box) return;
    box.style.display = currentType === "transfer" ? "block" : "none";
    if (currentType !== "transfer") return;
    const acc = accounts.find((a) => a.id === parseInt(sheet.querySelector("#f-account").value, 10));
    if (!acc) { box.textContent = ""; return; }
    const amount = Money.toCents(sheet.querySelector("#f-amount").value || "0");
    const isCredit = acc.type === "credit" && typeof creditInfo === "function";
    const current = isCredit ? creditInfo(acc).available : acc.balanceCents;
    const after = current - amount;
    box.innerHTML = "";
    box.appendChild(el("div", { class: "tr-line" }, [
      el("span", {}, `Saldo en ${acc.name}`),
      el("strong", {}, Money.format(current)),
    ]));
    box.appendChild(el("div", { class: `tr-line tr-after${after < 0 ? " neg" : ""}` }, [
      el("span", {}, amount > 0 ? "Te quedaría" : "Te quedaría (escribe el monto)"),
      el("strong", {}, Money.format(after)),
    ]));
    if (after < 0) box.appendChild(el("div", { class: "tr-warn" }, "Esta transferencia dejaría la cuenta en negativo."));
  }
  refreshTransferBalance();
  if (split.enabled) renderSplitBox();

  // Auto-sugerencia de categoría al escribir el comercio
  const merchantInput = sheet.querySelector("#f-merchant");
  async function suggestCategoryNow() {
    if (!merchantInput.value || currentType === "transfer") return;
    const suggested = await suggestCategoryFor(merchantInput.value, habits, currentType === "income" ? "income" : "expense");
    const catSelect = sheet.querySelector("#f-category");
    if (suggested && catSelect && !catSelect.value) {
      catSelect.value = suggested;
      catSelect.dispatchEvent(new Event("change", { bubbles: true })); // refresca el botón del menú
    }
  }
  merchantInput.addEventListener("blur", suggestCategoryNow);
  // Captura o dictado: el comercio ya viene escrito, así que la categoría se sugiere al abrir
  if (!existing && data.merchant && !data.categoryId) suggestCategoryNow();

  if (existing) {
    sheet.querySelector("#f-delete").addEventListener("click", () => {
      confirmDeleteTransaction(existing, { onDone: () => { close(); if (onSaved) onSaved(); } });
    });
  }

  sheet.querySelector("#f-save").addEventListener("click", () => session.guard(async () => {
    const amount = Money.toCents(sheet.querySelector("#f-amount").value);
    if (!amount || amount <= 0) {
      toast("Ingresa un monto válido", "error");
      return;
    }
    const accountId = parseInt(sheet.querySelector("#f-account").value, 10);
    const toAccountId = currentType === "transfer" ? parseInt(sheet.querySelector("#f-to-account").value, 10) : null;
    if (currentType === "transfer" && accountId === toAccountId) {
      toast("Elige dos cuentas distintas", "error");
      return;
    }
    const categoryId = currentType !== "transfer" ? (sheet.querySelector("#f-category").value || null) : null;

    // R1: si los datos cambiaron desde que se abrió el formulario (restauración en esta u otra pestaña), NO se guarda nada calculado
    // con el estado anterior. Se comprueba que lo elegido y el movimiento editado sigan igual; la generación del formulario se
    // actualiza SOLO después de esa comprobación y se pide otro toque en Guardar (lo escrito se conserva).
    const refs = [["accounts", accountId, "la cuenta elegida"]];
    if (currentType === "transfer") refs.push(["accounts", toAccountId, "la cuenta de destino"]);
    if (categoryId) refs.push(["categories", parseInt(categoryId, 10), "la categoría elegida"]);
    if (!(await FormGuard.gate(session, { refs, record: existing ? { store: "transactions", id: existing.id, original: originalExisting, ignore: ["refundedCents"] } : null }))) return;

    let splitRecord = null;
    if (currentType === "expense" && split.enabled) {
      const res = computeSplit();
      if (res.error) {
        toast(res.error, "error");
        return;
      }
      splitRecord = {
        myShareCents: res.myShareCents,
        participants: res.participants.map((p) => ({ ...p, paid: split.paid.has(p.personId) })),
      };
    }

    // "Ya me pagó": cada persona marcada genera un cobro en Por cobrar; al desmarcarla, el cobro se quita
    const recurringNow = currentType === "expense" && sheet.querySelector("#f-recurring").checked;
    if (splitRecord && splitRecord.participants.some((p) => p.paid && p.shareCents > 0 && !(split.paidAcc.get(p.personId) || defaultPayAccountId()))) {
      toast("Elige la cuenta donde entró el pago", "error");
      return;
    }
    if (splitRecord && recurringNow && !existing && splitRecord.participants.some((p) => p.paid && p.shareCents > 0)) {
      toast("Guarda primero el domiciliado y luego registra el pago", "error");
      return;
    }
    const prevParts = existing?.split?.participants || [];
    const curIds = new Set(splitRecord ? splitRecord.participants.map((p) => p.personId) : []);
    const txDate = sheet.querySelector("#f-date").value || DateUtil.todayISO();
    const payNote = `Pagó: ${sheet.querySelector("#f-merchant").value.trim() || "gasto compartido"}`;
    let cyclesSynced = false;
    const paymentsRecorded = [];
    const alreadyPaid = [];
    const paymentsCancelled = [];
    // Cargo ligado a un domiciliado: las marcas registran pagos en su ciclo (igual que en Pagos)
    const cycleLinked = !!(existing && existing.cycleId && !recurringNow && splitRecord);
    if (splitRecord) {
      for (const p of splitRecord.participants) {
        const prevCol = prevParts.find((x) => x.personId === p.personId)?.collectionId || null;
        if (cycleLinked) {
          const cid = existing.cycleId;
          const wasPaid = split.paidInitial.has(p.personId);
          const personName = people.find((x) => x.id === p.personId)?.name || "—";
          if (!p.paid && wasPaid) {
            const cols = (await DB.getAll("collections")).filter((c) => c.cycleId === cid && c.personId === p.personId);
            for (const c of cols) await removePaidCollection(c.id);
            paymentsCancelled.push(personName);
          }
          if (p.paid && !wasPaid) {
            const share = existing.split?.participants?.find((x) => x.personId === p.personId)?.shareCents || p.shareCents || 0;
            const cols = (await DB.getAll("collections")).filter((c) => c.cycleId === cid && c.personId === p.personId);
            const remaining = share - cols.reduce((s, c) => s + c.amountCents, 0);
            if (remaining > 0) {
              await recordSharePayment({
                balanceApplied: !split.oldPay,
                personId: p.personId,
                amountCents: remaining,
                accountId: split.paidAcc.get(p.personId) || defaultPayAccountId(),
                date: DateUtil.todayISO(),
                note: `${sheet.querySelector("#f-merchant").value.trim() || "Domiciliado"} · ${existing.date}`,
                cycleId: cid,
                personName,
              });
              paymentsRecorded.push(personName);
            } else {
              alreadyPaid.push(personName);
            }
          }
          p.paid = false;
          continue;
        }
        if (recurringNow) {
          // Domiciliado: el pago va al cargo pendiente más antiguo de esta persona; la marca no se guarda
          const wasPaid = split.paidInitial.has(p.personId);
          if (!p.paid && wasPaid && existing && split.pendingCycleId) {
            // Desmarcó a alguien que ya había pagado este cargo: se cancela ese pago y su reembolso
            const cols = (await DB.getAll("collections")).filter((c) => c.cycleId === split.pendingCycleId && c.personId === p.personId);
            for (const c of cols) await removePaidCollection(c.id);
            paymentsCancelled.push(people.find((x) => x.id === p.personId)?.name || "—");
          }
          if (p.paid && !wasPaid && existing) {
            // La parte puede llegar en 0 desde la hoja (casilla marcada): se toma la guardada en el domiciliado
            const share = p.shareCents || existing.split?.participants?.find((x) => x.personId === p.personId)?.shareCents || 0;
            if (share > 0) {
              // Asegura que existan los ciclos (el siguiente cargo) antes de buscar el pendiente
              if (!cyclesSynced) { await computeReceivables(); cyclesSynced = true; }
              const target = await nextOpenCycleFor(existing.id, p.personId, share);
              const personName = people.find((x) => x.id === p.personId)?.name || "—";
              const merchantName = sheet.querySelector("#f-merchant").value.trim() || "Domiciliado";
              if (!target) {
                // Ya cubrió el cargo pendiente: no se duplica el pago
                alreadyPaid.push(personName);
              } else {
                await recordSharePayment({
                balanceApplied: !split.oldPay,
                  personId: p.personId,
                  amountCents: target.remaining,
                  accountId: split.paidAcc.get(p.personId) || defaultPayAccountId(),
                  date: DateUtil.todayISO(), // cuando entró el dinero
                  note: `${merchantName} · ${target.cycle.dueDate}`,
                  cycleId: target.cycle.id,
                  personName,
                });
                paymentsRecorded.push(personName);
              }
            }
          }
          p.paid = false;
          if (prevCol) await removePaidCollection(prevCol);
          continue;
        }
        if (p.paid && p.shareCents > 0) {
          const fields = { personId: p.personId, amountCents: p.shareCents, method: "transfer", date: txDate, note: payNote, createdAt: new Date().toISOString() };
          if (prevCol && (await DB.get("collections", prevCol))) {
            await DB.put("collections", { ...(await DB.get("collections", prevCol)), ...fields, id: prevCol });
            p.collectionId = prevCol;
          } else {
            p.collectionId = await recordSharePayment({
                balanceApplied: !split.oldPay,
              personId: p.personId,
              amountCents: p.shareCents,
              accountId: split.paidAcc.get(p.personId) || defaultPayAccountId(),
              date: DateUtil.todayISO(), // cuando entró el dinero
              note: payNote,
              personName: people.find((x) => x.id === p.personId)?.name || "—",
            });
          }
        } else if (prevCol) {
          await removePaidCollection(prevCol);
        }
      }
    }
    for (const prev of prevParts) {
      if (prev.collectionId && !curIds.has(prev.personId)) await removePaidCollection(prev.collectionId);
    }

    const record = {
      type: currentType,
      amountCents: amount,
      accountId,
      toAccountId,
      categoryId: categoryId ? parseInt(categoryId, 10) : null,
      merchant: sheet.querySelector("#f-merchant").value.trim(),
      note: sheet.querySelector("#f-note").value.trim(),
      date: sheet.querySelector("#f-date").value || DateUtil.todayISO(),
      isRecurring: currentType === "expense" ? sheet.querySelector("#f-recurring").checked : false,
      recurringDay: null,
      split: splitRecord,
      // Marcado como compartido en la importación: se quita al repartirlo
      pendingSplit: splitRecord ? false : !!existing?.pendingSplit,
      source: data.source || "manual",
      // Reembolso de un gasto: se guarda el vínculo y no cuenta como ingreso
      ...(currentType === "income" && sheet.querySelector("#f-reimb")?.value
        ? { reimbursement: true, reimbursesTxId: parseInt(sheet.querySelector("#f-reimb").value, 10) }
        : {}),
      createdAt: existing?.createdAt || new Date().toISOString(),
      // Cargo de domiciliado: conserva su ciclo al editarlo
      ...(existing?.cycleId ? { cycleId: existing.cycleId } : {}),
    };
    // Movimientos importados de un estado de cuenta: conservar su identidad y que no tocan el saldo
    if (existing && existing.balanceApplied === false) {
      record.balanceApplied = false;
      record.importKey = existing.importKey;
      record.importBatch = existing.importBatch;
    }
    if (record.isRecurring && existing && existing.isRecurring && existing.recurringDay) {
      // Domiciliado ya existente: el primer gasto no se mueve; la fecha de la hoja es el próximo cargo
      const picked = sheet.querySelector("#f-date").value;
      record.date = existing.date;
      record.recurringDay = picked && picked !== DateUtil.nextOccurrence(existing.recurringDay)
        ? new Date(picked + "T00:00:00").getDate()
        : existing.recurringDay;
    } else if (record.isRecurring) {
      record.recurringDay = new Date(record.date + "T00:00:00").getDate();
    }
    if (existing) record.id = existing.id;

    await saveTransactionWithBalances(record, existing);
    if (record.isRecurring) {
      // Si cambió el comercio, la categoría o la cuenta, el domiciliado conserva su estado (cancelado, meses omitidos)
      if (existing && existing.isRecurring) {
        const oldKey = recurringSeriesKey(existing);
        const newKey = recurringSeriesKey(record);
        if (oldKey !== newKey) {
          const status = await loadRecurringStatus();
          if (status[oldKey]) {
            status[newKey] = { ...status[oldKey], ...(status[newKey] || {}) };
            delete status[oldKey];
            await saveRecurringStatus(status);
          }
        }
      }
      await normalizeRecurringSeries(); // un solo gasto marcado por domiciliado
    }
    const savedMsg = "Guardado" + (paymentsRecorded.length ? ` · pago de ${paymentsRecorded.join(", ")} registrado` : "") + (paymentsCancelled.length ? ` · pago de ${paymentsCancelled.join(", ")} cancelado` : "");
    toast(alreadyPaid.length ? `${savedMsg} · ${alreadyPaid.join(", ")} ya cubrió el cargo pendiente, no se registró otro pago` : savedMsg, alreadyPaid.length ? "error" : "success");
    close();
    if (onSaved) onSaved();
  }));
}

/**
 * Campos que deciden el efecto de un movimiento sobre los saldos. Se usan para comprobar, DENTRO de la transacción, que el movimiento
 * guardado sigue siendo el mismo que se leyó antes de revertir su efecto (el resto de campos, como la nota, no importan).
 */
const BALANCE_FIELDS = ["type", "amountCents", "accountId", "toAccountId", "balanceApplied"];

/**
 * Ajustes de saldo que produce un movimiento (sign +1 = aplicarlo, -1 = revertirlo), como operaciones de DB.batch.
 * Mismo criterio de siempre: los importados con balanceApplied === false no tocan el saldo; si la cuenta no existe se omite
 * (en una transferencia, sin cuenta de origen tampoco se ajusta el destino).
 */
function balanceOps(tx, sign) {
  if (tx.balanceApplied === false) return [];
  if (tx.type === "expense") return [{ op: "adjust", accountId: tx.accountId, delta: -sign * tx.amountCents }];
  if (tx.type === "income") return [{ op: "adjust", accountId: tx.accountId, delta: sign * tx.amountCents }];
  if (tx.type === "transfer") {
    const ops = [{ op: "adjust", accountId: tx.accountId, delta: -sign * tx.amountCents }];
    if (tx.toAccountId) ops.push({ op: "adjust", accountId: tx.toAccountId, delta: sign * tx.amountCents, gate: tx.accountId });
    return ops;
  }
  return [];
}

/**
 * Guarda la transacción y ajusta los saldos de cuentas afectadas, TODO en una sola transacción de IndexedDB (DB.batch):
 * o se guardan el movimiento y todos sus ajustes de saldo, o no se guarda nada. Los saldos se leen y se escriben dentro de esa misma
 * transacción, así que dos pestañas no se pisan. Si es edición, se revierte el efecto de la transacción anterior en el mismo lote
 * (y falla con code "txchanged" si ese movimiento ya cambió en otra pestaña).
 */
async function saveTransactionWithBalances(record, previous) {
  const ops = [];
  if (previous && previous.id != null) ops.push({ op: "expect", store: "transactions", id: previous.id, like: previous, fields: BALANCE_FIELDS });
  if (previous) ops.push(...balanceOps(previous, -1));
  const putAt = ops.length;
  ops.push({ op: "put", store: "transactions", obj: record });
  ops.push(...balanceOps(record, +1));
  return (await DB.batch(ops))[putAt];
}

/** Quiénes ya cubrieron su parte de un cargo de domiciliado (cobros ligados al ciclo) */
async function cyclePaidIds(cycleId, split) {
  const cols = await DB.getAll("collections");
  const paidIds = new Set();
  for (const part of split.participants) {
    const paid = cols.filter((x) => x.cycleId === cycleId && x.personId === part.personId).reduce((s, x) => s + x.amountCents, 0);
    if (paid >= part.shareCents) paidIds.add(part.personId);
  }
  return paidIds;
}

/** Primer cargo de un domiciliado que aún no pagan todos, y quiénes ya cubrieron su parte */
async function pendingCycleInfo(txId) {
  const tx = await DB.get("transactions", txId);
  if (!tx || !tx.split) return null;
  const cycles = (await DB.getMeta("domCycles", [])).filter((c) => c.txId === txId).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const cols = await DB.getAll("collections");
  for (const cycle of cycles) {
    const paidIds = new Set();
    for (const part of tx.split.participants) {
      const paid = cols.filter((x) => x.cycleId === cycle.id && x.personId === part.personId).reduce((s, x) => s + x.amountCents, 0);
      if (paid >= part.shareCents) paidIds.add(part.personId);
    }
    if (paidIds.size < tx.split.participants.length) return { cycle, paidIds };
  }
  return null;
}

/** Cargo pendiente más antiguo de una persona en un domiciliado (y cuánto le falta de ese cargo) */
async function nextOpenCycleFor(txId, personId, shareCents) {
  const cycles = (await DB.getMeta("domCycles", [])).filter((c) => c.txId === txId).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const cols = await DB.getAll("collections");
  for (const cycle of cycles) {
    const paid = cols.filter((x) => x.cycleId === cycle.id && x.personId === personId).reduce((s, x) => s + x.amountCents, 0);
    if (paid < shareCents) return { cycle, remaining: shareCents - paid };
  }
  return null;
}

/** Registra el cobro de una persona (con cuenta) y su reembolso. Devuelve el id del cobro. */
async function recordSharePayment({ personId, amountCents, accountId, date, note, cycleId = null, personName, balanceApplied = true }) {
  const colId = await DB.add("collections", { personId, amountCents, method: "transfer", date, note, accountId, cycleId, createdAt: new Date().toISOString() });
  const txId = await saveTransactionWithBalances({
    type: "income",
    amountCents,
    accountId,
    toAccountId: null,
    categoryId: null,
    merchant: `Reembolso · ${personName}`,
    note,
    date,
    isRecurring: false,
    recurringDay: null,
    attachment: null,
    source: "reembolso",
    reimbursement: true,
    collectionId: colId,
    pendingSplit: false,
    balanceApplied,
    createdAt: new Date().toISOString(),
  });
  const saved = await DB.get("collections", colId);
  saved.reimbursementTxId = txId;
  await DB.put("collections", saved);
  return colId;
}

/** Quita un cobro de "ya pagó" y el reembolso que creó (revirtiendo el saldo de su cuenta) */
async function removePaidCollection(colId) {
  const col = await DB.get("collections", colId);
  if (col && col.reimbursementTxId) {
    const tx = await DB.get("transactions", col.reimbursementTxId);
    if (tx) {
      await applyBalanceDelta(tx, -1);
      await DB.delete("transactions", tx.id);
    }
  }
  await DB.delete("collections", colId);
}

/** Ajusta saldos (sign +1 aplica, -1 revierte) leyendo y escribiendo cada cuenta dentro de la MISMA transacción */
async function applyBalanceDelta(tx, sign) {
  const ops = balanceOps(tx, sign);
  if (ops.length) await DB.batch(ops);
}

/**
 * Elimina el movimiento, devuelve su efecto a los saldos y quita los cobros ligados del reparto, todo en un solo lote atómico.
 * Falla con code "txchanged" (sin tocar nada) si el movimiento ya cambió o ya no existe.
 */
async function deleteTransactionWithBalances(tx) {
  const ops = [{ op: "expect", store: "transactions", id: tx.id, like: tx, fields: BALANCE_FIELDS }, ...balanceOps(tx, -1), { op: "delete", store: "transactions", id: tx.id }];
  // Quitar también los cobros que se registraron con "Ya me pagó"
  for (const part of tx.split?.participants || []) {
    if (part.collectionId) ops.push({ op: "delete", store: "collections", id: part.collectionId });
  }
  await DB.batch(ops);
}


/**
 * ¿Es un movimiento "simple"? Sin reparto, domiciliado, reembolso, adjunto ni vínculos con otros registros.
 * Solo esos se editan en la hoja rápida y se pueden restaurar con "Deshacer" (el resto usa el formulario completo).
 */
const SIMPLE_TX_KEYS = new Set(["id", "type", "amountCents", "accountId", "toAccountId", "categoryId", "merchant", "note", "date", "source", "createdAt", "balanceApplied"]);
function txIsSimple(tx) {
  if (!tx || !["expense", "income", "transfer"].includes(tx.type) || tx.balanceApplied === false) return false;
  for (const [k, v] of Object.entries(tx)) {
    if (SIMPLE_TX_KEYS.has(k)) continue;
    if (v !== null && v !== undefined && v !== false && v !== 0) return false; // cualquier otro dato con valor: es un movimiento especial
  }
  return true;
}

/**
 * Eliminar con confirmación clara: muestra QUÉ movimiento es y cómo cambiarán los saldos. Al confirmar, avisa con "Deshacer"
 * (los movimientos simples se restauran con el mismo lote atómico que los crea, así los saldos vuelven exactamente a como estaban).
 */
async function confirmDeleteTransaction(tx, { onDone = null } = {}) {
  const [accounts, categories] = await Promise.all([DB.getAll("accounts"), DB.getAll("categories")]);
  const acc = (id) => accounts.find((a) => a.id === id);
  const cat = categories.find((c) => c.id === tx.categoryId);
  const isTransfer = tx.type === "transfer";
  const title = isTransfer ? `Transferencia${tx.note ? ` · ${tx.note}` : ""}` : tx.merchant || (cat ? cat.name : "Sin descripción");
  const sign = tx.type === "income" ? "+" : tx.type === "expense" ? "−" : "";
  const money = Money.format(tx.amountCents);
  const simple = txIsSimple(tx);
  const effects = [];
  if (tx.balanceApplied === false) effects.push("No cambia ningún saldo (movimiento importado).");
  else if (tx.type === "expense") effects.push(`${acc(tx.accountId)?.name || "La cuenta"} recupera ${money}.`);
  else if (tx.type === "income") effects.push(`${acc(tx.accountId)?.name || "La cuenta"} baja ${money}.`);
  else if (isTransfer) {
    effects.push(`${acc(tx.accountId)?.name || "La cuenta de origen"} recupera ${money}.`);
    if (tx.toAccountId) effects.push(`${acc(tx.toAccountId)?.name || "La cuenta de destino"} baja ${money}.`);
  }
  if (!simple) effects.push("Esta eliminación no se podrá deshacer.");

  const backdrop = el("div", { class: "sheet-backdrop del-backdrop" });
  const sheet = el("div", { class: "sheet del-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Eliminar movimiento" });
  const close = () => backdrop.remove();
  const confirmBtn = el("button", { type: "button", class: "btn btn-danger", id: "del-confirm" }, "Eliminar");
  sheet.appendChild(el("div", { class: "sheet-header" }, [el("h2", {}, "¿Eliminar este movimiento?")]));
  sheet.appendChild(el("div", { class: "del-card" }, [
    el("div", { class: "del-main" }, [
      el("div", { class: "del-title" }, title),
      el("div", { class: "del-meta" }, [DateUtil.formatMedium(tx.date.slice(0, 10)), cat && !isTransfer ? cat.name : null, acc(tx.accountId)?.name].filter(Boolean).join(" · ")),
    ]),
    el("div", { class: `del-amount ${tx.type}` }, `${sign}${money}`),
  ]));
  sheet.appendChild(el("ul", { class: "del-effects" }, effects.map((t) => el("li", {}, t))));
  sheet.appendChild(el("div", { class: "btn-row sheet-actions" }, [
    el("button", { type: "button", class: "btn btn-secondary", id: "del-cancel", onclick: close }, "Cancelar"),
    confirmBtn,
  ]));
  backdrop.appendChild(sheet);
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
  document.body.appendChild(backdrop);

  let busy = false;
  confirmBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    confirmBtn.disabled = true;
    try {
      await deleteTransactionWithBalances(tx);
    } catch (e) {
      close();
      throw e; // los errores de "cambió en otra pestaña" los explica el aviso general
    }
    close();
    if (onDone) onDone();
    const message = `Eliminado · ${title} ${money}`;
    if (!simple) { toast(message, "success"); return; }
    toast(message, "success", 8000, {
      label: "Deshacer",
      onClick: async () => {
        try {
          await DB.batch([{ op: "put", store: "transactions", obj: tx }, ...balanceOps(tx, +1)]);
          toast("Movimiento restaurado", "success");
          if (typeof Router !== "undefined" && Router.render) Router.render();
        } catch (e) {
          toast("No se pudo deshacer. Vuelve a registrarlo.", "error", 5000);
        }
      },
    });
  });
}

window.openTransactionSheet = openTransactionSheet;
window.txIsSimple = txIsSimple;
window.confirmDeleteTransaction = confirmDeleteTransaction;
window.saveTransactionWithBalances = saveTransactionWithBalances;
window.deleteTransactionWithBalances = deleteTransactionWithBalances;
