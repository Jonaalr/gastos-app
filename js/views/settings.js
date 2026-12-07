/**
 * settings.js — Nombre, accesos a Cuentas/Categorías, y respaldo (export/import JSON).
 */

async function renderSettings(root) {
  const userName = await DB.getMeta("userName", "");

  root.appendChild(el("div", { class: "topbar" }, [el("h1", {}, "Ajustes")]));

  root.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "form-group", style: "margin-bottom:0;" }, [
        el("label", {}, "Tu nombre"),
        el("input", { type: "text", id: "f-username", value: userName, placeholder: "¿Cómo te llamas?" }),
      ]),
    ])
  );
  root.querySelector("#f-username").addEventListener("blur", async (e) => {
    await DB.syncGen(); // ajuste simple: no depende de datos calculados antes; el bloqueo por restauración pendiente sí se respeta
    await DB.setMeta("userName", e.target.value.trim());
    toast("Guardado", "success");
  });

  const current = getThemePref();
  root.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-title" }, "Apariencia"),
      el(
        "div",
        { class: "segmented" },
        [["system", "Automático"], ["light", "Claro"], ["dark", "Oscuro"]].map(([value, label]) =>
          el("button", {
            type: "button",
            class: current === value ? "active" : "",
            onclick: () => { setThemePref(value); Router.render(); },
          }, label)
        )
      ),
    ])
  );

  const SECTION_LINKS = [
    ["/accounts", "card", "Cuentas", "Agregar, editar, archivar"],
    ["/debts", "banknote", "Lo que debo", "Deudas y compras a meses"],
    ["/receivables", "handshake", "Lo que me deben", "Préstamos y gastos compartidos"],
    ["/budgets", "target", "Presupuestos y metas", "Límites de gasto por categoría y ahorro"],
    ["/transactions", "list", "Movimientos", "Todos tus gastos e ingresos"],
    ["/reports", "chart", "Informes", "Gastos por mes y categoría"],
    ["/calendar", "calendar", "Pagos domiciliados", "Cargos que se repiten"],
    ["/categories", "tag", "Categorías", "Agrega y cambia emojis"],
    ["/statements", "receipt", "Estados de cuenta", "Qué meses ya cargaste"],
  ];
  root.appendChild(
    el("div", { class: "card" }, SECTION_LINKS.map(([path, icon, title, meta]) =>
      el("div", { class: "list-item", style: "cursor:pointer;", onclick: () => Router.navigate(path) }, [
        el("div", { class: "icon" }, iconNode(icon)),
        el("div", { class: "main" }, [el("div", { class: "title" }, title), el("div", { class: "meta" }, meta)]),
        el("div", {}, "›"),
      ])
    ))
  );

  root.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-title" }, "Respaldo"),
      el("div", { class: "text-dim", style: "font-size:13px;margin-bottom:12px;" }, "Tus datos viven solo en este iPhone. Haz un respaldo cada semana por si cambias de teléfono o borras el navegador. Ojo: Safari y el icono de la pantalla de inicio guardan datos por separado; exporta e importa desde la misma."),
      el("div", { class: "btn-row" }, [
        el("button", { class: "btn btn-secondary js-backup-op", id: "btn-export" }, "Exportar respaldo"),
        el("button", { class: "btn btn-secondary js-backup-op", id: "btn-import" }, "Importar respaldo"),
      ]),
      el("input", { type: "file", id: "file-import", accept: "application/json", style: "display:none;" }),
      el("div", { id: "restore-status", class: "text-dim", style: "font-size:13px;margin-top:12px;display:none;" }),
    ])
  );
  root.appendChild(el("div", { class: "card", id: "pending-restore", style: "display:none;" }));
  root.appendChild(el("div", { class: "card", id: "safety-copies", style: "display:none;" }));
  // Si el service worker entregó archivos de versiones distintas, Ajustes sigue funcionando y se explica qué hacer
  const compat = backupCompat();
  if (!compat.ok) setRestoreStatus(compat.message, "error");
  else { renderPendingRestore(root.querySelector("#pending-restore")); renderSafetyCopies(root.querySelector("#safety-copies")); }

  root.appendChild(
    el("div", { class: "card" }, [
      el("div", { class: "card-title" }, "Borrar todos los datos"),
      el("div", { class: "text-dim", style: "font-size:13px;margin-bottom:12px;" }, "Elimina cuentas, movimientos, personas, cobros y presupuestos de este iPhone. No se puede deshacer."),
      el("button", { class: "btn btn-danger js-backup-op", id: "btn-wipe" }, "Borrar todos los datos"),
    ])
  );
  root.querySelector("#btn-wipe").addEventListener("click", wipeAllData);

  root.querySelector("#btn-export").addEventListener("click", exportBackup);
  // Se usa el input directamente (no se vuelve a buscar en el DOM): la vista puede estar en un contenedor temporal al montarse
  const fileInput = root.querySelector("#file-import");
  root.querySelector("#btn-import").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", importBackup);

  root.appendChild(
    el("div", { class: "text-center text-dim", style: "font-size:11px;margin-top:20px;" }, "Mis Gastos · datos 100% locales · sin cuentas, sin anuncios")
  );
}

async function wipeAllData() {
  if (!confirm("¿Borrar TODOS los datos de esta app? Esta acción no se puede deshacer.")) return;
  if (backupCompat().ok && Backup.hasPending()) {
    toast("Hay una restauración sin terminar de comprobar. Resuélvela en Ajustes antes de borrar.", "error");
    return;
  }
  const word = prompt('Para confirmar, escribe BORRAR (en mayúsculas):');
  if (word !== "BORRAR") {
    toast("Borrado cancelado", "info");
    return;
  }
  try {
    await runBackupOp(async () => {
      // Con el candado: no puede borrar a la mitad de una restauración (en esta pestaña ni en otra)
      if (backupCompat().ok) await Backup.runExclusive("borrar", () => DB.clearAll());
      else await DB.clearAll();
    });
    await seedIfNeeded();
    toast("Datos borrados. La app está lista para empezar de nuevo.", "success");
    Router.navigate("/dashboard");
    Router.render();
  } catch (err) {
    console.error(err);
    toast(isBackupError(err) || (err && err.code === "busy") ? err.message : "No se pudieron borrar los datos", "error");
  }
}

async function exportBackup() {
  if (backupUiBusy) { toast("Hay una operación de respaldo en curso. Espera a que termine.", "info"); return; }
  const data = await DB.exportAll();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `gastos-respaldo-${DateUtil.todayISO()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  try { await DB.syncGen(); await DB.setMeta("lastBackupAt", new Date().toISOString()); } catch (e) { if (!e || (e.code !== "locked" && e.code !== "stale")) throw e; } // el respaldo ya se descargó
  toast("Respaldo descargado", "success");
}

const BACKUP_EVERY_DAYS = 7;

/**
 * Aviso para respaldar: aparece en Inicio si no hay respaldo reciente (7 días).
 * "Más tarde" lo oculta 2 días. No aparece si aún no tienes datos.
 */
async function backupReminderCard() {
  const [accounts, transactions, last, snoozeUntil] = await Promise.all([
    DB.getAll("accounts"),
    DB.getAll("transactions"),
    DB.getMeta("lastBackupAt", null),
    DB.getMeta("backupSnoozeUntil", null),
  ]);
  if (accounts.length === 0 && transactions.length === 0) return null;

  const today = DateUtil.todayISO();
  if (snoozeUntil && snoozeUntil >= today) return null;

  const days = last ? DateUtil.daysBetween(DateUtil.toISO(new Date(last)), today) : null;
  if (days !== null && days < BACKUP_EVERY_DAYS) return null;

  const text = days === null
    ? "Aún no has descargado un respaldo de tus datos."
    : `Tu último respaldo fue hace ${days} ${days === 1 ? "día" : "días"}.`;

  return el("div", { class: "card backup-reminder" }, [
    el("div", { class: "card-title" }, "Respalda tus datos"),
    el("div", { class: "text-dim", style: "font-size:13px;margin-bottom:12px;" }, `${text} Guárdalo en Archivos o iCloud Drive.`),
    el("div", { class: "btn-row" }, [
      el("button", { class: "btn", onclick: exportBackup }, "Exportar ahora"),
      el("button", {
        class: "btn btn-secondary",
        onclick: async () => {
          const d = new Date();
          d.setDate(d.getDate() + 2);
          await DB.syncGen();
          await DB.setMeta("backupSnoozeUntil", DateUtil.toISO(d));
          Router.render();
        },
      }, "Más tarde"),
    ]),
  ]);
}

let backupUiBusy = false;

/** BackupError puede no existir si el service worker entregó archivos mezclados: nunca referenciarlo sin comprobar */
const isBackupError = (e) => typeof BackupError !== "undefined" && e instanceof BackupError;
function busyError() {
  const msg = "Ya hay una operación de respaldo en curso. Espera a que termine; no se cambió ningún dato.";
  return typeof BackupError !== "undefined" ? new BackupError("busy", msg, { dataIntact: true }) : Object.assign(new Error(msg), { code: "busy" });
}

/** Compatibilidad entre archivos: `Backup` puede faltar o ser de otra versión si el service worker entregó archivos mezclados */
function backupCompat() {
  if (typeof Backup === "undefined" || typeof BackupError === "undefined") {
    return { ok: false, message: "La app se actualizó a medias y falta una pieza del respaldo. Cierra la app por completo y vuelve a abrirla. No se cambió ningún dato." };
  }
  return Backup.compat();
}

/** Bloquea TODOS los controles que pueden interferir (importar, exportar, borrar, recuperar, descargar) mientras corre una operación */
function setBackupControls(disabled) {
  document.querySelectorAll(".js-backup-op").forEach((b) => { b.disabled = disabled; });
}
async function runBackupOp(fn) {
  if (backupUiBusy) throw busyError();
  backupUiBusy = true;
  setBackupControls(true);
  try { return await fn(); } finally { backupUiBusy = false; setBackupControls(false); }
}

function setRestoreStatus(text, kind = "info") {
  const box = document.getElementById("restore-status");
  if (!box) return;
  box.style.display = text ? "block" : "none";
  box.style.color = kind === "error" ? "var(--danger, #d33)" : kind === "warn" ? "var(--warning, #b86e00)" : "";
  box.style.whiteSpace = "pre-line";
  box.textContent = text || "";
}

function backupErrorText(err) {
  if (isBackupError(err) || (err && err.code === "busy")) {
    const list = err.errors && err.errors.length
      ? "\n• " + err.errors.slice(0, 5).join("\n• ") + (err.errors.length > 5 ? `\n… y ${err.errors.length - 5} problema(s) más.` : "")
      : "";
    return err.message + list;
  }
  return "Ocurrió un error inesperado y no se pudo confirmar si tus datos cambiaron. Revisa tus datos y la sección «Copias automáticas» antes de seguir.";
}

/** Estado final de una operación: "verified" (completada y comprobada) · "reverted" (revertida al estado anterior) · "pending" (pendiente de recuperación) · "failed" (no se cambió nada) */
function outcomeOf(err) {
  if (!err) return "verified";
  if (err.code === "reverted") return "reverted";
  if (err.code === "pending") return "pending";
  return "failed";
}
function outcomeToast(kind, err) {
  const base = kind === "recover" ? "recuperar la copia" : "importar el respaldo";
  const o = outcomeOf(err);
  if (o === "reverted") toast(`Se revirtió: no se pudo ${base} con seguridad. Tus datos son los de antes.`, "error");
  else if (o === "pending") toast("Restauración pendiente de recuperación: abre Ajustes", "error");
  else if (err && (err.code === "changed" || err.code === "busy")) toast(`No se ${kind === "recover" ? "recuperó" : "importó"}: vuelve a intentarlo`, "error");
  else toast(isBackupError(err) ? `No se pudo ${base}` : "Ocurrió un error: revisa tus datos", "error");
}

/** Texto final de una operación COMPLETADA y VERIFICADA (datos escritos y fotos comprobadas byte a byte) */
function doneText(verb, res) {
  let t = `Listo: se ${verb} ${Backup.describeCounts(res.counts)}. Se comprobaron los datos y las fotos.`;
  if (res.safetyCopy) t += " Tus datos anteriores quedaron en una copia automática (aquí abajo) por si necesitas volver.";
  else t += " Tu app estaba vacía, así que no había datos que proteger y no se creó copia automática.";
  return t;
}

/** Operación pendiente (la app se cerró a mitad o falló la vuelta atrás): tarjeta con lo que se puede hacer */
async function renderPendingRestore(box) {
  if (!box || !backupCompat().ok) return;
  let p = null;
  try { p = await Backup.pendingOperation(); } catch (e) { console.error(e); }
  box.innerHTML = "";
  box.style.display = p ? "block" : "none";
  if (!p) return;
  const what = p.kind === "recover" ? "recuperación" : "importación";
  box.appendChild(el("div", { class: "card-title" }, "Restauración pendiente de recuperación"));
  if (p.active) {
    box.appendChild(el("div", { class: "text-dim", style: "font-size:13px;" }, `Una ${what} está en curso en otra ventana de la app. Espera a que termine.`));
    return;
  }
  box.appendChild(el("div", { class: "text-dim", style: "font-size:13px;margin-bottom:8px;white-space:pre-line;" },
    `La última ${what} reemplazó tus datos, pero no se terminó de comprobar${p.error ? " (" + p.error + ")" : ""}. ` +
    "Mientras no se resuelva, la app NO permite guardar ni cambiar nada (así no se pierde ningún movimiento). " +
    (p.canRevert ? "Puedes volver al estado anterior, que se guardó antes de empezar." : "La copia anterior ya no está disponible.")));
  const btns = [];
  const op = (label, fn, secondary = true) => el("button", { class: "btn " + (secondary ? "btn-secondary " : "") + "js-backup-op", disabled: backupUiBusy ? "disabled" : null, onclick: fn }, label);
  btns.push(op("Comprobar de nuevo", () => resolvePending("verify")));
  if (p.canRevert) btns.push(op("Volver al estado anterior", () => resolvePending("revert"), false));
  if (p.copyId != null && p.canRevert) btns.push(op("Descargar copia anterior", () => downloadCopy({ id: p.copyId, createdAt: p.startedAt })));
  btns.push(op("Conservar lo que hay", () => resolvePending("accept")));
  box.appendChild(el("div", { class: "btn-row" }, btns));
}

async function resolvePending(action) {
  if (action === "accept" && !confirm(
    "Conservar lo que hay:\n\n" +
    "• SE CONSERVA todo lo que está ahora en la app (los datos restaurados).\n" +
    "• NO se comprobó que las fotos coincidan con el respaldo: alguna podría faltar o estar dañada.\n" +
    "• Lo que tenías ANTES NO se borra: queda fijado en «Copias automáticas» y nunca se elimina solo. Podrás recuperarlo desde ahí (reemplazaría los datos actuales).\n" +
    "• Se quita el bloqueo y podrás volver a guardar movimientos.\n\n¿Conservar lo que hay?")) return;
  if (action === "revert" && !confirm("Se volverá al estado anterior a la importación (lo que tenías antes). Mientras la restauración estuvo pendiente la app no permitió guardar nada, así que no se pierde ningún movimiento nuevo. ¿Continuar?")) return;
  try {
    await runBackupOp(async () => {
      setRestoreStatus(action === "revert" ? "Volviendo al estado anterior…" : "Comprobando…");
      const r = await Backup.resumePending(action);
      if (r.status === "completed") { setRestoreStatus("Listo: se terminó de comprobar la restauración y todo está en orden.", "info"); toast("Restauración comprobada", "success"); }
      else if (r.status === "reverted") { setRestoreStatus("Listo: volvió al estado anterior y se comprobó. Tus datos son los de antes de importar.", "info"); toast("Datos anteriores restaurados", "success"); }
      else if (r.status === "accepted") { setRestoreStatus("Se conservaron los datos actuales. Lo que tenías antes quedó fijado en «Copias automáticas» (no se borra solo).", "info"); }
      else if (r.status === "pending") { setRestoreStatus(`Sigue pendiente: ${r.problem}. Puedes volver al estado anterior.`, "error"); }
      else setRestoreStatus("");
    });
  } catch (err) {
    console.error(err);
    setRestoreStatus(backupErrorText(err), outcomeOf(err) === "reverted" ? "warn" : "error");
    outcomeToast("restore", err);
  }
  await renderPendingRestore(document.getElementById("pending-restore"));
  await renderSafetyCopies(document.getElementById("safety-copies")); // sin Router.render(): no se borra el mensaje de resultado
}

/** Al abrir la app, ANTES de cualquier escritura automática: si una restauración quedó a medias, se resuelve u ofrece resolver */
async function checkPendingRestoreAtBoot() {
  if (!backupCompat().ok) return;
  try {
    const r = await Backup.resolveOnOpen();
    if (r.status === "active") { setTimeout(() => { checkPendingRestoreAtBoot().catch(console.error); }, Backup.leaseTtlMs + 2000); return; }
    if (r.status === "completed") { toast("Se terminó de comprobar la última restauración: todo en orden", "success"); return; }
    if (r.status !== "pending") return;
    const p = await Backup.pendingOperation();
    if (!p || p.active) return;
    const go = p.canRevert && confirm(
      `La última ${p.kind === "recover" ? "recuperación" : "importación"} no se terminó de comprobar${p.error ? " (" + p.error + ")" : ""}.\n\n` +
      "¿Volver ahora al estado anterior? Se guardó antes de empezar. Mientras esto siga pendiente la app no permite guardar nada, así que no se pierde ningún movimiento. Si cancelas, podrás decidir después en Ajustes (hasta entonces no se podrá guardar).");
    if (go) {
      try {
        await Backup.resumePending("revert");
        toast("Se volvió al estado anterior y se comprobó", "success");
      } catch (err) {
        console.error(err);
        toast("No se pudo volver al estado anterior: abre Ajustes para reintentar", "error");
      }
    } else {
      toast("Hay una restauración pendiente de recuperación: abre Ajustes", "error");
    }
  } catch (err) { console.error(err); }
}

async function importBackup(e) {
  const input = e.target;
  const file = input.files[0];
  if (!file) return;
  try {
    const compat = backupCompat();
    if (!compat.ok) { setRestoreStatus(compat.message, "error"); toast("Cierra y vuelve a abrir la app", "error"); return; }
    await runBackupOp(async () => {
      setRestoreStatus("Leyendo el archivo…");
      const data = Backup.parseFile(await file.text());

      // Se valida ANTES de preguntar: si el archivo está mal, ni siquiera se ofrece reemplazar nada
      const check = Backup.validate(data);
      if (!check.ok) {
        setRestoreStatus(backupErrorText(new BackupError("invalid", "Este respaldo tiene errores y no se importó. No se cambió ningún dato.", { errors: check.errors })), "error");
        toast("El respaldo no es válido. No se cambió nada.", "error");
        return;
      }

      const current = Backup.describeCounts(Object.fromEntries(await Promise.all(
        DB_STORES.map(async (n) => [n, (await DB.getAll(n)).length])
      )));
      const when = check.exportedAt ? ` (exportado el ${check.exportedAt.slice(0, 10)})` : "";
      const warn = check.warnings.length ? "\n\nAvisos:\n• " + check.warnings.join("\n• ") : "";
      const ok = confirm(
        `El respaldo${when} trae: ${Backup.describeCounts(check.counts)}.\n\n` +
        `Importarlo reemplazará TODO lo que tienes ahora (${current}). ` +
        `Antes se guarda una copia automática que podrás recuperar desde Ajustes.${warn}\n\n¿Continuar?`
      );
      if (!ok) { setRestoreStatus(""); return; }

      const res = await Backup.restore(data, { onStatus: (t) => setRestoreStatus(t) });
      setRestoreStatus(doneText("restauraron", res), "info");
      toast("Respaldo importado y comprobado", "success");
      await renderSafetyCopies(document.getElementById("safety-copies"));
      Router.navigate("/dashboard");
    });
  } catch (err) {
    console.error(err);
    setRestoreStatus(backupErrorText(err), outcomeOf(err) === "reverted" ? "warn" : "error");
    outcomeToast("restore", err);
    if (backupCompat().ok) { await renderPendingRestore(document.getElementById("pending-restore")); await renderSafetyCopies(document.getElementById("safety-copies")); }
  } finally {
    input.value = "";
  }
}

/** Lista las copias automáticas (las que se guardan antes de importar o recuperar) con opción de recuperar o descargar */
async function renderSafetyCopies(box) {
  if (!box || !backupCompat().ok) return;
  let copies = [];
  try { copies = await Backup.listSafetyCopies(); } catch (e) { console.error(e); }
  box.innerHTML = "";
  box.style.display = copies.length ? "block" : "none";
  if (!copies.length) return;
  box.appendChild(el("div", { class: "card-title" }, "Copias automáticas"));
  box.appendChild(el("div", { class: "text-dim", style: "font-size:13px;margin-bottom:8px;" },
    "Se guardan solas antes de importar un respaldo o recuperar una copia. Se conservan las más recientes y las de las últimas 2 semanas. Viven solo en este iPhone."));
  for (const c of copies) {
    const date = new Date(c.createdAt);
    const label = `${DateUtil.toISO(date)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    box.appendChild(el("div", { class: "list-item" }, [
      el("div", { class: "main" }, [
        el("div", { class: "title" }, label),
        el("div", { class: "meta" }, `${c.reason} · ${Backup.describeCounts(c.counts)}${c.pinned ? " · 📌 Fijada: no se borra sola" : ""}`),
      ]),
      el("div", { class: "btn-row" }, [
        el("button", { class: "btn btn-secondary js-backup-op", disabled: backupUiBusy ? "disabled" : null, onclick: () => recoverCopy(c) }, "Recuperar"),
        el("button", { class: "btn btn-secondary js-backup-op", disabled: backupUiBusy ? "disabled" : null, onclick: () => downloadCopy(c) }, "Descargar"),
      ]),
    ]));
  }
}

async function recoverCopy(c) {
  if (!confirm(`Esto reemplazará lo que tienes ahora con la copia del ${c.createdAt.slice(0, 10)} (${Backup.describeCounts(c.counts)}). ` +
    "Antes se guardará una copia de tus datos actuales. ¿Continuar?")) return;
  try {
    await runBackupOp(async () => {
      const res = await Backup.recoverSafetyCopy(c.id, { onStatus: (t) => setRestoreStatus(t) });
      setRestoreStatus(doneText("recuperaron", res), "info");
      toast("Copia recuperada y comprobada", "success");
      await renderSafetyCopies(document.getElementById("safety-copies"));
      Router.navigate("/dashboard");
    });
  } catch (err) {
    console.error(err);
    setRestoreStatus(backupErrorText(err), outcomeOf(err) === "reverted" ? "warn" : "error");
    outcomeToast("recover", err);
    if (backupCompat().ok) { await renderPendingRestore(document.getElementById("pending-restore")); await renderSafetyCopies(document.getElementById("safety-copies")); }
  }
}

async function downloadCopy(c) {
  try {
    const data = await runBackupOp(() => Backup.safetyCopyToJSON(c.id));
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `gastos-copia-automatica-${c.createdAt.slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    console.error(err);
    toast("No se pudo descargar la copia", "error");
  }
}

window.renderSettings = renderSettings;
