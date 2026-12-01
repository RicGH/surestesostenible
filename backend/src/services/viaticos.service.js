const { query, queryOne, withTx } = require('../config/db');
const informeService = require('./viaticos-informe.service');

// Máximo de viáticos "abiertos" (en uso: pagado/en_proceso) que un colaborador
// puede tener a la vez. Al llegar al límite no puede crear más hasta cerrar alguno;
// en todos sus viáticos abiertos puede seguir subiendo comprobantes.
const LIMITE_VIATICOS_ABIERTOS = 3;

// Folio numérico secuencial: V-1, V-2, V-3, ... usando el id auto_increment
// de viaticos_solicitudes, que garantiza unicidad sin condiciones de carrera.
function folioDesdeId(id) {
  return `V-${id}`;
}

// Folio temporal usado al insertar; se reemplaza con folioDesdeId(insertId)
// inmediatamente después. Es único por si acaso.
function folioTemporal() {
  return `TMP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function sumarMontos(d) {
  return Number(d.monto_vuelos || 0)
    + Number(d.monto_hospedaje || 0)
    + Number(d.monto_alimentos || 0)
    + Number(d.monto_transporte || 0)
    + Number(d.monto_otros || 0);
}

async function getActivaDeColaborador(colaboradorId) {
  return queryOne(
    `SELECT id, folio, destino, estado, fecha_inicio, fecha_fin
     FROM viaticos_solicitudes
     WHERE colaborador_id = ?
       AND eliminado = 0
       AND estado IN ('pendiente','aprobado','pagado','en_proceso')
     ORDER BY
       CASE estado
         WHEN 'pagado' THEN 1
         WHEN 'en_proceso' THEN 1
         WHEN 'aprobado' THEN 2
         WHEN 'pendiente' THEN 3
         ELSE 4
       END ASC,
       created_at ASC
     LIMIT 1`,
    [colaboradorId]
  );
}

// Viáticos "abiertos" en uso (pagado/en_proceso) del colaborador, los que cuentan al límite.
async function getAbiertosDeColaborador(colaboradorId) {
  return query(
    `SELECT id, folio, destino, estado, created_at
     FROM viaticos_solicitudes
     WHERE colaborador_id = ? AND eliminado = 0 AND estado IN ('pagado','en_proceso')
     ORDER BY created_at ASC`,
    [colaboradorId]
  );
}

async function crearSolicitud(colaboradorId, data, justificantes = []) {
  const folio = folioTemporal();
  const monto_total = sumarMontos(data);
  // Se conserva justificante_path (primer archivo) por compatibilidad con registros
  // y rutas antiguas; el conjunto completo vive en viaticos_justificantes.
  const primero = justificantes[0]?.archivo || null;
  const result = await query(
    `INSERT INTO viaticos_solicitudes
     (folio, colaborador_id, destino, fecha_inicio, fecha_fin, motivo,
      autoriza_nombre, recibe_nombre, tipo_cuenta, clabe_bancaria, banco,
      monto_vuelos, monto_hospedaje, monto_alimentos, monto_transporte, monto_otros,
      monto_total, proyecto, cuenta, partida, objetivo_estrategico, resultado, donante, justificante_path, estado)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente')`,
    [
      folio, colaboradorId, data.destino, data.fecha_inicio, data.fecha_fin, data.motivo,
      data.autoriza_nombre || null, data.recibe_nombre || null,
      data.tipo_cuenta || 'cuenta', data.clabe_bancaria || null, data.banco || null,
      data.monto_vuelos || 0, data.monto_hospedaje || 0, data.monto_alimentos || 0,
      data.monto_transporte || 0, data.monto_otros || 0,
      monto_total,
      data.proyecto || null, data.cuenta || null, data.partida || null,
      data.objetivo_estrategico || null, data.resultado || null, data.donante || null, primero,
    ]
  );
  const solicitudId = result.insertId;
  const folioFinal = folioDesdeId(solicitudId);
  await query('UPDATE viaticos_solicitudes SET folio = ? WHERE id = ?', [folioFinal, solicitudId]);
  for (const j of justificantes) {
    await query(
      `INSERT INTO viaticos_justificantes (solicitud_id, archivo, nombre_original)
       VALUES (?, ?, ?)`,
      [solicitudId, j.archivo, j.nombre_original || null]
    );
  }
  return { id: solicitudId, folio: folioFinal };
}

async function agregarJustificantes(solicitudId, archivos) {
  for (const j of archivos) {
    await query(
      `INSERT INTO viaticos_justificantes (solicitud_id, archivo, nombre_original) VALUES (?, ?, ?)`,
      [solicitudId, j.archivo, j.nombre_original || null]
    );
  }
}

async function listarPorColaborador(colaboradorId, filtros = {}) {
  const where = ['colaborador_id = ?', 'eliminado = 0'];
  const params = [colaboradorId];
  if (filtros.estado) { where.push('estado = ?'); params.push(filtros.estado); }
  if (filtros.destino) { where.push('destino LIKE ?'); params.push(`%${filtros.destino}%`); }
  if (filtros.folio) { where.push('folio LIKE ?'); params.push(`%${filtros.folio}%`); }
  if (filtros.proyecto) { where.push('proyecto = ?'); params.push(filtros.proyecto); }
  if (filtros.cuenta) { where.push('cuenta = ?'); params.push(filtros.cuenta); }
  if (filtros.partida) { where.push('partida = ?'); params.push(filtros.partida); }
  if (filtros.desde) { where.push('fecha_inicio >= ?'); params.push(filtros.desde); }
  if (filtros.hasta) { where.push('fecha_fin <= ?'); params.push(filtros.hasta); }

  return query(
    `SELECT id, folio, destino, fecha_inicio, fecha_fin, motivo, monto_total, monto_gastado,
            proyecto, cuenta, partida, estado, motivo_rechazo, permite_edicion, cierre_solicitado_at, created_at
     FROM viaticos_solicitudes
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC
     LIMIT 200`,
    params
  );
}

// Estado de firma del oficio de comisión (Autoriza -> Recibe) para los listados
const FIRMA_OFICIO_COLS = `
            s.oficio_documento_id,
            (SELECT d.estado FROM documentos d WHERE d.id = s.oficio_documento_id) AS oficio_estado,
            (SELECT COUNT(*) FROM documento_firmantes f WHERE f.documento_id = s.oficio_documento_id) AS oficio_total_firmantes,
            (SELECT COUNT(*) FROM documento_firmantes f WHERE f.documento_id = s.oficio_documento_id AND f.estado = 'firmado') AS oficio_total_firmados,
            (SELECT CASE f.orden WHEN 1 THEN 'Autoriza' ELSE 'Recibe' END FROM documento_firmantes f
              WHERE f.documento_id = s.oficio_documento_id AND f.estado <> 'firmado'
              ORDER BY f.orden ASC LIMIT 1) AS oficio_falta`;

// Última actualización del viático: el registro mismo (edición, aprobación, cierre,
// solicitud de cierre...) y todo lo que cuelga de él: comprobantes, ajustes, informe,
// justificantes, abonos y firmas del oficio/informe.
const ULTIMA_ACTUALIZACION_SQL = `GREATEST(
              s.updated_at,
              COALESCE((SELECT MAX(g.created_at) FROM viaticos_gastos g WHERE g.solicitud_id = s.id), s.updated_at),
              COALESCE((SELECT MAX(a.updated_at) FROM viaticos_ajustes a WHERE a.solicitud_id = s.id), s.updated_at),
              COALESCE((SELECT i.updated_at FROM viaticos_informe i WHERE i.solicitud_id = s.id), s.updated_at),
              COALESCE((SELECT MAX(j.created_at) FROM viaticos_justificantes j WHERE j.solicitud_id = s.id), s.updated_at),
              COALESCE((SELECT MAX(p.created_at) FROM viaticos_pagos p WHERE p.solicitud_id = s.id), s.updated_at),
              COALESCE((SELECT d.updated_at FROM documentos d WHERE d.id = s.oficio_documento_id), s.updated_at)
            )`;
const ULTIMA_ACTUALIZACION_COL = `,
            ${ULTIMA_ACTUALIZACION_SQL} AS actualizado_at`;

async function listarPendientesAdmin() {
  return query(
    `SELECT s.id, s.folio, s.destino, s.fecha_inicio, s.fecha_fin, s.motivo, s.monto_total, s.monto_gastado,
            s.estado, s.created_at, u.nombre AS colaborador_nombre,${FIRMA_OFICIO_COLS}${ULTIMA_ACTUALIZACION_COL}, u.email AS colaborador_email
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     WHERE s.eliminado = 0 AND s.estado = 'pendiente'
     ORDER BY s.created_at ASC`
  );
}

async function listarActivosAdmin() {
  return query(
    `SELECT s.id, s.folio, s.destino, s.fecha_inicio, s.fecha_fin,
            s.monto_total, s.monto_gastado, s.estado, s.aprobado_at, s.created_at, s.cierre_solicitado_at,
            u.nombre AS colaborador_nombre,${FIRMA_OFICIO_COLS}${ULTIMA_ACTUALIZACION_COL}, u.email AS colaborador_email,
            (SELECT COUNT(*) FROM viaticos_gastos WHERE solicitud_id = s.id) AS gastos_count
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     WHERE s.eliminado = 0 AND s.estado IN ('aprobado','pagado','en_proceso')
     ORDER BY (s.cierre_solicitado_at IS NULL), s.cierre_solicitado_at ASC, s.aprobado_at DESC`
  );
}

async function listarCerradosAdmin() {
  return query(
    `SELECT s.id, s.folio, s.destino, s.fecha_inicio, s.fecha_fin,
            s.monto_total, s.monto_gastado, s.estado, s.created_at,
            u.nombre AS colaborador_nombre,${FIRMA_OFICIO_COLS}${ULTIMA_ACTUALIZACION_COL}
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     WHERE s.eliminado = 0 AND s.estado = 'cerrado'
     ORDER BY s.updated_at DESC LIMIT 100`
  );
}

async function listarRechazadosAdmin() {
  return query(
    `SELECT s.id, s.folio, s.destino, s.fecha_inicio, s.fecha_fin,
            s.monto_total, s.monto_gastado, s.estado, s.motivo_rechazo, s.permite_edicion, s.aprobado_at, s.created_at,
            u.nombre AS colaborador_nombre,${FIRMA_OFICIO_COLS}${ULTIMA_ACTUALIZACION_COL}, u.email AS colaborador_email
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     WHERE s.eliminado = 0 AND s.estado = 'rechazado'
     ORDER BY s.updated_at DESC LIMIT 200`
  );
}

async function listarTodosAdmin(filtros = {}) {
  const where = ['s.eliminado = 0'];
  const params = [];
  if (filtros.estado) { where.push('s.estado = ?'); params.push(filtros.estado); }
  if (filtros.q) {
    where.push('(s.folio LIKE ? OR s.destino LIKE ? OR u.nombre LIKE ?)');
    const like = `%${filtros.q}%`;
    params.push(like, like, like);
  }
  return query(
    `SELECT s.id, s.folio, s.destino, s.fecha_inicio, s.fecha_fin,
            s.monto_total, s.monto_gastado, s.estado, s.created_at, s.cierre_solicitado_at,
            u.nombre AS colaborador_nombre,${FIRMA_OFICIO_COLS}${ULTIMA_ACTUALIZACION_COL}, u.email AS colaborador_email
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     WHERE ${where.join(' AND ')}
     ORDER BY s.created_at DESC LIMIT 300`,
    params
  );
}

async function getById(id, colaboradorId = null, { incluirEliminados = false } = {}) {
  const cond = ['s.id = ?'];
  const params = [id];
  if (colaboradorId) { cond.push('s.colaborador_id = ?'); params.push(colaboradorId); }
  if (!incluirEliminados) cond.push('s.eliminado = 0');
  const where = `WHERE ${cond.join(' AND ')}`;
  const solicitud = await queryOne(
    `SELECT s.*, u.nombre AS colaborador_nombre,
            COALESCE(s.clabe_bancaria, u.clabe_bancaria) AS clabe_bancaria,
            COALESCE(s.banco, u.banco) AS banco
     FROM viaticos_solicitudes s
     JOIN users u ON u.id = s.colaborador_id
     ${where}`,
    params
  );
  if (!solicitud) return null;
  const [gastos, pago, ajustes, justificantes, informe] = await Promise.all([
    query(
      'SELECT id, archivo, archivo_nombre_original, xml_path, xml_nombre_original, folio_fiscal, monto, categoria, rfc_emisor, razon_social, nombre_emisor, fecha, concepto, created_at FROM viaticos_gastos WHERE solicitud_id = ? ORDER BY fecha DESC',
      [id]
    ),
    queryOne(
      'SELECT id, monto, fecha_pago, referencia, metodo_pago, comprobante_path FROM viaticos_pagos WHERE solicitud_id = ? AND ajuste_id IS NULL ORDER BY id ASC LIMIT 1',
      [id]
    ),
    query(
      `SELECT id, motivo, monto_total, monto_vuelos, monto_hospedaje, monto_alimentos,
              monto_transporte, monto_otros, estado, motivo_rechazo, created_at
       FROM viaticos_ajustes WHERE solicitud_id = ? AND eliminado = 0 ORDER BY created_at DESC`,
      [id]
    ),
    query(
      `SELECT id, archivo, nombre_original, created_at
       FROM viaticos_justificantes WHERE solicitud_id = ? ORDER BY id ASC`,
      [id]
    ),
    informeService.obtener(id),
  ]);
  // Fallback: solicitudes antiguas que solo tienen justificante_path (sin filas en la tabla).
  let listaJustificantes = justificantes;
  if (!listaJustificantes.length && solicitud.justificante_path) {
    listaJustificantes = [{ id: null, archivo: solicitud.justificante_path, nombre_original: null, legacy: true }];
  }
  // Lo que realmente se le depositó al colaborador: el pago de la solicitud más los
  // ajustes pagados. Puede diferir de monto_total si el importe se editó después del
  // depósito. Sin pago registrado (viáticos antiguos) se usa monto_total.
  const monto_depositado = pago
    ? Number(pago.monto || 0) + ajustes.filter((a) => a.estado === 'pagado').reduce((t, a) => t + Number(a.monto_total || 0), 0)
    : Number(solicitud.monto_total || 0);
  return { ...solicitud, gastos, pago, ajustes, justificantes: listaJustificantes, informe, monto_depositado };
}

async function actualizarSharepoint(id, url) {
  await query('UPDATE viaticos_solicitudes SET sharepoint_url = ? WHERE id = ?', [url, id]);
}

async function aprobar(id, adminId) {
  await query(
    `UPDATE viaticos_solicitudes
     SET estado = 'aprobado', aprobado_por = ?, aprobado_at = NOW(), motivo_rechazo = NULL
     WHERE id = ? AND estado IN ('pendiente','en_proceso')`,
    [adminId, id]
  );
}

async function rechazar(id, adminId, motivo, permiteEdicion) {
  await query(
    `UPDATE viaticos_solicitudes
     SET estado = 'rechazado', aprobado_por = ?, aprobado_at = NOW(),
         motivo_rechazo = ?, permite_edicion = ?
     WHERE id = ? AND estado IN ('pendiente','en_proceso')`,
    [adminId, motivo, permiteEdicion ? 1 : 0, id]
  );
}

async function editarSolicitud(id, colaboradorId, data) {
  const monto_total = sumarMontos(data);
  await query(
    `UPDATE viaticos_solicitudes
     SET destino = ?, fecha_inicio = ?, fecha_fin = ?, motivo = ?,
         autoriza_nombre = ?, recibe_nombre = ?, tipo_cuenta = ?, clabe_bancaria = ?, banco = ?,
         monto_vuelos = ?, monto_hospedaje = ?, monto_alimentos = ?,
         monto_transporte = ?, monto_otros = ?, monto_total = ?,
         proyecto = ?, cuenta = ?, partida = ?, objetivo_estrategico = ?, resultado = ?, donante = ?,
         estado = 'pendiente', motivo_rechazo = NULL, permite_edicion = 0
     WHERE id = ? AND colaborador_id = ? AND eliminado = 0
       AND ((estado = 'rechazado' AND permite_edicion = 1) OR estado = 'pendiente')`,
    [
      data.destino, data.fecha_inicio, data.fecha_fin, data.motivo,
      data.autoriza_nombre || null, data.recibe_nombre || null,
      data.tipo_cuenta || 'cuenta', data.clabe_bancaria || null, data.banco || null,
      data.monto_vuelos || 0, data.monto_hospedaje || 0, data.monto_alimentos || 0,
      data.monto_transporte || 0, data.monto_otros || 0, monto_total,
      data.proyecto || null, data.cuenta || null, data.partida || null,
      data.objetivo_estrategico || null, data.resultado || null, data.donante || null,
      id, colaboradorId,
    ]
  );
}

async function editarSolicitudAdmin(id, data) {
  const monto_total = sumarMontos(data);
  await query(
    `UPDATE viaticos_solicitudes
     SET destino = ?, fecha_inicio = ?, fecha_fin = ?, motivo = ?,
         autoriza_nombre = ?, recibe_nombre = ?, tipo_cuenta = ?, clabe_bancaria = ?, banco = ?,
         monto_vuelos = ?, monto_hospedaje = ?, monto_alimentos = ?,
         monto_transporte = ?, monto_otros = ?, monto_total = ?,
         proyecto = ?, cuenta = ?, partida = ?, objetivo_estrategico = ?, resultado = ?, donante = ?
     WHERE id = ? AND eliminado = 0`,
    [
      data.destino, data.fecha_inicio, data.fecha_fin, data.motivo,
      data.autoriza_nombre || null, data.recibe_nombre || null,
      data.tipo_cuenta || 'cuenta', data.clabe_bancaria || null, data.banco || null,
      data.monto_vuelos || 0, data.monto_hospedaje || 0, data.monto_alimentos || 0,
      data.monto_transporte || 0, data.monto_otros || 0, monto_total,
      data.proyecto || null, data.cuenta || null, data.partida || null,
      data.objetivo_estrategico || null, data.resultado || null, data.donante || null,
      id,
    ]
  );
}

async function cerrarViaje(id, adminId) {
  const sol = await queryOne(
    'SELECT id, folio, estado FROM viaticos_solicitudes WHERE id = ? AND eliminado = 0',
    [id]
  );
  if (!sol) throw new Error('Viático no encontrado');

  const cerrables = ['aprobado', 'pagado', 'en_proceso'];
  if (!cerrables.includes(sol.estado)) {
    throw new Error(
      `No se puede cerrar el viático ${sol.folio} porque está en estado "${sol.estado}". ` +
      `Solo se pueden cerrar viáticos en estado: ${cerrables.join(', ')}.`
    );
  }

  const result = await query(
    `UPDATE viaticos_solicitudes
     SET estado = 'cerrado', aprobado_por = ?
     WHERE id = ?`,
    [adminId, id]
  );
  if (!result.affectedRows) {
    throw new Error('No se actualizó el viático en la base de datos');
  }
  console.log(`[cerrarViaje] viático ${sol.folio} (id=${id}) cerrado por admin ${adminId} (estado anterior: ${sol.estado})`);
}

// El colaborador avisa que su viático ya puede cerrarse. No cambia el estado:
// solo deja marca para que administración lo cierre.
async function solicitarCierre(id, userId) {
  const result = await query(
    `UPDATE viaticos_solicitudes
     SET cierre_solicitado_at = NOW(), cierre_solicitado_por = ?
     WHERE id = ? AND eliminado = 0 AND estado IN ('aprobado','pagado','en_proceso')
       AND cierre_solicitado_at IS NULL`,
    [userId, id]
  );
  return result.affectedRows > 0;
}

async function agregarGasto(solicitudId, colaboradorId, data, archivo, xmlPath = null, nombres = {}) {
  return withTx(async (conn) => {
    const sql = colaboradorId
      ? "SELECT id, colaborador_id, estado, monto_total, monto_gastado, created_at FROM viaticos_solicitudes WHERE id = ? AND colaborador_id = ? AND eliminado = 0 FOR UPDATE"
      : "SELECT id, colaborador_id, estado, monto_total, monto_gastado, created_at FROM viaticos_solicitudes WHERE id = ? AND eliminado = 0 FOR UPDATE";
    const params = colaboradorId ? [solicitudId, colaboradorId] : [solicitudId];
    const [solRows] = await conn.execute(sql, params);
    if (!solRows.length) throw new Error('Solicitud no encontrada');
    const sol = solRows[0];
    if (!['pagado', 'en_proceso'].includes(sol.estado)) {
      throw new Error('Solo puedes subir comprobantes a un viático ya pagado');
    }

    const disponible = Number(sol.monto_total) - Number(sol.monto_gastado);
    const monto = Number(data.monto);
    if (monto > disponible + 0.001) {
      const e = new Error(
        `El monto excede el saldo disponible ($${disponible.toFixed(2)}). Solicita un ajuste si necesitas más presupuesto.`
      );
      e.code = 'SALDO_INSUFICIENTE';
      throw e;
    }

    const [ins] = await conn.execute(
      `INSERT INTO viaticos_gastos
       (solicitud_id, archivo, archivo_nombre_original, xml_path, xml_nombre_original, folio_fiscal, monto, categoria, rfc_emisor, razon_social, nombre_emisor, fecha, concepto)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [solicitudId, archivo, nombres.archivo || null, xmlPath, nombres.xml || null, data.folio_fiscal || null, monto, data.categoria || null, data.rfc_emisor || null, data.razon_social || null, data.nombre_emisor || null, data.fecha, data.concepto || null]
    );

    await conn.execute(
      `UPDATE viaticos_solicitudes
       SET monto_gastado = COALESCE((SELECT SUM(monto) FROM viaticos_gastos WHERE solicitud_id = ?), 0),
           estado = CASE WHEN estado = 'pagado' THEN 'en_proceso' ELSE estado END
       WHERE id = ?`,
      [solicitudId, solicitudId]
    );

    return ins.insertId;
  });
}

// Bloquea el viático y el comprobante para editarlo o eliminarlo. Mismas reglas
// que al subir: solo viáticos pagados/en proceso y, si es colaborador, suyos.
async function bloquearGasto(conn, solicitudId, gastoId, colaboradorId) {
  const sql = colaboradorId
    ? 'SELECT id, estado, monto_total, monto_gastado FROM viaticos_solicitudes WHERE id = ? AND colaborador_id = ? AND eliminado = 0 FOR UPDATE'
    : 'SELECT id, estado, monto_total, monto_gastado FROM viaticos_solicitudes WHERE id = ? AND eliminado = 0 FOR UPDATE';
  const [solRows] = await conn.execute(sql, colaboradorId ? [solicitudId, colaboradorId] : [solicitudId]);
  if (!solRows.length) throw Object.assign(new Error('Solicitud no encontrada'), { code: 'NO_ENCONTRADO' });
  const sol = solRows[0];
  if (!['pagado', 'en_proceso'].includes(sol.estado)) {
    throw Object.assign(new Error('Solo se pueden modificar comprobantes de un viático pagado o en proceso'), { code: 'ESTADO' });
  }
  const [gRows] = await conn.execute(
    'SELECT id, monto, archivo, xml_path FROM viaticos_gastos WHERE id = ? AND solicitud_id = ? FOR UPDATE',
    [gastoId, solicitudId]
  );
  if (!gRows.length) throw Object.assign(new Error('Comprobante no encontrado'), { code: 'NO_ENCONTRADO' });
  return { sol, gasto: gRows[0] };
}

async function recalcularGastado(conn, solicitudId) {
  await conn.execute(
    `UPDATE viaticos_solicitudes
     SET monto_gastado = COALESCE((SELECT SUM(monto) FROM viaticos_gastos WHERE solicitud_id = ?), 0)
     WHERE id = ?`,
    [solicitudId, solicitudId]
  );
}

/**
 * Edita los datos de un comprobante y, opcionalmente, reemplaza su archivo y/o XML.
 * `nuevos` = { archivo, xml, nombres: { archivo, xml } } (rutas relativas o null).
 * Devuelve las rutas de los archivos reemplazados, para borrarlos del disco.
 */
async function editarGasto(solicitudId, gastoId, colaboradorId, data, nuevos = {}) {
  return withTx(async (conn) => {
    const { sol, gasto } = await bloquearGasto(conn, solicitudId, gastoId, colaboradorId);

    // El saldo disponible incluye lo que ya ocupaba este mismo comprobante
    const disponible = Number(sol.monto_total) - Number(sol.monto_gastado) + Number(gasto.monto);
    const monto = Number(data.monto);
    if (monto > disponible + 0.001) {
      throw Object.assign(
        new Error(`El monto excede el saldo disponible ($${disponible.toFixed(2)}). Solicita un ajuste si necesitas más presupuesto.`),
        { code: 'SALDO_INSUFICIENTE' }
      );
    }

    const sets = [
      'monto = ?', 'fecha = ?', 'categoria = ?', 'folio_fiscal = ?',
      'rfc_emisor = ?', 'razon_social = ?', 'nombre_emisor = ?', 'concepto = ?',
    ];
    const params = [
      monto, data.fecha, data.categoria || null, data.folio_fiscal || null,
      data.rfc_emisor || null, data.razon_social || null, data.nombre_emisor || null, data.concepto || null,
    ];
    const reemplazados = [];
    if (nuevos.archivo) {
      sets.push('archivo = ?', 'archivo_nombre_original = ?');
      params.push(nuevos.archivo, nuevos.nombres?.archivo || null);
      if (gasto.archivo) reemplazados.push(gasto.archivo);
    }
    if (nuevos.xml) {
      sets.push('xml_path = ?', 'xml_nombre_original = ?');
      params.push(nuevos.xml, nuevos.nombres?.xml || null);
      if (gasto.xml_path) reemplazados.push(gasto.xml_path);
    }
    await conn.execute(`UPDATE viaticos_gastos SET ${sets.join(', ')} WHERE id = ?`, [...params, gastoId]);
    await recalcularGastado(conn, solicitudId);
    return reemplazados;
  });
}

/** Elimina un comprobante; devuelve las rutas de sus archivos para borrarlos del disco. */
async function eliminarGasto(solicitudId, gastoId, colaboradorId) {
  return withTx(async (conn) => {
    const { gasto } = await bloquearGasto(conn, solicitudId, gastoId, colaboradorId);
    await conn.execute('DELETE FROM viaticos_gastos WHERE id = ?', [gastoId]);
    await recalcularGastado(conn, solicitudId);
    return [gasto.archivo, gasto.xml_path].filter(Boolean);
  });
}

async function eliminarLogico(id, userId) {
  const result = await query(
    'UPDATE viaticos_solicitudes SET eliminado = 1, eliminado_at = NOW(), eliminado_por = ? WHERE id = ? AND eliminado = 0',
    [userId, id]
  );
  return result.affectedRows > 0;
}

// El borrado físico arrastra gastos, ajustes, pagos y justificantes por las
// llaves foráneas ON DELETE CASCADE; los archivos en disco se limpian aparte.
async function eliminarFisico(id) {
  const result = await query('DELETE FROM viaticos_solicitudes WHERE id = ?', [id]);
  return result.affectedRows > 0;
}

// Rutas (relativas a UPLOAD_ROOT) de todos los archivos que cuelgan del viático.
async function getArchivos(id) {
  const [gastos, justificantes, pagos, sol] = await Promise.all([
    query('SELECT archivo, xml_path FROM viaticos_gastos WHERE solicitud_id = ?', [id]),
    query('SELECT archivo FROM viaticos_justificantes WHERE solicitud_id = ?', [id]),
    query('SELECT comprobante_path FROM viaticos_pagos WHERE solicitud_id = ?', [id]),
    queryOne('SELECT justificante_path FROM viaticos_solicitudes WHERE id = ?', [id]),
  ]);
  return [
    ...gastos.flatMap((g) => [g.archivo, g.xml_path]),
    ...justificantes.map((j) => j.archivo),
    ...pagos.map((p) => p.comprobante_path),
    sol?.justificante_path,
  ].filter(Boolean);
}

async function duplicar(id, colaboradorId) {
  const orig = await queryOne(
    'SELECT * FROM viaticos_solicitudes WHERE id = ? AND colaborador_id = ? AND eliminado = 0',
    [id, colaboradorId]
  );
  if (!orig) throw new Error('Solicitud no encontrada');
  return crearSolicitud(colaboradorId, {
    destino: orig.destino,
    fecha_inicio: orig.fecha_inicio,
    fecha_fin: orig.fecha_fin,
    motivo: orig.motivo,
    autoriza_nombre: orig.autoriza_nombre,
    recibe_nombre: orig.recibe_nombre,
    tipo_cuenta: orig.tipo_cuenta,
    clabe_bancaria: orig.clabe_bancaria,
    banco: orig.banco,
    monto_vuelos: orig.monto_vuelos,
    monto_hospedaje: orig.monto_hospedaje,
    monto_alimentos: orig.monto_alimentos,
    monto_transporte: orig.monto_transporte,
    monto_otros: orig.monto_otros,
    proyecto: orig.proyecto,
    cuenta: orig.cuenta,
    partida: orig.partida,
    objetivo_estrategico: orig.objetivo_estrategico,
    resultado: orig.resultado,
    donante: orig.donante,
  });
}

module.exports = {
  ULTIMA_ACTUALIZACION_SQL,
  crearSolicitud, listarPorColaborador, listarPendientesAdmin,
  listarActivosAdmin, listarCerradosAdmin, listarRechazadosAdmin, listarTodosAdmin,
  getById, actualizarSharepoint,
  aprobar, rechazar, editarSolicitud, editarSolicitudAdmin, cerrarViaje, solicitarCierre, agregarGasto, editarGasto, eliminarGasto, agregarJustificantes, duplicar,
  eliminarLogico, eliminarFisico, getArchivos,
  getActivaDeColaborador, getAbiertosDeColaborador,
  LIMITE_VIATICOS_ABIERTOS,
};
