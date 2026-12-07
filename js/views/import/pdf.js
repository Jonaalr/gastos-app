/**
 * import/pdf.js — Leer el PDF del estado de cuenta en el teléfono (pdf.js), con contraseña si la pide.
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
