/**
 * form-guard.js — Guardado seguro de formularios frente a restauraciones (hallazgo R1).
 *
 * Un formulario abierto antes de una restauración (en esta u otra pestaña) trae objetos y listas de opciones del estado ANTERIOR.
 * Reglas:
 *   1. Cada formulario conserva SU generación (DB.openForm). Si cambió, se rechaza el guardado: nada se escribe.
 *   2. La generación del formulario NUNCA se actualiza sola para "dejar pasar" un segundo intento. Solo se actualiza (rebaseTo)
 *      después de comprobar que guardar es seguro, y entonces se pide otro toque en Guardar.
 *   3. Edición: no se escribe el objeto viejo. Se fusionan 3 versiones (original / actual / editado) DENTRO de la transacción
 *      (DB.editRecord / DB.editItem): solo se aplican los campos que la persona cambió. Si el mismo campo cambió también en lo
 *      restaurado, hay un conflicto y la persona decide explícitamente. Si el registro ya no existe, NO se vuelve a crear.
 *   4. Creación: se comprueba que las referencias (cuentas, categorías, personas, deudas…) sigan existiendo.
 *   5. En todos los casos el formulario sigue abierto con lo que la persona escribió.
 * Este archivo no escribe en la base: todas las escrituras pasan por db.js (con bloqueo y generación comprobados en la transacción).
 */
const FormGuard = {
  MSG: {
    deleted: "Este registro ya no existe porque se restauraron datos. No se guardó nada y NO se volvió a crear. Lo que escribiste sigue aquí; ciérralo cuando termines de copiarlo.",
    changedRecord: "Este registro cambió porque se restauraron datos. No se guardó nada. Ciérralo y vuelve a abrirlo para ver la versión actual.",
  },

  _fmt(key, v) {
    if (v === undefined || v === null || v === "") return "(vacío)";
    if (typeof v === "number" && /Cents$/.test(key) && typeof Money !== "undefined") return Money.format(v);
    if (typeof v === "boolean") return v ? "sí" : "no";
    if (typeof v === "object") { try { return JSON.stringify(v).slice(0, 60); } catch (_) { return "(dato)"; } }
    return String(v);
  },
  _name(key, labels) { return (labels && labels[key]) || key; },
  describeConflicts(conflicts, labels) {
    return conflicts.map((c) => `• ${FormGuard._name(c.key, labels)}: lo que escribiste ${FormGuard._fmt(c.key, c.mine)} · lo restaurado ${FormGuard._fmt(c.key, c.current)}`).join("\n");
  },

  /**
   * Guarda la EDICIÓN de un registro (store+id) o de un elemento de una lista de meta (metaKey+id).
   * Devuelve { ok:true, record } o { ok:false } (no se guardó nada; el formulario debe quedarse abierto).
   * opts: { store | metaKey, id, original, edited, refs?, labels? }
   */
  async edit(session, opts) {
    const { store, metaKey, id, original, edited, labels } = opts;
    const write = () => session.guard(() => (metaKey
      ? DB.editItem(metaKey, id, original, edited, { gen: session.gen, prefer: session.prefer })
      : DB.editRecord(store, id, original, edited, { gen: session.gen, prefer: session.prefer })));
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { return { ok: true, record: await write() }; } catch (e) {
          if (!e || (e.code !== "stale" && e.code !== "missing" && e.code !== "conflict")) throw e;
          if (e.code === "missing") { toast(FormGuard.MSG.deleted, "error", 8000); return { ok: false }; }
          let conflicts, gen = null;
          if (e.code === "conflict") conflicts = (e.detail && e.detail.conflicts) || [];
          else {
            const st = await DB.formStatus(session, { refs: opts.refs || [], edit: { store, metaKey, id, original, edited } });
            if (!st.changed) continue;
            if (st.deleted) { toast(FormGuard.MSG.deleted, "error", 8000); return { ok: false }; }
            if (st.missingRefs.length) {
              toast(`Los datos cambiaron (se restauró un respaldo) y ${st.missingRefs.join(" y ")} ya no existe. Elige otra; lo que escribiste se conserva y no se guardó nada.`, "error", 8000);
              return { ok: false };
            }
            conflicts = st.conflicts; gen = st.gen;
            if (!conflicts.length) {
              session.rebaseTo(gen);
              const what = st.mine.length ? st.mine.map((k) => FormGuard._name(k, labels)).join(", ") : "ningún campo";
              toast(`Se restauraron datos mientras editabas. No se guardó nada todavía. Revisé el registro actual: se aplicarán solo tus cambios (${what}) y lo restaurado se respeta. Toca Guardar otra vez para confirmar.`, "info", 9000);
              return { ok: false };
            }
          }
          const ok = confirm(
            "Estos campos cambiaron al restaurar datos Y también los editaste:\n\n" + FormGuard.describeConflicts(conflicts, labels) +
            "\n\nAceptar = usar lo que TÚ escribiste en esos campos.\nCancelar = no guardar (el formulario se conserva para que decidas).");
          if (!ok) return { ok: false };
          session.prefer = "mine"; if (gen) session.rebaseTo(gen);
        }
      }
      return { ok: false };
    } finally { session.prefer = null; }
  },

  /**
   * Guarda una CREACIÓN. `write(gen)` hace las escrituras (pasando { gen } o usando las ambientes, que quedan fijadas a la
   * generación del formulario). `refs`: a qué debe seguir apuntando (cuentas, categorías, personas…).
   * Devuelve { ok:true, value } o { ok:false }.
   */
  async create(session, { refs = [], write }) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return { ok: true, value: await session.guard(() => write(session.gen)) }; } catch (e) {
        if (!e || e.code !== "stale") throw e;
        const st = await DB.formStatus(session, { refs });
        if (!st.changed) continue;
        if (st.missingRefs.length) {
          toast(`Los datos cambiaron (se restauró un respaldo) y ${st.missingRefs.join(" y ")} ya no existe. Elige otra y toca Guardar; lo que escribiste se conserva. No se guardó nada.`, "error", 8000);
          return { ok: false };
        }
        session.rebaseTo(st.gen);
        toast("Se restauraron datos mientras llenabas el formulario. No se guardó nada todavía. Comprobé que lo que elegiste sigue existiendo: toca Guardar otra vez.", "info", 8000);
        return { ok: false };
      }
    }
    return { ok: false };
  },

  /**
   * Para formularios cuyo guardado es largo (movimientos): se llama AL EMPEZAR a guardar. Devuelve true si se puede seguir.
   * Si la generación cambió: comprueba referencias y que el registro editado no haya cambiado; si todo sigue igual, actualiza la
   * generación del formulario (tras la comprobación) y pide otro toque; si no, bloquea sin guardar.
   * record: { store, id, original, ignore: [campos calculados] }
   */
  async gate(session, { refs = [], record = null } = {}) {
    const st = await DB.formStatus(session, { refs, edit: record ? { store: record.store, metaKey: record.metaKey, id: record.id, original: record.original, edited: record.original } : null });
    if (!st.changed) return true;
    if (record && st.deleted) { toast(FormGuard.MSG.deleted, "error", 8000); return false; }
    if (record && st.current) {
      const strip = (r) => { const o = { ...r }; for (const k of record.ignore || []) delete o[k]; return DB.canonicalValue(o); };
      if (strip(st.current) !== strip(record.original)) { toast(FormGuard.MSG.changedRecord, "error", 8000); return false; }
    }
    if (st.missingRefs.length) {
      toast(`Los datos cambiaron (se restauró un respaldo) y ${st.missingRefs.join(" y ")} ya no existe. Elige otra y toca Guardar; lo que escribiste se conserva. No se guardó nada.`, "error", 8000);
      return false;
    }
    session.rebaseTo(st.gen);
    toast("Los datos cambiaron mientras llenabas el formulario (se restauró un respaldo o se guardó en otra pestaña). No se guardó nada todavía. Comprobé que lo elegido sigue existiendo: toca Guardar otra vez.", "info", 8000);
    return false;
  },
};
window.FormGuard = FormGuard;
