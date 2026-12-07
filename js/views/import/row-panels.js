/**
 * import/row-panels.js — Paneles que aparecen dentro de cada movimiento de la revisión
 * (compartido, posible duplicado, pago de préstamo/deuda, reembolso, transferencia, cuota a meses).
 * Cada función recibe la fila y un contexto (ctx) con lo que necesita de la pantalla.
 */

/** Panel "sharePanel" de una fila de la revisión */
function buildSharePanel(row, ctx) {
  const { activeAccounts, peopleList, personPayAcc, renderReviewKeepScroll, state } = ctx;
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
  return sharePanel;
}

/** Panel "dupPanel" de una fila de la revisión */
function buildDupPanel(row, ctx) {
  const { _cc, expenseCategories, linkedId, renderReviewKeepScroll, state } = ctx;
  let dupPanel = null;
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
  return dupPanel;
}

/** Panel "payPanel" de una fila de la revisión */
function buildPayPanel(row, ctx) {
  const { payTargets, payTargetsNow, renderReviewKeepScroll } = ctx;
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
  return payPanel;
}

/** Panel "reimbursePanel" de una fila de la revisión */
function buildReimbursePanel(row, ctx) {
  const { openExpensePicker, peopleList, reimburseCandidates, renderReviewKeepScroll } = ctx;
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
  return reimbursePanel;
}

/** Panel "xferPanel" de una fila de la revisión */
function buildXferPanel(row, ctx) {
  const { accounts, renderReviewKeepScroll, xferCands } = ctx;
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
  return xferPanel;
}

/** Panel "cuotaHint" de una fila de la revisión */
function buildCuotaHint(row, ctx) {
  const { counted, installmentPlans, m, state } = ctx;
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
  return cuotaHint;
}
