/**
 * capture.js — Registrar gastos desde una captura de pantalla de una notificación.
 *
 * Flujo: botón + -> "Capturas" -> eliges una o varias capturas
 * -> el texto se lee AQUÍ, en el teléfono (Tesseract.js, sin subir nada)
 * -> una captura: confirmación corta con monto, comercio, cuenta y categoría sugeridos
 * -> varias: una lista para revisar y guardar todo de una vez.
 *
 * La imagen no se guarda en ningún lado: solo se usa para leer el texto.
 */

const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
const CAPTURE_LANGS = "spa+eng";
let tesseractPromise = null;

/** Abre el selector de imágenes del teléfono: una captura o varias a la vez. */
function pickCaptureImage() {
  const input = el("input", { type: "file", accept: "image/*", multiple: "multiple" });
  input.style.display = "none";
  document.body.appendChild(input);
  input.addEventListener("change", async () => {
    const files = [...(input.files || [])];
    input.remove();
    if (files.length) await handleCaptureFiles(files);
  });
  input.click();
}

/** Aviso fijo mientras se leen las capturas (un toast se iría antes de terminar) */
function captureProgress(text) {
  const label = el("div", { class: "capture-progress-text" }, text);
  const node = el("div", { class: "capture-progress" }, [el("div", { class: "capture-progress-card" }, [el("div", { class: "capture-spinner" }), label])]);
  document.body.appendChild(node);
  return { set: (t) => { label.textContent = t; }, done: () => node.remove() };
}

async function handleCaptureFiles(files) {
  const many = files.length > 1;
  const progress = captureProgress(many ? `Leyendo captura 1 de ${files.length}…` : "Leyendo la captura…");
  let texts = [];
  try {
    texts = await recognizeCaptureTexts(files, (i) => { if (many) progress.set(`Leyendo captura ${i} de ${files.length}…`); });
  } catch (err) {
    console.error(err);
    progress.done();
    toast("No pude leer la captura. Revisa tu conexión la primera vez.", "error");
    return;
  }
  progress.done();

  const accounts = (await DB.getAll("accounts")).filter((a) => !a.archived);
  const parsed = texts.map((t, i) => parseCapture(t, accounts, { fileTime: files[i] && files[i].lastModified }));
  // Con varios importes posibles también se sigue: el usuario elige cuál es
  const good = parsed.filter((p) => p.amountStatus !== "none");
  if (good.length === 0) {
    toast(many ? "No encontré montos en las capturas" : "No encontré un monto en la captura", "error");
    return;
  }
  if (!many) {
    const p = good[0];
    openQuickAdd({
      prefill: {
        amountCents: p.amountCents, merchant: p.merchant, date: p.date, accountId: p.accountId, source: "ocr", notice: p.notice,
        capture: { amountStatus: p.amountStatus, candidates: p.amountCandidates, merchantStatus: p.merchantStatus, dateSource: p.dateSource, dateNote: p.dateNote, bankName: p.bankName },
      },
      onSaved: () => Router.render(),
    });
    return;
  }
  await openCaptureReview(good, parsed.length - good.length);
}

/**
 * Varias capturas: una lista para revisar y guardar todo de una vez.
 * Cada renglón trae la cuenta y categoría sugeridas. Lo estimado o dudoso se ve marcado, y los
 * posibles duplicados (contra tus gastos y contra las otras capturas de la lista) llegan desmarcados
 * con un aviso y la opción «Guardar de todos modos».
 */
async function openCaptureReview(items, failedCount) {
  const accounts = expenseAccounts(await DB.getAll("accounts"));
  if (accounts.length === 0) { toast("Primero crea una cuenta en Dinero → Cuentas", "error"); return; }
  const [habits, categories, txs] = await Promise.all([
    loadSpendingHabits(),
    DB.getAllByIndex("categories", "kind", "expense"),
    DB.getAll("transactions"),
  ]);
  const valid = (id) => (accounts.some((a) => a.id === id) ? id : null);
  for (const it of items) {
    const known = habits.find(it.merchant);
    it.accountId = valid(it.accountId) || valid(known && known.accountId) || valid(habits.lastAccountId) || accounts[0].id;
    it.categoryId = await suggestCategoryFor(it.merchant, habits);
  }

  const backdrop = el("div", { class: "sheet-backdrop" });
  const sheet = el("div", { class: "sheet" });
  backdrop.appendChild(sheet);
  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

  const accOptions = (sel) => accounts.map((a) => `<option value="${a.id}" ${a.id === sel ? "selected" : ""}>${escapeHtml(accountPickerLabel(a))}</option>`).join("");
  const catOptions = (sel) => `<option value="">Sin categoría</option>` + categories.map((c) => `<option value="${c.id}" ${c.id === sel ? "selected" : ""}>${escapeHtml(categoryLabel(c))}</option>`).join("");
  const candChips = (it) => (it.amountCandidates || []).length > 1 || it.amountStatus === "pick"
    ? `<span class="cr-cands-label">${it.amountStatus === "pick" ? "Elige el importe:" : "Otros importes:"}</span>` +
      it.amountCandidates.map((c) => `<button type="button" class="cap-cand cr-cand" data-cents="${c.cents}">${Money.format(c.cents)}${c.label ? `<small>${escapeHtml(c.label)}</small>` : ""}</button>`).join("")
    : "";
  sheet.innerHTML = `
    <div class="sheet-header">
      <h2>Revisar capturas</h2>
      <button class="sheet-close" type="button" data-close aria-label="Cerrar">✕</button>
    </div>
    <div class="field-hint" style="margin:0 0 12px;">Corrige lo que haga falta y guarda todo de una vez. Lo marcado en ámbar es estimado o dudoso.${failedCount ? ` No pude leer ${failedCount} ${failedCount === 1 ? "captura" : "capturas"}.` : ""}</div>
    ${items.map((it, i) => `
      <div class="cr-row" data-i="${i}">
        <div class="cr-top">
          <input type="checkbox" class="cr-inc" ${it.amountStatus === "ok" ? "checked" : ""} aria-label="Incluir este gasto">
          <input type="text" class="cr-merchant${it.merchantStatus === "pending" ? " flag-pend" : it.merchantStatus === "guess" ? " flag-est" : ""}" value="${escapeHtml(it.merchant || "")}" placeholder="Comercio" autocomplete="off">
          <input type="number" inputmode="decimal" step="0.01" class="cr-amount${it.amountStatus === "ok" ? "" : " flag-pend"}" value="${it.amountCents ? Money.toInputValue(it.amountCents) : ""}" placeholder="Importe" aria-label="Monto">
        </div>
        <div class="cr-cands">${candChips(it)}</div>
        <div class="cr-bottom">
          <select class="cr-acc" aria-label="Cuenta">${accOptions(it.accountId)}</select>
          <select class="cr-cat" aria-label="Categoría">${catOptions(it.categoryId)}</select>
        </div>
        <div class="cr-meta">
          <input type="date" class="cr-date${it.dateSource === "text" ? "" : " flag-est"}" value="${it.date}" aria-label="Fecha">
          ${it.dateSource === "text" ? "" : `<span class="cr-est">${escapeHtml(it.dateNote)}</span>`}
        </div>
        <div class="cr-dupbox" hidden></div>
      </div>`).join("")}
    <div class="btn-row mt-8 sheet-actions">
      <button class="btn" type="button" id="cr-save"></button>
    </div>
  `;
  document.body.appendChild(backdrop);

  const rows = [...sheet.querySelectorAll(".cr-row")];
  const saveBtn = sheet.querySelector("#cr-save");
  const incOf = (r) => r.querySelector(".cr-inc");
  const included = () => rows.filter((r) => incOf(r).checked);
  const readRow = (r) => ({
    amountCents: Money.toCents(r.querySelector(".cr-amount").value) || 0,
    accountId: parseInt(r.querySelector(".cr-acc").value, 10),
    date: r.querySelector(".cr-date").value,
    merchant: r.querySelector(".cr-merchant").value.trim(),
  });

  const refresh = () => {
    const n = included().length;
    saveBtn.textContent = n === 0 ? "Nada que guardar" : `Guardar ${n} ${n === 1 ? "gasto" : "gastos"}`;
    saveBtn.disabled = n === 0;
    rows.forEach((r) => r.classList.toggle("off", !incOf(r).checked));
  };

  // Posibles duplicados: contra lo ya guardado y contra las filas anteriores que se van a guardar
  function checkDups(applyDefaults) {
    rows.forEach((r, i) => {
      const cur = readRow(r);
      let hit = null;
      let source = "";
      if (cur.amountCents > 0) {
        hit = findCaptureDuplicate(cur, txs);
        if (hit) source = describeCaptureTx(hit.tx, accounts);
        else {
          const earlier = [];
          for (let j = 0; j < i; j++) if (incOf(rows[j]).checked) earlier.push({ ...readRow(rows[j]), type: "expense", _n: j + 1 });
          hit = findCaptureDuplicate(cur, earlier);
          if (hit) source = `la captura ${hit.tx._n} de esta lista`;
        }
      }
      r._hit = hit;
      if (hit && applyDefaults) incOf(r).checked = false;
      const box = r.querySelector(".cr-dupbox");
      box.hidden = !hit;
      if (hit) {
        const on = incOf(r).checked;
        box.innerHTML = `<div class="cr-dup"><strong>${hit.tx._n ? "Parece repetida en esta lista" : hit.level === "alta" ? "Parece que ya está registrado" : "Podría estar repetido"}</strong>
          <span>Se parece a ${escapeHtml(source)}</span><small>${escapeHtml(captureDupText(hit))}</small></div>
          <button type="button" class="cr-force${on ? " on" : ""}">${on ? "Se guardará de todos modos · quitar" : "Guardar de todos modos"}</button>`;
      }
    });
    refresh();
  }
  checkDups(true);

  sheet.addEventListener("click", (e) => {
    const force = e.target.closest(".cr-force");
    if (force) {
      const r = force.closest(".cr-row");
      incOf(r).checked = !incOf(r).checked;
      if (incOf(r).checked) r.dataset.ack = "1";
      checkDups(false);
      return;
    }
    const chip = e.target.closest(".cr-cand");
    if (chip) {
      const r = chip.closest(".cr-row");
      const amountInput = r.querySelector(".cr-amount");
      amountInput.value = Money.toInputValue(parseInt(chip.dataset.cents, 10));
      amountInput.classList.remove("flag-pend");
      checkDups(false);
      incOf(r).checked = !r._hit; // si parece repetido, queda a tu decisión
      checkDups(false);
    }
  });
  sheet.addEventListener("input", (e) => {
    const t = e.target;
    if (t.classList.contains("cr-merchant")) t.classList.remove("flag-pend", "flag-est");
    if (t.classList.contains("cr-amount")) t.classList.remove("flag-pend");
    if (t.classList.contains("cr-date")) { t.classList.remove("flag-est"); t.closest(".cr-row").querySelector(".cr-est")?.remove(); }
    if (t.classList.contains("cr-amount") || t.classList.contains("cr-merchant") || t.classList.contains("cr-date")) checkDups(false);
  });
  sheet.addEventListener("change", (e) => {
    const t = e.target;
    if (t.classList.contains("cr-inc")) {
      if (t.checked) t.closest(".cr-row").dataset.ack = "1";
      checkDups(false);
    } else if (t.classList.contains("cr-acc") || t.classList.contains("cr-date")) checkDups(false);
  });
  sheet.querySelector("[data-close]").addEventListener("click", close);

  let saving = false;
  saveBtn.addEventListener("click", async () => {
    if (saving) return;
    const picked = included();
    // Un gasto que se volvió «parecido» al editarlo y aún no confirmaste: se avisa una vez antes de guardar
    const unseen = picked.filter((r) => r._hit && !r.dataset.ack);
    if (unseen.length) {
      unseen.forEach((r) => { r.dataset.ack = "1"; });
      toast("Hay gastos que parecen repetidos. Revísalos y vuelve a guardar", "error");
      unseen[0].scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    const records = [];
    for (const r of picked) {
      const amount = Money.toCents(r.querySelector(".cr-amount").value);
      if (!amount || amount <= 0) { toast("Hay un gasto sin monto", "error"); return; }
      const cat = r.querySelector(".cr-cat").value;
      records.push({
        type: "expense",
        amountCents: amount,
        accountId: parseInt(r.querySelector(".cr-acc").value, 10),
        toAccountId: null,
        categoryId: cat ? parseInt(cat, 10) : null,
        merchant: r.querySelector(".cr-merchant").value.trim(),
        note: "",
        date: r.querySelector(".cr-date").value || DateUtil.todayISO(),
        isRecurring: false,
        recurringDay: null,
        split: null,
        pendingSplit: false,
        source: "ocr",
        createdAt: new Date().toISOString(),
      });
    }
    saving = true;
    for (const rec of records) await saveTransactionWithBalances(rec, null);
    toast(`${records.length} ${records.length === 1 ? "gasto guardado" : "gastos guardados"}`, "success");
    close();
    Router.render();
  });
}

/** Carga Tesseract.js desde el CDN la primera vez y devuelve el texto de la imagen. */
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractPromise) {
    tesseractPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TESSERACT_URL;
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => {
        tesseractPromise = null;
        reject(new Error("No se pudo cargar el lector"));
      };
      document.head.appendChild(script);
    });
  }
  return tesseractPromise;
}

/** Lee el texto de una o varias capturas con un solo lector (más rápido que abrir uno por imagen). */
async function recognizeCaptureTexts(files, onProgress) {
  const Tesseract = await loadTesseract();
  const worker = await Tesseract.createWorker(CAPTURE_LANGS);
  const texts = [];
  try {
    for (let i = 0; i < files.length; i++) {
      if (onProgress) onProgress(i + 1);
      try {
        const { data } = await worker.recognize(files[i]);
        texts.push(data.text || "");
      } catch (err) {
        console.error(err);
        texts.push(""); // esa captura no se pudo leer; las demás siguen
      }
    }
  } finally {
    await worker.terminate();
  }
  return texts;
}

// ---------- Lectura del texto ----------

const CAPTURE_BANKS = [
  // La notificación de Revolut a veces no trae la palabra "Revolut": se reconoce por su formato ("Gastaste $X · Gastos de hoy")
  { re: /revolut/i, textRe: /revolut|gastaste\s*\$|gastos de hoy/i, name: "Revolut", prefer: null },
  { re: /banamex/i, name: "Banamex", prefer: "credit" },
  { re: /mercado\s?pago/i, name: "Mercado Pago", prefer: null },
];

/**
 * Convierte el texto de una captura en datos de un gasto.
 * Devuelve:
 *   amountCents / amountStatus ("ok" = un importe claro, "pick" = hay que elegir, "none") / amountCandidates
 *   merchant / merchantStatus ("ok", "guess" = dudoso, "pending" = no lo encontré)
 *   date / dateSource ("text" = leída, "text-ambiguous", "relative", "file", "today") / dateNote
 *   accountId / bankName / notice
 * opts: { fileTime (lastModified de la imagen), now (para pruebas) }.
 * Lo que no se encuentra queda vacío o marcado como estimado; el usuario lo revisa y nada se guarda solo.
 */
function parseCapture(rawText, accounts = [], opts = {}) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const flat = lines.join(" ");

  const now = opts.now != null ? opts.now : Date.now();
  const today = DateUtil.toISO(new Date(now));
  const amount = parseCaptureAmounts(flat);
  const when = parseCaptureWhen(flat, today, captureFileDate(opts.fileTime, now));
  const merchant = parseCaptureMerchant(lines, flat);

  const bank = CAPTURE_BANKS.find((b) => (b.textRe || b.re).test(flat)) || null;
  const account = bank ? pickAccountForBank(bank, accounts) : null;

  const notice = bank
    ? `De la captura de ${bank.name} · revisa antes de guardar`
    : "De la captura · revisa antes de guardar";

  return {
    amountCents: amount.cents,
    amountStatus: amount.status,
    amountCandidates: amount.candidates,
    merchant,
    merchantStatus: !merchant ? "pending" : /\$|\d{2,}/.test(merchant) ? "guess" : "ok",
    date: when.date,
    dateSource: when.source,
    dateNote: when.note,
    accountId: account ? account.id : null,
    bankName: bank ? bank.name : "",
    notice,
  };
}

// ----- Importes -----
// Las letras O/o (por 0) e I/l (por 1) solo se corrigen DENTRO de un número que ya empieza con un
// dígito real y viene después de "$" o de una palabra como TOTAL; el resto del texto no se toca.
const OCRN = "[0-9OoIl]";
const AMOUNT_KEYWORDS = [
  // Lo más cercano antes del importe decide. Negativo = no es lo que se pagó (saldo, subtotal, IVA…)
  { re: /sub\s?total|saldo|disponible|\biva\b|gastos?\s+de\s+hoy|\bcambio\b|propina|l[ií]mite|balance|puntos|descuento|ahorro/gi, score: -2 },
  { re: /\b(?:total|importe|gastaste|pagaste|pagado)\b/gi, score: 3 },
  { re: /\b(?:monto|cargo|compra|retiro|consumo|pago)\b/gi, score: 2 },
];

function nearestAmountKeyword(before) {
  let best = { score: 0, label: "", pos: -1 };
  for (const rule of AMOUNT_KEYWORDS) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(before)) !== null) {
      if (m.index >= best.pos) best = { score: rule.score, label: m[0].replace(/\s+/g, " "), pos: m.index };
      if (m[0].length === 0) rule.re.lastIndex++;
    }
  }
  const label = best.label ? best.label.charAt(0).toUpperCase() + best.label.slice(1).toLowerCase() : "";
  return { score: best.score, label };
}

/** "1O5.00" -> 10500, "1 250.00" -> 125000, "1,250" -> 125000, "85,50" -> 8550 */
function amountTokenToCents(tok) {
  if (!/[0-9]/.test(tok)) return 0;
  const s = tok.replace(/[Oo]/g, "0").replace(/[Il]/g, "1");
  const dm = s.match(/^(.*?)[.,](\d{1,2})$/);
  const intPart = (dm ? dm[1] : s).replace(/[ ,]/g, "");
  if (!/^\d+$/.test(intPart)) return 0;
  return Money.toCents(`${intPart}.${dm ? dm[2].padEnd(2, "0") : "00"}`);
}

function findAmountCandidates(flat) {
  const out = [];
  const withSign = new RegExp(
    `\\$\\s?((?=[OoIl]{0,2}[0-9])${OCRN}{1,3}(?:[ ,](?=[OoIl]{0,2}[0-9])${OCRN}{3})+(?:[.,]${OCRN}{1,2})?|(?=[OoIl]*[0-9])${OCRN}+(?:[.,]${OCRN}{1,2})?)(?![0-9])`,
    "g"
  );
  let m;
  let prevEnd = 0;
  while ((m = withSign.exec(flat)) !== null) {
    const end = m.index + m[0].length;
    const cents = amountTokenToCents(m[1]);
    // El contexto se corta en el importe anterior para que "Saldo $5,000 Spotify $129" no contagie al segundo
    const kw = nearestAmountKeyword(flat.slice(Math.max(prevEnd, m.index - 30), m.index));
    // "$1.250" es dudoso (¿1.25 o 1,250?): se pide elegir
    const odd = /^[.,]\d/.test(flat.slice(end, end + 2));
    prevEnd = end;
    const tail = odd ? flat.slice(end).match(/^[.,](\d+)/) : null;
    if (tail && tail[1].length === 3 && /^\d{1,3}$/.test(m[1])) {
      // "$1.250": puede ser 1.25 o mil doscientos cincuenta; se ofrecen las dos y se pide elegir
      out.push({ cents: amountTokenToCents(`${m[1]}.${tail[1].slice(0, 2)}`), score: kw.score, label: kw.label, odd: true, index: m.index });
      out.push({ cents: amountTokenToCents(`${m[1]}${tail[1]}`), score: kw.score, label: kw.label, odd: true, index: m.index });
    } else if (cents > 0) out.push({ cents, score: kw.score, label: kw.label, odd, index: m.index });
  }
  // Sin signo, pero pegado a TOTAL / IMPORTE…: "TOTAL 522.00" (exige centavos para no tomar folios)
  const noSign = new RegExp(
    `\\b(total|importe|monto|gastaste|pagaste|cargo|compra|retiro)\\b[^0-9\\n$]{0,20}?(\\d${OCRN}{0,2}(?:[ ,]${OCRN}{3})*|\\d${OCRN}*)[.,](${OCRN}{2})(?![0-9])`,
    "gi"
  );
  while ((m = noSign.exec(flat)) !== null) {
    const cents = amountTokenToCents(`${m[2]}.${m[3]}`);
    const kw = nearestAmountKeyword(m[1]);
    if (cents > 0) out.push({ cents, score: kw.score, label: kw.label, odd: false, index: m.index });
  }
  // Un mismo importe repetido cuenta una vez, con su mejor puntuación
  const byValue = new Map();
  for (const c of out) {
    const prev = byValue.get(c.cents);
    if (!prev) byValue.set(c.cents, { ...c });
    else {
      if (c.score > prev.score) { prev.score = c.score; prev.label = c.label; }
      prev.odd = prev.odd && c.odd;
      prev.index = Math.min(prev.index, c.index);
    }
  }
  return [...byValue.values()];
}

function parseCaptureAmounts(flat) {
  const all = findAmountCandidates(flat);
  if (!all.length) return { cents: 0, status: "none", candidates: [] };
  const byRank = (a, b) => b.score - a.score || a.index - b.index;
  const real = all.filter((c) => c.score >= 0).sort(byRank); // los de "saldo/subtotal" solo se ofrecen aparte
  const pool = real.length ? real : all.slice().sort(byRank);
  const top = pool[0];
  const second = pool[1];
  const clear = !top.odd && (pool.length === 1 ? top.score >= 0 : top.score >= 2 && top.score > second.score);
  // Solo se ofrecen importes que pueden ser el gasto: los acumulados o informativos (saldo, "gastos de hoy",
  // subtotal, IVA…) quedan fuera de la lista, salvo que no haya nada más
  const candidates = pool.slice(0, 5).map((c) => ({ cents: c.cents, label: c.label, odd: c.odd }));
  return { cents: clear ? top.cents : 0, status: clear ? "ok" : "pick", candidates };
}

// ----- Fechas -----
const CAPTURE_MONTHS = {
  ene: 1, enero: 1, jan: 1, january: 1, feb: 2, febrero: 2, february: 2, mar: 3, marzo: 3, march: 3,
  abr: 4, abril: 4, apr: 4, april: 4, may: 5, mayo: 5, jun: 6, junio: 6, june: 6, jul: 7, julio: 7, july: 7,
  ago: 8, agosto: 8, aug: 8, august: 8, sep: 9, sept: 9, set: 9, septiembre: 9, setiembre: 9, september: 9,
  oct: 10, octubre: 10, october: 10, nov: 11, noviembre: 11, november: 11, dic: 12, diciembre: 12, dec: 12, december: 12,
};

/**
 * La fecha de la imagen (lastModified) solo sirve si parece de verdad la de la captura:
 * no puede ser del futuro, ni de hace más de 45 días, ni de hace menos de 10 minutos
 * (en el iPhone, a veces es la hora en que la elegiste y no la de la captura).
 */
function captureFileDate(fileTime, now = Date.now()) {
  if (!fileTime || !isFinite(fileTime)) return null;
  const age = now - fileTime;
  if (age < 10 * 60 * 1000 || age > 45 * 86400000) return null;
  return DateUtil.toISO(new Date(fileTime));
}

function captureAddDays(iso, n) {
  const d = DateUtil.parseISO(iso);
  d.setDate(d.getDate() + n);
  return DateUtil.toISO(d);
}

function parseCaptureWhen(flat, today, fileDate) {
  const found = parseCaptureDateText(flat, today);
  if (found) return found;
  const ref = fileDate || today;
  if (/\bayer\b|\byesterday\b/i.test(flat)) {
    return { date: captureAddDays(ref, -1), source: "relative", note: "Fecha estimada: ayer, según la captura" };
  }
  if (fileDate && fileDate !== today) {
    return { date: fileDate, source: "file", note: `Fecha estimada: ${DateUtil.formatShort(fileDate)}, la de la captura` };
  }
  return { date: today, source: "today", note: "Fecha: hoy (la captura no trae fecha)" };
}

function parseCaptureDateText(flat, today) {
  const real = (y, m, d) => {
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  };
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  // Una fecha de más de un día en el futuro casi seguro es un error de lectura o un dato de otra cosa
  const ok = (y, m, d) => y >= 2000 && y <= 2100 && real(y, m, d) && DateUtil.daysBetween(today, iso(y, m, d)) <= 1;
  const digits = (s) => s.replace(/[Oo]/g, "0").replace(/[Il]/g, "1");
  const hasDigit = (s) => /[0-9]/.test(s);
  let m;

  // 2026-12-07
  const isoRe = /(^|[^0-9])((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?![0-9])/g;
  while ((m = isoRe.exec(flat)) !== null) {
    const y = +m[2], mo = +m[3], d = +m[4];
    if (ok(y, mo, d)) return { date: iso(y, mo, d), source: "text", note: "" };
  }

  // 07/12/2026, 7-12-26, 07.12.2026 (con O por 0: "O7/12/2O26")
  const numRe = /(^|[^0-9A-Za-z$.,])([0-9OoIl]{1,2})([\/\-.])([0-9OoIl]{1,2})\3([0-9OoIl]{4}|[0-9OoIl]{2})(?![0-9A-Za-z])/g;
  while ((m = numRe.exec(flat)) !== null) {
    if (![m[2], m[4], m[5]].every(hasDigit)) continue;
    if (m[3] === "." && m[5].length === 2) continue; // 12.50.30 parece otra cosa
    let y = parseInt(digits(m[5]), 10);
    if (y < 100) y += 2000;
    const a = parseInt(digits(m[2]), 10);
    const b = parseInt(digits(m[4]), 10);
    let day = a, month = b, ambiguous = false;
    if (a > 12 && b <= 12) { day = a; month = b; }
    else if (b > 12 && a <= 12) { day = b; month = a; } // formato mes/día
    else if (a <= 12 && b <= 12 && a !== b) ambiguous = true; // en México se asume día/mes, pero se avisa
    else if (a > 12 && b > 12) continue;
    if (ambiguous) {
      const dmy = ok(y, b, a);
      const mdy = ok(y, a, b);
      // Las capturas son recientes: solo es dudosa si las DOS lecturas caen en los últimos 60 días.
      // Si no, se queda día/mes (lo usual en México) sin molestar.
      const recent = (d) => DateUtil.daysBetween(d, today) <= 60;
      if (dmy && mdy && recent(iso(y, b, a)) && recent(iso(y, a, b))) {
        return { date: iso(y, b, a), source: "text-ambiguous", note: `Fecha dudosa: ¿${DateUtil.formatShort(iso(y, b, a))} o ${DateUtil.formatShort(iso(y, a, b))}?` };
      }
      if (dmy) return { date: iso(y, b, a), source: "text", note: "" };
      if (mdy) return { date: iso(y, a, b), source: "text", note: "" };
      continue;
    }
    if (ok(y, month, day)) return { date: iso(y, month, day), source: "text", note: "" };
  }

  const monthOf = (word) => CAPTURE_MONTHS[word.toLowerCase().normalize("NFD").replace(/[̀-ͯ.]/g, "")] || 0;
  const withYear = (mo, d, yRaw) => {
    if (yRaw) {
      const y = yRaw.length === 2 ? 2000 + parseInt(yRaw, 10) : parseInt(yRaw, 10);
      return ok(y, mo, d) ? iso(y, mo, d) : null;
    }
    const y0 = parseInt(today.slice(0, 4), 10);
    if (ok(y0, mo, d)) return iso(y0, mo, d);
    return ok(y0 - 1, mo, d) ? iso(y0 - 1, mo, d) : null;
  };

  // 7 dic 2026, 7 de diciembre de 2026, 07-dic-26, 7 dic (sin año: se toma el más reciente)
  const dayFirst = /(^|[^0-9A-Za-z])(\d{1,2})\s*-?\s*(?:de\s+)?([A-Za-zÁÉÍÓÚáéíóú]{3,10})\.?[\s,\-]*(?:de\s+|del\s+)?(\d{4}|\d{2})?(?![0-9A-Za-z:])/g;
  while ((m = dayFirst.exec(flat)) !== null) {
    const mo = monthOf(m[3]);
    if (!mo) continue;
    const found = withYear(mo, parseInt(m[2], 10), m[4]);
    if (found) return { date: found, source: "text", note: "" };
  }

  // Dec 7, 2026
  const monthFirst = /(^|[^0-9A-Za-z])([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?![0-9])/g;
  while ((m = monthFirst.exec(flat)) !== null) {
    const mo = monthOf(m[2]);
    if (!mo) continue;
    const found = withYear(mo, parseInt(m[3], 10), m[4]);
    if (found) return { date: found, source: "text", note: "" };
  }
  return null;
}

function parseCaptureMerchant(lines, flat) {
  // Banamex: el comercio va después de "Retiro/Compra" y antes de "monto" o la fecha.
  // El nombre de la tarjeta (p. ej. "COSTCO BANAMEX") aparece antes y no se toma.
  const banamex = flat.match(
    /(?:retiro\s*\/\s*compra|retiro|compra)\s*[:\-]?\s*(.+?)(?=\s+monto\b|\s+por\s+\$|\s+\$|\s+\d{1,2}\/\d{1,2}\/\d{2,4}|\s+el\s+\d|$)/i
  );
  if (banamex) {
    const name = cleanMerchant(banamex[1]);
    if (name) return name;
  }

  // Revolut / otros: el comercio suele estar en la línea justo antes del monto.
  const amountIdx = lines.findIndex((l) => /\$\s?\d/.test(l));
  for (let i = amountIdx - 1; i >= 0; i--) {
    const candidate = cleanMerchant(lines[i]);
    if (candidate && !/\$|revolut|notific|hoy|ayer|gastos de/i.test(lines[i])) return candidate;
  }
  return "";
}

function cleanMerchant(text) {
  return String(text || "")
    .replace(/\bCOSTCO\s*BANAMEX\b/gi, "")
    .replace(/\bBANAMEX\b/gi, "")
    .replace(/\bAuto\.?\s*\d*\b.*$/i, "")
    // La hora de la notificación suele leerse pegada al comercio: "Cinépolis Ahora", "Oxxo hace 5 min", "Costco 9:41"
    .replace(/\s+(ahora|now|hace\s+\d+\s*\w+|\d{1,2}:\d{2}(\s?[ap]\.?\s?m\.?)?)\s*$/i, "")
    .replace(/[|•·]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

function pickAccountForBank(bank, accounts) {
  const matches = accounts.filter(
    (a) => a.type !== "savings" && new RegExp(bank.re.source, "i").test(`${a.name || ""} ${a.bank || ""}`)
  );
  if (matches.length === 0) return null;
  if (bank.prefer) {
    const preferred = matches.find((a) => a.type === bank.prefer);
    if (preferred) return preferred;
  }
  return matches[0];
}

// ---------- Posibles duplicados ----------

function dupNorm(text) {
  return String(text || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * ¿Estos dos gastos parecen el mismo? a y b: { amountCents, accountId, date, merchant }.
 * Siempre debe coincidir el importe y la fecha estar a un día como máximo. Después:
 *  - si los dos comercios se conocen y son distintos, NO se avisa (dos compras de $45 en lugares distintos)
 *  - el mismo día basta con la misma cuenta o el mismo comercio
 *  - con un día de diferencia se pide misma cuenta y que el comercio no contradiga
 * Devuelve null o { level: "alta" | "media", reasons: [...] }.
 */
function captureDupMatch(a, b) {
  if (!a || !b || !a.amountCents || a.amountCents !== b.amountCents || !a.date || !b.date) return null;
  const diff = Math.abs(DateUtil.daysBetween(String(a.date).slice(0, 10), String(b.date).slice(0, 10)));
  if (diff > 1) return null;
  const ka = dupNorm(a.merchant);
  const kb = dupNorm(b.merchant);
  const known = !!(ka && kb);
  const similar = known && (ka === kb || (ka.length >= 3 && kb.length >= 3 && (ka.startsWith(kb) || kb.startsWith(ka))));
  if (known && !similar) return null;
  const sameAcc = a.accountId != null && a.accountId === b.accountId;
  if (diff === 0 ? !(sameAcc || similar) : !(sameAcc && (similar || !known))) return null;
  const reasons = ["mismo importe"];
  if (sameAcc) reasons.push("misma cuenta");
  reasons.push(diff === 0 ? "mismo día" : "un día de diferencia");
  if (similar) reasons.push("mismo comercio");
  return { level: diff === 0 && sameAcc && similar ? "alta" : "media", diff, reasons };
}

/** El gasto de la lista que más se parece al nuevo (o null). Solo se comparan gastos. */
function findCaptureDuplicate(candidate, list) {
  let best = null;
  for (const t of list || []) {
    if (!t || t.type === "income" || t.type === "transfer") continue;
    const m = captureDupMatch(candidate, t);
    if (!m) continue;
    if (!best || (m.level === "alta" && best.level !== "alta") || (m.level === best.level && m.diff < best.diff)) best = { ...m, tx: t };
  }
  return best;
}

/** "Oxxo · $85.00 · 07 dic · Revolut" */
function describeCaptureTx(t, accounts) {
  const acc = (accounts || []).find((a) => a.id === t.accountId);
  return [t.merchant || "Sin comercio", Money.format(t.amountCents), DateUtil.formatShort(String(t.date).slice(0, 10)), acc ? acc.name : ""].filter(Boolean).join(" · ");
}

function captureDupText(hit) {
  const r = hit.reasons.slice();
  r[0] = r[0].charAt(0).toUpperCase() + r[0].slice(1);
  return r.length > 1 ? `${r.slice(0, -1).join(", ")} y ${r[r.length - 1]}` : r[0];
}

// ---------- Registro por voz ----------
// El audio lo procesa el reconocimiento de voz del navegador (en iPhone, Apple).
// Lo que se guarda sigue siendo solo en tu teléfono.

/** Hoja de "Por voz": se dicta con el micrófono del teclado del iPhone y la app llena el gasto. */
function openVoiceSheet() {
  const backdrop = el("div", { class: "sheet-backdrop" });
  const sheet = el("div", { class: "sheet" });
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

  const status = el("p", { class: "muted", style: "font-size:13px;min-height:18px;margin:8px 0 0;" }, "");
  const textBox = el("textarea", {
    rows: 3,
    placeholder: "Toca aquí y usa el micrófono del teclado: «gasté 150 en Oxxo»",
    style: "width:100%;box-sizing:border-box;margin-top:10px;border-radius:12px;padding:12px;font-size:16px;",
  });
  const useText = el("button", { class: "btn", type: "button", style: "width:100%;margin-top:10px;" }, "Llenar el gasto");

  sheet.append(
    el("div", { class: "sheet-header" }, [
      el("h2", {}, "Dicta el gasto"),
      el("button", { class: "sheet-close", type: "button", onclick: close }, "✕"),
    ]),
    el("p", { class: "muted", style: "font-size:14px;margin:0 0 4px;" },
      "En el teclado del iPhone, toca el micrófono y di el gasto. Por ejemplo: «gasté 150 pesos en Oxxo» o «ayer compré 320 en Costco con Banamex»."
    ),
    textBox,
    useText,
    status,
    el("p", { class: "muted", style: "font-size:11px;text-align:center;margin-top:12px;" },
      "El dictado del teclado lo procesa Apple. Los gastos se guardan solo en tu teléfono."
    )
  );

  useText.addEventListener("click", async () => {
    const clean = textBox.value.trim();
    if (!clean) { status.textContent = "Dicta o escribe el gasto primero."; return; }
    const accounts = (await DB.getAll("accounts")).filter((a) => !a.archived);
    const parsed = parseVoice(clean, accounts);
    if (!parsed.amountCents) {
      status.textContent = "No encontré un monto. Incluye la cantidad, por ejemplo «150».";
      return;
    }
    close();
    openQuickAdd({
      prefill: {
        amountCents: parsed.amountCents,
        merchant: parsed.merchant,
        date: parsed.date,
        accountId: parsed.accountId,
        source: "voice",
        notice: "Datos dictados · revísalos antes de guardar",
      },
      onSaved: () => Router.render(),
    });
  });
}

/**
 * Convierte una frase dictada en datos de gasto.
 * Ej.: "gasté 150 pesos en Oxxo" -> 15000, Oxxo, hoy.
 *      "ayer compré 320 en Costco con Banamex" -> 32000, Costco, ayer, cuenta Banamex.
 */
function parseVoice(text, accounts = []) {
  const raw = String(text || "").trim();
  const lower = raw.toLowerCase();

  const amountM = lower.match(/(\d{1,3}(?:[,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/);
  let amountCents = 0;
  if (amountM) {
    const n = amountM[1].replace(/\s/g, "").replace(/,(?=\d{3}\b)/g, "").replace(",", ".");
    amountCents = Money.toCents(n);
  }

  let date = DateUtil.todayISO();
  if (/\bayer\b/.test(lower)) {
    const d = new Date(); d.setDate(d.getDate() - 1);
    date = DateUtil.toISO(d);
  }

  let merchant = "";
  const merchantM = raw.match(/\ben\s+(?:la\s+|el\s+)?([^,.;]+?)(?=\s+con\s|\s+el\s+\d|\s+ayer\b|\s+hoy\b|$)/i);
  if (merchantM) merchant = merchantM[1].trim();
  if (merchant) merchant = merchant.charAt(0).toUpperCase() + merchant.slice(1);

  let accountId = null;
  for (const a of accounts) {
    const name = (a.name || "").toLowerCase();
    if (name && lower.includes(name)) { accountId = a.id; break; }
  }
  if (!accountId) {
    const bank = CAPTURE_BANKS.find((b) => b.re.test(lower));
    const acc = bank ? pickAccountForBank(bank, accounts) : null;
    if (acc) accountId = acc.id;
  }

  return { amountCents, merchant, date, accountId };
}
