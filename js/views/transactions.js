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
  let q = (params.get("q") || "").trim();
  const catF = params.get("cat") || "";
  const accF = params.get("acc") || "";
  const pendF = params.get("pend") === "1"; // gastos compartidos que falta repartir
  const tipoF = ["gasto", "ingreso", "transfer"].includes(params.get("tipo")) ? params.get("tipo") : ""; // solo gastos, ingresos o transferencias
  const fromF = params.get("from") || "";
  const toF = params.get("to") || "";
  const ranged = !!(fromF || toF);
  const allTime = params.get("todo") === "1";

  // Búsqueda: sin importar mayúsculas ni acentos, en comercio, nota, categoría y cuenta; si parece un importe ($59, 1,250, 59.9), también por importe
  const norm = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
  const amountQuery = (text) => {
    const t = String(text).replace(/[$\s,]/g, "");
    return /^\d+(\.\d{0,2})?$/.test(t) ? t : null;
  };
  const amountMatches = (t, aq) => {
    const full = (t.amountCents / 100).toFixed(2);
    return aq.includes(".") ? full.startsWith(aq) : full.split(".")[0].startsWith(aq);
  };
  const isMonthMode = () => !(q || ranged || allTime || pendF);
  const filterTx = () => {
    const qn = norm(q);
    const aq = amountQuery(q);
    const monthOnly = isMonthMode();
    return allTx
      .filter((t) => (monthOnly ? DateUtil.monthKey(t.date) === monthKey : true))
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
        if (!qn) return true;
        const cat = catMap[t.categoryId];
        const hay = norm(`${t.merchant || ""} ${t.note || ""} ${cat ? cat.name : ""} ${accMap[t.accountId]?.name || ""} ${t.toAccountId ? accMap[t.toAccountId]?.name || "" : ""}`);
        return hay.includes(qn) || (aq !== null && amountMatches(t, aq));
      })
      .sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
  };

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
  const hrefFor = (changes = {}) => {
    const next = new URLSearchParams();
    const values = { month: monthKey, q, cat: catF, acc: accF, from: fromF, to: toF, todo: allTime ? "1" : "", pend: pendF ? "1" : "", tipo: tipoF, ...changes };
    const dropMonth = !!(values.q || values.from || values.to || values.todo || values.pend);
    for (const [k, v] of Object.entries(values)) if (v && !(k === "month" && dropMonth)) next.set(k, v);
    return `/transactions?${next.toString()}`;
  };
  const goTo = (changes) => Router.navigate(hrefFor(changes));

  root.appendChild(el("div", { class: "topbar" }, [el("h1", {}, "Reportes")]));
  root.appendChild(sectionTabs(REPORTES_TABS, "/transactions"));

  // Una sola tarjeta de controles: periodo (mes con flechas, o texto), búsqueda y filtros
  const pinfo = { monthKey, from: fromF, to: toF, todo: allTime };
  const openPeriod = () => openPeriodSheet(pinfo, (c) => goTo(c));
  const periodBox = el("div", { class: "tx-period-box" });
  const drawPeriod = () => {
    periodBox.innerHTML = "";
    if (isMonthMode()) {
      // Mes visible con flechas; no avanza más allá del mes actual. Tocar el nombre abre Periodo
      periodBox.appendChild(renderMonthSwitcher(monthKey, (k) => goTo({ month: k }), { maxKey: DateUtil.monthKey(), onTitle: openPeriod, bare: true }));
    } else {
      // Búsqueda, rango o historial completo: el periodo se muestra como texto, sin flechas
      const canPick = ranged || allTime; // con búsqueda o "por repartir" siempre se ven todos los meses
      const label = allTime ? "Todo el historial" : ranged ? periodLabelFor(pinfo) : "Todos los meses";
      periodBox.appendChild(
        el("div", {
          class: "tx-period-text",
          style: `padding:8px 0;text-align:center;font-weight:700;${canPick ? "cursor:pointer;" : ""}`,
          role: canPick ? "button" : null,
          tabindex: canPick ? "0" : null,
          onclick: canPick ? openPeriod : null,
        }, canPick ? `${label} ▾` : label)
      );
    }
  };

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

  const search = el("input", { type: "search", placeholder: "Buscar comercio, cuenta o importe", value: q, enterkeyhint: "search", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Buscar movimientos" });
  // Se filtra mientras escribes (sin recargar la pantalla, para no perder el teclado); la búsqueda también queda en la dirección,
  // así que al corregir un movimiento encontrado la lista sigue igual
  let searchTimer = null;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      const next = search.value.trim();
      if (next === q) return;
      const wasMonth = isMonthMode();
      q = next;
      history.replaceState(null, "", "#" + hrefFor());
      if (wasMonth !== isMonthMode()) drawPeriod();
      drawResults();
    }, 120);
  });
  search.addEventListener("keydown", (e) => { if (e.key === "Enter") search.blur(); }); // cierra el teclado para ver los resultados

  root.appendChild(el("div", { class: "card tx-search-card" }, [periodBox, search, txFiltersNodes()]));
  drawPeriod();

  const results = el("div", { class: "tx-results" });
  root.appendChild(results);

  function drawResults() {
    const txs = filterTx();
    results.innerHTML = "";
    const income = txs.filter((t) => t.type === "income" && !t.reimbursement).reduce((s, t) => s + t.amountCents, 0);
    const expense = txs.filter((t) => t.type === "expense").reduce((s, t) => s + myShareCents(t), 0);
    const filtered = !isMonthMode() || catF || accF || tipoF;
    results.appendChild(
      el("div", { class: "tx-totals" }, [
        el("div", { class: "income" }, [el("span", {}, "Ingresos"), el("strong", {}, Money.format(income))]),
        el("div", { class: "expense" }, [el("span", {}, "Gastos"), el("strong", {}, Money.format(expense))]),
        filtered && txs.length ? el("div", { class: "count" }, `${txs.length} ${txs.length === 1 ? "movimiento" : "movimientos"}`) : null,
      ])
    );

    const byDay = {};
    for (const t of txs) {
      byDay[t.date] = byDay[t.date] || [];
      byDay[t.date].push(t);
    }
    const days = Object.keys(byDay).sort().reverse();
    if (days.length === 0) {
      results.appendChild(
        el("div", { class: "card" }, el("div", { class: "empty-state" }, q ? `Sin resultados para "${q}".` : allTime || ranged || catF || accF || pendF || tipoF ? "Sin movimientos con estos filtros." : "Sin movimientos este mes."))
      );
      return;
    }
    const thisYear = DateUtil.todayISO().slice(0, 4);
    for (const day of days) {
      // Encabezado: "Hoy" / "Ayer" y la fecha con su día de la semana, y lo gastado ese día
      const rel = DateUtil.relativeLabel(day);
      const d = DateUtil.parseISO(day);
      const dateText = d.toLocaleDateString("es-MX", { weekday: "short", day: "numeric", month: "short", ...(day.slice(0, 4) === thisYear ? {} : { year: "numeric" }) }).replace(/[.,]/g, "");
      const dayLabel = rel === "Hoy" || rel === "Ayer" ? `${rel} · ${dateText}` : dateText;
      const spentDay = byDay[day].filter((t) => t.type === "expense").reduce((s, t) => s + myShareCents(t), 0);
      const card = el("div", { class: "card" }, [
        el("div", { class: "flex-between" }, [
          el("div", { class: "card-title" }, dayLabel),
          spentDay > 0 ? el("div", { class: "card-title day-total" }, `−${Money.format(spentDay)}`) : null,
        ]),
      ]);
      for (const t of byDay[day]) card.appendChild(renderTxRow(t, catMap, accMap));
      results.appendChild(card);
    }
    results.querySelectorAll(".list-item[data-tx-id]").forEach((row) => {
      row.addEventListener("click", async () => {
        const tx = await DB.get("transactions", parseInt(row.dataset.txId, 10));
        if (!tx) { toast("Ese movimiento ya no existe", "error"); Router.render(); return; }
        openQuickAdd({ existing: tx, onSaved: () => Router.render() });
      });
    });
  }
  drawResults();
}

function renderMonthSwitcher(monthKey, onChange, { onTitle = null, maxKey = null, bare = false } = {}) {
  const [y, m] = monthKey.split("-").map(Number);
  const rawLabel = new Date(y, m - 1, 1).toLocaleDateString("es-MX", { month: "long", year: "numeric" });
  const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1); // "mayo de 2026" -> "Mayo de 2026"
  const prev = new Date(y, m - 2, 1);
  const next = new Date(y, m, 1);
  const prevKey = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
  const nextKey = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}`;

  const atMax = !!maxKey && monthKey >= maxKey; // sin tope (Presupuestos) siempre se puede avanzar
  return el("div", { class: bare ? "flex-between tx-month-bare" : "flex-between card", style: bare ? "padding:0 0 8px;" : "padding:10px 12px;" }, [
    el("button", { class: "btn-sm btn-secondary btn", style: "width:auto;", onclick: () => onChange(prevKey) }, "‹"),
    onTitle
      ? el("div", { style: "font-weight:700;cursor:pointer;", role: "button", tabindex: "0", onclick: onTitle }, `${label} ▾`)
      : el("div", { style: "font-weight:700;" }, label),
    el("button", { class: "btn-sm btn-secondary btn", style: `width:auto;${atMax ? "opacity:0.35;" : ""}`, disabled: atMax ? "" : null, "aria-label": atMax ? "Mes siguiente (no disponible)" : null, onclick: () => onChange(nextKey) }, "›"),
  ]);
}

window.renderTransactions = renderTransactions;
window.renderMonthSwitcher = renderMonthSwitcher;
