/**
 * transactions.js — Listado completo de transacciones con filtro por mes.
 */

async function renderTransactions(root, params) {
  const monthKey = params.get("month") || DateUtil.monthKey();
  const [allTx, categories, accounts] = await Promise.all([
    DB.getAll("transactions"),
    DB.getAll("categories"),
    DB.getAll("accounts"),
  ]);
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
  const accMap = Object.fromEntries(accounts.map((a) => [a.id, a]));

  // Filtros: texto (busca en todos los meses), categoría y cuenta
  const q = (params.get("q") || "").trim();
  const catF = params.get("cat") || "";
  const accF = params.get("acc") || "";
  const pendF = params.get("pend") === "1"; // gastos compartidos que falta repartir
  const tipoF = ["gasto", "ingreso", "transfer"].includes(params.get("tipo")) ? params.get("tipo") : ""; // solo gastos, ingresos o transferencias
  const fromF = params.get("from") || "";
  const toF = params.get("to") || "";
  const ranged = !!(fromF || toF);
  const allTime = params.get("todo") === "1";
  const qLower = q.toLowerCase();
  const txMonth = allTx
    .filter((t) => (q || ranged || allTime || pendF ? true : DateUtil.monthKey(t.date) === monthKey))
    .filter((t) => (pendF ? t.pendingSplit && !t.split : true))
    .filter((t) => (tipoF ? t.type === { gasto: "expense", ingreso: "income", transfer: "transfer" }[tipoF] : true))
    .filter((t) => (fromF ? t.date >= fromF : true) && (toF ? t.date <= toF : true))
    .filter((t) => {
      if (catF === "none") return !t.categoryId;
      if (catF) return String(t.categoryId) === catF;
      return true;
    })
    .filter((t) => (accF ? String(t.accountId) === accF || String(t.toAccountId) === accF : true))
    .filter((t) => {
      if (!qLower) return true;
      const cat = catMap[t.categoryId];
      const hay = `${t.merchant || ""} ${t.note || ""} ${cat ? cat.name : ""}`.toLowerCase();
      return hay.includes(qLower);
    });
  txMonth.sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
  const TIPO_LABELS = { gasto: "Gastos", ingreso: "Ingresos", transfer: "Transferencias" };
  const openTipoSheet = () => {
    const backdrop = openFilterSheet("Tipo de movimiento", [
      filterOpt("Todos los movimientos", !tipoF && !pendF, () => { backdrop.remove(); goTo({ tipo: "", pend: "" }); }),
      filterOpt("Gastos", tipoF === "gasto", () => { backdrop.remove(); goTo({ tipo: "gasto", pend: "" }); }),
      filterOpt("Ingresos", tipoF === "ingreso", () => { backdrop.remove(); goTo({ tipo: "ingreso", pend: "" }); }),
      filterOpt("Transferencias", tipoF === "transfer", () => { backdrop.remove(); goTo({ tipo: "transfer", pend: "" }); }),
      filterOpt("Por repartir", pendF, () => { backdrop.remove(); goTo({ tipo: "", pend: "1" }); }),
    ]);
  };
  const goTo = (changes) => {
    const next = new URLSearchParams();
    const values = { month: monthKey, q, cat: catF, acc: accF, from: fromF, to: toF, todo: allTime ? "1" : "", pend: pendF ? "1" : "", tipo: tipoF, ...changes };
    const dropMonth = !!(values.q || values.from || values.to || values.todo || values.pend);
    for (const [k, v] of Object.entries(values)) if (v && !(k === "month" && dropMonth)) next.set(k, v);
    Router.navigate(`/transactions?${next.toString()}`);
  };

  const income = txMonth.filter((t) => t.type === "income" && !t.reimbursement).reduce((s, t) => s + t.amountCents, 0);
  const expense = txMonth.filter((t) => t.type === "expense").reduce((s, t) => s + myShareCents(t), 0);

  root.appendChild(el("div", { class: "topbar" }, [el("h1", {}, "Reportes")]));
  root.appendChild(sectionTabs(REPORTES_TABS, "/transactions"));


  // Barra de búsqueda y filtros
  const pinfo = { monthKey, from: fromF, to: toF, todo: allTime };
  const monthMode = !(q || ranged || allTime || pendF);
  const openPeriod = () => openPeriodSheet(pinfo, (c) => goTo(c));
  if (monthMode) {
    // Mes visible con flechas; no avanza más allá del mes actual. Tocar el nombre abre Periodo
    root.appendChild(renderMonthSwitcher(monthKey, (k) => goTo({ month: k }), { maxKey: DateUtil.monthKey(), onTitle: openPeriod }));
  } else {
    // Búsqueda, rango o historial completo: el periodo se muestra como texto, sin flechas
    const canPick = ranged || allTime; // con búsqueda o "por repartir" siempre se ven todos los meses
    const label = allTime ? "Todo el historial" : ranged ? periodLabelFor(pinfo) : "Todos los meses";
    root.appendChild(
      el("div", {
        class: "card tx-period-text",
        style: `padding:10px 12px;text-align:center;font-weight:700;${canPick ? "cursor:pointer;" : ""}`,
        role: canPick ? "button" : null,
        tabindex: canPick ? "0" : null,
        onclick: canPick ? openPeriod : null,
      }, canPick ? `${label} ▾` : label)
    );
  }

  const activeFilters = (catF ? 1 : 0) + (accF ? 1 : 0) + (pendF || tipoF ? 1 : 0);
  const txFiltersNodes = () => {
    const catObj = catF && catF !== "none" ? categories.find((c) => String(c.id) === catF) : null;
    const catName = catF === "none" ? "Sin categoría" : catObj ? catObj.name : "Categoría";
    const accObj = accF ? accMap[accF] : null;
    return el("div", { class: "tx-chip-row" }, [
      iconChip("tag", `${catName} ▾`, !!catF, () => openCategorySheet(categories, catF, (c) => goTo(c))),
      iconChip("bank", `${accObj ? accObj.name : "Cuenta"} ▾`, !!accF, () => openAccountFilterSheet(accounts, accF, (c) => goTo(c))),
      iconChip("filter", `${pendF ? "Por repartir" : TIPO_LABELS[tipoF] || "Tipo"} ▾`, pendF || !!tipoF, () => openTipoSheet()),
      activeFilters
        ? el("button", { class: "link-btn tx-clear", type: "button", onclick: () => goTo({ cat: "", acc: "", tipo: "", pend: "" }) }, "Limpiar")
        : null,
    ]);
  };

  const search = el("input", { type: "search", placeholder: "Buscar comercio, nota o categoría", value: q, style: "width:100%;margin-bottom:8px;" });
  search.addEventListener("keydown", (e) => { if (e.key === "Enter") goTo({ q: search.value.trim() }); });
  search.addEventListener("change", () => goTo({ q: search.value.trim() }));

  root.appendChild(
    el("div", { class: "card tx-search-card", style: "padding:12px;" }, [
      search,
      txFiltersNodes(),
      q ? el("div", { class: "muted", style: "font-size:12px;margin-top:6px;" }, `Buscando "${q}" en todos los meses`) : null,
    ])
  );

  root.appendChild(
    el("div", { class: "stat-row mb-8" }, [
      el("div", { class: "stat-box income" }, [el("div", { class: "label" }, "Ingresos"), el("div", { class: "value" }, Money.format(income))]),
      el("div", { class: "stat-box expense" }, [el("div", { class: "label" }, "Gastos"), el("div", { class: "value" }, Money.format(expense))]),
    ])
  );

  const byDay = {};
  for (const t of txMonth) {
    byDay[t.date] = byDay[t.date] || [];
    byDay[t.date].push(t);
  }
  const days = Object.keys(byDay).sort().reverse();

  if (days.length === 0) {
    root.appendChild(el("div", { class: "card" }, el("div", { class: "empty-state" }, (allTime || ranged || q || catF || accF || pendF ? "Sin movimientos con estos filtros." : "Sin movimientos este mes."))));
  } else {
    for (const day of days) {
      // Encabezado: "Hoy", "Ayer" o la fecha (sin año si es el actual) y lo gastado ese día
      const sameYear = day.slice(0, 4) === DateUtil.todayISO().slice(0, 4);
      const rel = DateUtil.relativeLabel(day);
      const dayLabel = rel === "Hoy" || rel === "Ayer" || sameYear ? rel : DateUtil.formatLong(day);
      const spentDay = byDay[day].filter((t) => t.type === "expense").reduce((s, t) => s + myShareCents(t), 0);
      const card = el("div", { class: "card" }, [
        el("div", { class: "flex-between" }, [
          el("div", { class: "card-title" }, dayLabel),
          spentDay > 0 ? el("div", { class: "card-title day-total" }, `−${Money.format(spentDay)}`) : null,
        ]),
      ]);
      for (const t of byDay[day]) card.appendChild(renderTxRow(t, catMap, accMap));
      root.appendChild(card);
    }
  }

  root.querySelectorAll(".list-item[data-tx-id]").forEach((row) => {
    row.addEventListener("click", async () => {
      const tx = await DB.get("transactions", parseInt(row.dataset.txId, 10));
      openTransactionSheet({ existing: tx, onSaved: () => Router.render() });
    });
  });
}

function renderMonthSwitcher(monthKey, onChange, { onTitle = null, maxKey = null } = {}) {
  const [y, m] = monthKey.split("-").map(Number);
  const rawLabel = new Date(y, m - 1, 1).toLocaleDateString("es-MX", { month: "long", year: "numeric" });
  const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1); // "mayo de 2026" -> "Mayo de 2026"
  const prev = new Date(y, m - 2, 1);
  const next = new Date(y, m, 1);
  const prevKey = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
  const nextKey = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`;

  const atMax = !!maxKey && monthKey >= maxKey; // sin tope (Presupuestos) siempre se puede avanzar
  return el("div", { class: "flex-between card", style: "padding:10px 12px;" }, [
    el("button", { class: "btn-sm btn-secondary btn", style: "width:auto;", onclick: () => onChange(prevKey) }, "‹"),
    onTitle
      ? el("div", { style: "font-weight:700;cursor:pointer;", role: "button", tabindex: "0", onclick: onTitle }, `${label} ▾`)
      : el("div", { style: "font-weight:700;" }, label),
    el("button", { class: "btn-sm btn-secondary btn", style: `width:auto;${atMax ? "opacity:0.35;" : ""}`, disabled: atMax ? "" : null, "aria-label": atMax ? "Mes siguiente (no disponible)" : null, onclick: () => onChange(nextKey) }, "›"),
  ]);
}

window.renderTransactions = renderTransactions;
window.renderMonthSwitcher = renderMonthSwitcher;
