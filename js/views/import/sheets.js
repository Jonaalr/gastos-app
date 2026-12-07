/**
 * import/sheets.js — Hojas de ayuda de la importación: tipo de movimiento, copiar texto y datos del CEP.
 */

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
