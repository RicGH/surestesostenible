const { z } = require('zod');
const path = require('path');
const fs = require('fs');
const { HttpError } = require('../middleware/error');
const service = require('../services/viaticos.service');
const oficioService = require('../services/viaticos-oficio.service');
const oficioFirmaService = require('../services/viaticos-oficio-firma.service');
const pagosService = require('../services/viaticos-pagos.service');
const notifService = require('../services/notificaciones.service');
const informeService = require('../services/viaticos-informe.service');
const informeDocService = require('../services/viaticos-informe-doc.service');
const { parseCfdi } = require('../utils/cfdi-parser');
const { UPLOAD_ROOT, nombreOriginal } = require('../config/upload');

const solicitudSchema = z.object({
  destino: z.string().min(2).max(160),
  fecha_inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fecha_fin: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  motivo: z.string().min(5),
  autoriza_nombre: z.string().max(160).optional(),
  recibe_nombre: z.string().max(160).optional(),
  tipo_cuenta: z.enum(['cuenta', 'tarjeta']).optional().default('cuenta'),
  clabe_bancaria: z.string().max(40).optional(),
  banco: z.string().max(120).optional(),
  monto_vuelos: z.coerce.number().nonnegative().default(0),
  monto_hospedaje: z.coerce.number().nonnegative().default(0),
  monto_alimentos: z.coerce.number().nonnegative().default(0),
  monto_transporte: z.coerce.number().nonnegative().default(0),
  monto_otros: z.coerce.number().nonnegative().default(0),
  proyecto: z.string().max(80).optional(),
  cuenta: z.string().max(80).optional(),
  partida: z.string().max(80).optional(),
  objetivo_estrategico: z.string().max(160).optional(),
  resultado: z.string().max(160).optional(),
  donante: z.string().max(160).optional(),
  colaborador_id: z.coerce.number().int().positive().optional(),
});

async function resolverColaboradorId(req, source) {
  if (req.user.rol === 'colaborador') return req.user.sub;
  const id = Number(source?.colaborador_id);
  if (!id) throw new HttpError(400, 'Selecciona el colaborador para esta acción.');
  const u = await require('../services/users.service').findById(id);
  if (!u || u.rol !== 'colaborador') throw new HttpError(400, 'El usuario seleccionado no es un colaborador válido.');
  return id;
}

async function crear(req, res) {
  const data = solicitudSchema.parse(req.body);
  const colaboradorId = await resolverColaboradorId(req, data);
  const { colaborador_id: _ignore, ...payload } = data;
  if (req.user.rol === 'colaborador') {
    const abiertos = await service.getAbiertosDeColaborador(colaboradorId);
    const limite = service.LIMITE_VIATICOS_ABIERTOS;
    if (abiertos.length >= limite) {
      for (const f of req.files || []) fs.promises.unlink(f.path).catch(() => {});
      throw new HttpError(
        409,
        `Ya tienes ${abiertos.length} viáticos abiertos (máximo ${limite}). Cierra alguno para poder crear uno nuevo.`
      );
    }
  }
  const justificantes = (req.files || []).map((f) => ({
    archivo: `justificantes/${f.filename}`,
    nombre_original: nombreOriginal(f),
  }));
  const result = await service.crearSolicitud(colaboradorId, payload, justificantes);
  await notifService.crearParaRol('admin', {
    tipo: 'viaticos_nueva',
    titulo: 'Nueva solicitud de viáticos',
    mensaje: `Folio ${result.folio} pendiente de aprobación`,
    url: `/admin/viaticos`,
  });
  if (req.user.rol === 'admin') {
    await notifService.crear(colaboradorId, {
      tipo: 'viaticos_creada_por_admin',
      titulo: 'Se creó una solicitud a tu nombre',
      mensaje: `Admin creó la solicitud ${result.folio} a tu nombre.`,
      url: `/viaticos/${result.id}`,
    });
  }
  res.status(201).json(result);
}

async function puedoCrear(req, res) {
  const limite = service.LIMITE_VIATICOS_ABIERTOS;
  let colaboradorId;
  try { colaboradorId = await resolverColaboradorId(req, req.query); }
  catch { return res.json({ puede: true, activa: null, abiertos: [], enUso: 0, limite }); }
  const [activa, abiertos] = await Promise.all([
    service.getActivaDeColaborador(colaboradorId),
    service.getAbiertosDeColaborador(colaboradorId),
  ]);
  res.json({
    // Con el límite de viáticos abiertos alcanzado, el colaborador no puede crear más.
    puede: req.user.rol !== 'colaborador' || abiertos.length < limite,
    activa: activa || null,
    abiertos,
    enUso: abiertos.length,
    limite,
  });
}

async function listarMios(req, res) {
  const colaboradorId = await resolverColaboradorId(req, req.query);
  const data = await service.listarPorColaborador(colaboradorId, req.query);
  res.json({ data });
}

async function listarPendientes(req, res) {
  const data = await service.listarPendientesAdmin();
  res.json({ data });
}

async function listarActivos(req, res) {
  res.json({ data: await service.listarActivosAdmin() });
}

async function listarCerrados(req, res) {
  res.json({ data: await service.listarCerradosAdmin() });
}

async function listarRechazados(req, res) {
  res.json({ data: await service.listarRechazadosAdmin() });
}

async function listarTodos(req, res) {
  res.json({ data: await service.listarTodosAdmin(req.query) });
}

async function detalle(req, res) {
  const id = Number(req.params.id);
  const restringir = req.user.rol === 'colaborador' ? req.user.sub : null;
  const sol = await service.getById(id, restringir);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  res.json(sol);
}

const sharepointSchema = z.object({
  sharepoint_url: z.string().trim().max(1000).refine(
    (v) => v === '' || /^https?:\/\/\S+$/i.test(v),
    'El enlace debe empezar con http:// o https://'
  ),
});

async function guardarSharepoint(req, res) {
  const id = Number(req.params.id);
  const { sharepoint_url } = sharepointSchema.parse(req.body);
  const restringir = req.user.rol === 'colaborador' ? req.user.sub : null;
  const sol = await service.getById(id, restringir);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  await service.actualizarSharepoint(id, sharepoint_url || null);
  res.json({ ok: true, sharepoint_url: sharepoint_url || null });
}

async function aprobar(req, res) {
  const id = Number(req.params.id);
  await service.aprobar(id, req.user.sub);
  const sol = await service.getById(id);
  if (sol) {
    await notifService.crear(sol.colaborador_id, {
      tipo: 'viaticos_aprobado',
      titulo: 'Solicitud aprobada',
      mensaje: `Tu solicitud ${sol.folio} fue aprobada por el supervisor. En espera de pago por finanzas.`,
      url: `/viaticos/${id}`,
    });
    await notifService.crearParaRol('finanzas', {
      tipo: 'viaticos_por_pagar',
      titulo: 'Viático por pagar',
      mensaje: `${sol.folio} · ${sol.colaborador_nombre} · $${Number(sol.monto_total).toFixed(2)}`,
      url: '/finanzas/viaticos',
    });
  }
  res.json({ ok: true });
}

async function listarPorPagar(req, res) {
  res.json({ data: await pagosService.listarPorPagar() });
}

async function listarPagosHistorial(req, res) {
  res.json({ data: await pagosService.listarHistorial() });
}

async function pagarSolicitud(req, res) {
  const id = Number(req.params.id);
  const { referencia, metodo_pago } = z.object({
    referencia: z.string().max(80).optional(),
    metodo_pago: z.enum(['tarjeta', 'transferencia']),
  }).parse(req.body);
  const comprobante = req.file ? `comprobantes/${req.file.filename}` : null;
  await pagosService.pagarSolicitud(id, req.user.sub, comprobante, referencia, metodo_pago);
  const sol = await service.getById(id);
  if (sol) {
    await notifService.crear(sol.colaborador_id, {
      tipo: 'viaticos_pagado',
      titulo: 'Viáticos abonados',
      mensaje: `Recibiste el abono de tu viático ${sol.folio}. Ya puedes registrar tus comprobantes.`,
      url: `/viaticos/${id}`,
    });
  }
  res.json({ ok: true });
}

async function descargarComprobantePago(req, res) {
  const id = Number(req.params.id);
  const pago = await pagosService.getPagoSolicitud(id);
  if (!pago || !pago.comprobante_path) throw new HttpError(404, 'Sin comprobante');
  const sol = await service.getById(id);
  if (req.user.rol === 'colaborador' && sol.colaborador_id !== req.user.sub) {
    throw new HttpError(403, 'Sin acceso');
  }
  res.sendFile(path.join(UPLOAD_ROOT, pago.comprobante_path));
}

async function descargarJustificante(req, res) {
  const id = Number(req.params.id);
  const restringir = req.user.rol === 'colaborador' ? req.user.sub : null;
  const sol = await service.getById(id, restringir);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  if (!sol.justificante_path) throw new HttpError(404, 'Sin justificante');
  res.sendFile(path.join(UPLOAD_ROOT, sol.justificante_path));
}

async function descargarOficio(req, res) {
  const id = Number(req.params.id);
  if (req.user.rol === 'colaborador') {
    const sol = await service.getById(id, req.user.sub);
    if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  }
  const { pdf, folio } = await oficioService.generarPdf(id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="oficio-${folio}.pdf"`);
  res.send(pdf);
}

// --- Firma de los documentos del viático: oficio + informe de comisión (Autoriza → Recibe) ---
async function estadoFirmaOficio(req, res) {
  res.json(await oficioFirmaService.estado(Number(req.params.id)));
}

async function enviarFirmaOficio(req, res) {
  const body = z.object({
    autoriza_email: z.string().max(200).optional(),
    recibe_email: z.string().max(200).optional(),
  }).parse(req.body || {});
  res.json(await oficioFirmaService.enviar(Number(req.params.id), body, req.user.sub));
}

async function descargarOficioFirmado(req, res) {
  const id = Number(req.params.id);
  if (req.user.rol === 'colaborador') {
    const sol = await service.getById(id, req.user.sub);
    if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  }
  const { pdf, folio, firmado } = await oficioFirmaService.pdfFirmado(id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="documentos-${folio}${firmado ? '-firmados' : ''}.pdf"`);
  res.send(pdf);
}

async function descargarJustificanteItem(req, res) {
  const id = Number(req.params.id);
  const jid = Number(req.params.jid);
  const restringir = req.user.rol === 'colaborador' ? req.user.sub : null;
  const sol = await service.getById(id, restringir);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  const item = (sol.justificantes || []).find((j) => j.id === jid);
  if (!item) throw new HttpError(404, 'Justificante no encontrado');
  res.sendFile(path.join(UPLOAD_ROOT, item.archivo));
}

async function descargarGasto(req, res) {
  const id = Number(req.params.id);
  const gastoId = Number(req.params.gastoId);
  const sol = await service.getById(id);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  if (req.user.rol === 'colaborador' && sol.colaborador_id !== req.user.sub) {
    throw new HttpError(403, 'Sin acceso');
  }
  const gasto = (sol.gastos || []).find((g) => g.id === gastoId);
  if (!gasto || !gasto.archivo) throw new HttpError(404, 'Comprobante no encontrado');
  res.sendFile(path.join(UPLOAD_ROOT, gasto.archivo));
}

async function descargarGastoXml(req, res) {
  const id = Number(req.params.id);
  const gastoId = Number(req.params.gastoId);
  const sol = await service.getById(id);
  if (!sol) throw new HttpError(404, 'Solicitud no encontrada');
  if (req.user.rol === 'colaborador' && sol.colaborador_id !== req.user.sub) {
    throw new HttpError(403, 'Sin acceso');
  }
  const gasto = (sol.gastos || []).find((g) => g.id === gastoId);
  if (!gasto || !gasto.xml_path) throw new HttpError(404, 'XML no encontrado');
  res.sendFile(path.join(UPLOAD_ROOT, gasto.xml_path));
}

async function rechazar(req, res) {
  const id = Number(req.params.id);
  const schema = z.object({
    motivo: z.string().min(3),
    permite_edicion: z.boolean().optional().default(false),
  });
  const { motivo, permite_edicion } = schema.parse(req.body);
  await service.rechazar(id, req.user.sub, motivo, permite_edicion);
  const sol = await service.getById(id);
  if (sol) {
    await notifService.crear(sol.colaborador_id, {
      tipo: 'viaticos_rechazado',
      titulo: 'Solicitud rechazada',
      mensaje: `Tu solicitud ${sol.folio}: ${motivo}`,
      url: `/viaticos/${id}`,
    });
  }
  res.json({ ok: true });
}

async function editar(req, res) {
  const id = Number(req.params.id);
  const data = solicitudSchema.parse(req.body);
  if (req.user.rol === 'admin') {
    await service.editarSolicitudAdmin(id, data);
  } else {
    await service.editarSolicitud(id, req.user.sub, data);
    const sol = await service.getById(id);
    if (sol) {
      await notifService.crearParaRol('admin', {
        tipo: 'viaticos_corregido',
        titulo: 'Solicitud corregida y reenviada',
        mensaje: `${sol.colaborador_nombre} corrigió la solicitud ${sol.folio}. Vuelve a estar pendiente de aprobación.`,
        url: '/admin/viaticos',
      });
    }
  }
  res.json({ ok: true });
}

async function duplicar(req, res) {
  const id = Number(req.params.id);
  let colaboradorId = req.user.sub;
  if (req.user.rol === 'admin') {
    const orig = await service.getById(id);
    if (!orig) throw new HttpError(404, 'Solicitud no encontrada');
    colaboradorId = orig.colaborador_id;
  }
  const result = await service.duplicar(id, colaboradorId);
  res.status(201).json(result);
}

// Monto obligatorio (>= 0) que captura administración/finanzas al cerrar
const montoRequerido = (etiqueta) => z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
  z.number({ required_error: `Captura ${etiqueta}`, invalid_type_error: `${etiqueta} debe ser un número` })
    .nonnegative(`${etiqueta} no puede ser negativo`),
);

const cierreSchema = z.object({
  ret_isr: montoRequerido('la retención de ISR'),
  monto_total: montoRequerido('el monto total'),
  autoriza_email: z.string().max(200).optional(),
  recibe_email: z.string().max(200).optional(),
});

const ESTADOS_CERRABLES = ['aprobado', 'pagado', 'en_proceso'];

/**
 * Cierre del viático (administración o finanzas):
 *  1. Se capturan Ret ISR y Monto total del informe de comisión.
 *  2. Se cierra el viático.
 *  3. Se envían a firma, en un solo enlace, el oficio de comisión y el informe
 *     de comisión con gastos y bitácoras (Autoriza → Recibe).
 * Si el envío falla (p. ej. el correo) el viático queda cerrado y se puede
 * reenviar desde "Documentos de viáticos".
 */
async function cerrar(req, res) {
  const id = Number(req.params.id);
  const body = cierreSchema.parse(req.body || {});

  const sol = await service.getById(id);
  if (!sol) throw new HttpError(404, 'Viático no encontrado');
  if (!ESTADOS_CERRABLES.includes(sol.estado)) {
    throw new HttpError(400, `No se puede cerrar el viático ${sol.folio} porque está en estado "${sol.estado}".`);
  }

  // Validar los firmantes antes de cerrar, para no dejar el viático cerrado sin poder firmarse
  const firma = await oficioFirmaService.estado(id);
  const yaFirmado = firma.documento?.estado === 'firmado';
  if (!yaFirmado) {
    if (!sol.autoriza_nombre) {
      throw new HttpError(400, 'El viático no tiene asignado quién autoriza. Edítalo y elige "Autorizado por" antes de cerrarlo.');
    }
    body.autoriza_email = String(body.autoriza_email || firma.sugeridos.autoriza.email || '').trim();
    body.recibe_email = String(body.recibe_email || firma.sugeridos.recibe.email || '').trim();
    if (!oficioFirmaService.EMAIL_RE.test(body.autoriza_email)) {
      throw new HttpError(400, `Captura un correo válido para quien autoriza (${firma.sugeridos.autoriza.nombre})`);
    }
    if (!oficioFirmaService.EMAIL_RE.test(body.recibe_email)) {
      throw new HttpError(400, `Captura un correo válido para quien recibe (${firma.sugeridos.recibe.nombre})`);
    }
  }

  await informeService.guardar(id, { ret_isr: body.ret_isr, monto_total: body.monto_total }, req.user.sub, { esAdmin: true });
  try {
    await service.cerrarViaje(id, req.user.sub);
  } catch (e) {
    throw new HttpError(400, e.message);
  }

  const quien = req.user.rol === 'finanzas' ? 'finanzas' : 'el administrador';
  await notifService.crear(sol.colaborador_id, {
    tipo: 'viaticos_cerrado',
    titulo: 'Viaje cerrado',
    mensaje: `Tu viático ${sol.folio} fue cerrado por ${quien}.`,
    url: `/viaticos/${id}`,
  });

  let resultadoFirma;
  if (yaFirmado) {
    resultadoFirma = { enviado: false, motivo: 'Los documentos de este viático ya estaban firmados.' };
  } else {
    try {
      const estadoFirma = await oficioFirmaService.enviar(
        id, { autoriza_email: body.autoriza_email, recibe_email: body.recibe_email }, req.user.sub,
      );
      // Si solo falló el correo, el envío queda listo y el enlace se copia desde "Documentos de viáticos"
      resultadoFirma = {
        enviado: true,
        autoriza: estadoFirma.sugeridos.autoriza.nombre,
        correo_error: estadoFirma.correo_error || null,
      };
    } catch (e) {
      console.error(`[cerrar] viático ${sol.folio}: no se pudieron enviar los documentos a firma:`, e.message);
      resultadoFirma = { enviado: false, error: e.message };
    }
  }
  res.json({ ok: true, firma: resultadoFirma });
}

/**
 * El colaborador avisa que su viático ya puede cerrarse. El viático NO se
 * cierra: se marca en el listado de administración y se notifica (campana y
 * correo) a administración, que es quien lo cierra.
 */
async function solicitarCierre(req, res) {
  const id = Number(req.params.id);
  const restringir = req.user.rol === 'colaborador' ? req.user.sub : null;
  const sol = await service.getById(id, restringir);
  if (!sol) throw new HttpError(404, 'Viático no encontrado');
  if (!ESTADOS_CERRABLES.includes(sol.estado)) {
    throw new HttpError(400, `No se puede solicitar el cierre del viático ${sol.folio} porque está en estado "${sol.estado}".`);
  }
  if (sol.cierre_solicitado_at) {
    return res.json({ ok: true, ya_solicitado: true, cierre_solicitado_at: sol.cierre_solicitado_at });
  }

  await service.solicitarCierre(id, req.user.sub);
  const comprobado = Number(sol.monto_gastado || 0).toFixed(2);
  const total = Number(sol.monto_total || 0).toFixed(2);
  await notifService.crearParaRol('admin', {
    tipo: 'viaticos_cierre_solicitado',
    titulo: 'Viático listo para cerrar',
    mensaje: `${sol.colaborador_nombre} indica que el viático ${sol.folio} (${sol.destino}) ya puede cerrarse. ` +
      `Comprobado: $${comprobado} de $${total}.`,
    url: `/viaticos/${id}?from=admin`,
  });

  const actualizado = await service.getById(id);
  res.json({ ok: true, cierre_solicitado_at: actualizado?.cierre_solicitado_at || null });
}

const gastoSchema = z.object({
  monto: z.coerce.number().positive(),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  categoria: z.enum(['vuelos', 'hospedaje', 'alimentos', 'transporte', 'otros', 'reembolso'], {
    errorMap: () => ({ message: 'Selecciona el tipo de gasto (vuelos, hospedaje, alimentos, transporte, otros o reembolso)' }),
  }),
  rfc_emisor: z.string().min(12).max(13).optional().or(z.literal('')),
  // Se recortan en vez de rechazar: los CFDI con muchos conceptos rebasan el límite
  razon_social: z.string().transform((s) => s.slice(0, 255)).optional(),
  nombre_emisor: z.string().transform((s) => s.slice(0, 200)).optional(),
  concepto: z.string().transform((s) => s.slice(0, 255)).optional(),
  // "Fact. o rec. núm.": si se sube el XML se toma el UUID del timbre fiscal
  folio_fiscal: z.string().trim().max(64).optional(),
});

async function subirGasto(req, res) {
  const archivoFile = req.files?.archivo?.[0];
  const xmlFile = req.files?.xml?.[0];
  if (!archivoFile && !xmlFile) throw new HttpError(400, 'Debes subir el comprobante (PDF/imagen) o el XML del CFDI');
  const id = Number(req.params.id);
  const data = gastoSchema.parse(req.body);
  if (req.user.rol === 'colaborador') {
    const sol = await service.getById(id);
    if (sol && !sol.sharepoint_url) {
      [archivoFile, xmlFile].forEach((f) => f && fs.unlink(f.path, () => {}));
      throw new HttpError(400, 'Antes de subir comprobantes, vincula la carpeta de SharePoint del viático');
    }
  }
  if (xmlFile) {
    try {
      const { uuid } = parseCfdi(xmlFile.path);
      if (uuid) data.folio_fiscal = uuid.toUpperCase();
    } catch { /* XML sin timbre legible: se conserva el folio capturado */ }
  }
  const archivo = archivoFile ? `gastos/${archivoFile.filename}` : null;
  const xmlPath = xmlFile ? `gastos/${xmlFile.filename}` : null;
  try {
    const colaboradorId = req.user.rol === 'colaborador' ? req.user.sub : null;
    const gastoId = await service.agregarGasto(id, colaboradorId, data, archivo, xmlPath, {
      archivo: nombreOriginal(archivoFile),
      xml: nombreOriginal(xmlFile),
    });
    res.status(201).json({ id: gastoId, archivo, xml_path: xmlPath });
  } catch (e) {
    if (e.code === 'SALDO_INSUFICIENTE') throw new HttpError(409, e.message);
    throw e;
  }
}

function errorGasto(e) {
  if (e.code === 'SALDO_INSUFICIENTE') return new HttpError(409, e.message);
  if (e.code === 'NO_ENCONTRADO') return new HttpError(404, e.message);
  if (e.code === 'ESTADO') return new HttpError(400, e.message);
  return e;
}

// Edita los datos de un comprobante; si vienen archivo y/o XML, reemplazan a los anteriores.
async function editarGasto(req, res) {
  const archivoFile = req.files?.archivo?.[0];
  const xmlFile = req.files?.xml?.[0];
  const nuevos = [archivoFile, xmlFile].filter(Boolean);
  const id = Number(req.params.id);
  const gastoId = Number(req.params.gastoId);
  try {
    const data = gastoSchema.parse(req.body);
    if (xmlFile) {
      try {
        const { uuid } = parseCfdi(xmlFile.path);
        if (uuid) data.folio_fiscal = uuid.toUpperCase();
      } catch { /* XML sin timbre legible: se conserva el folio capturado */ }
    }
    const colaboradorId = req.user.rol === 'colaborador' ? req.user.sub : null;
    const reemplazados = await service.editarGasto(id, gastoId, colaboradorId, data, {
      archivo: archivoFile ? `gastos/${archivoFile.filename}` : null,
      xml: xmlFile ? `gastos/${xmlFile.filename}` : null,
      nombres: { archivo: nombreOriginal(archivoFile), xml: nombreOriginal(xmlFile) },
    });
    reemplazados.forEach(borrarArchivo);
    res.json({ ok: true });
  } catch (e) {
    nuevos.forEach((f) => fs.unlink(f.path, () => {}));
    throw errorGasto(e);
  }
}

async function eliminarGasto(req, res) {
  const colaboradorId = req.user.rol === 'colaborador' ? req.user.sub : null;
  try {
    const archivos = await service.eliminarGasto(Number(req.params.id), Number(req.params.gastoId), colaboradorId);
    archivos.forEach(borrarArchivo);
    res.json({ ok: true });
  } catch (e) {
    throw errorGasto(e);
  }
}

async function subirJustificantes(req, res) {
  const id = Number(req.params.id);
  const archivos = (req.files || []).map((f) => ({
    archivo: `justificantes/${f.filename}`,
    nombre_original: nombreOriginal(f),
  }));
  if (!archivos.length) return res.json({ ok: true, count: 0 });
  await service.agregarJustificantes(id, archivos);
  res.json({ ok: true, count: archivos.length });
}

const eliminarSchema = z.object({
  modo: z.enum(['logico', 'fisico']).default('logico'),
});

function borrarArchivo(rel) {
  if (!rel) return;
  const abs = path.resolve(UPLOAD_ROOT, rel);
  if (!abs.startsWith(path.resolve(UPLOAD_ROOT))) return;
  fs.unlink(abs, () => {});
}

async function eliminar(req, res) {
  const id = Number(req.params.id);
  const { modo } = eliminarSchema.parse({ ...req.query, ...req.body });

  const sol = await service.getById(id, null, { incluirEliminados: modo === 'fisico' });
  if (!sol) throw new HttpError(404, 'Viático no encontrado');

  if (modo === 'fisico') {
    const archivos = await service.getArchivos(id);
    await service.eliminarFisico(id);
    archivos.forEach(borrarArchivo);
  } else {
    await service.eliminarLogico(id, req.user.sub);
  }

  res.json({ ok: true, modo });
}

// --- Informe de comisión con gastos y bitácoras ---

const numOpcional = z.union([z.coerce.number().nonnegative(), z.literal(''), z.null()]).optional()
  .transform((v) => (v === '' ? null : v)); // ausente (undefined) = no se modifica
const textoOpcional = (max) => z.string().max(max).optional().nullable();

const informeSchema = z.object({
  // Objetivo de la salida = motivo del viático (obligatorio, como el motivo)
  objetivo: z.string().trim().min(5, 'El objetivo de la salida debe tener al menos 5 caracteres').max(5000).optional(),
  fecha_presentacion: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal(''), z.null()]).optional(),
  nota: textoOpcional(2000),
  resumen: textoOpcional(10000),
  usa_vehiculo: z.boolean().optional(),
  vehiculo_marca: textoOpcional(80),
  vehiculo_submarca: textoOpcional(80),
  vehiculo_modelo: textoOpcional(80),
  vehiculo_placa: textoOpcional(30),
  kilometraje: z.array(z.object({
    comentarios: z.string().max(300).optional().nullable(),
    km_inicial: numOpcional,
    km_final: numOpcional,
    litros: numOpcional,
    monto: numOpcional,
  })).max(50).optional(),
  // Solo administración
  ret_isr: numOpcional,
  monto_total: numOpcional,
});

/** Verifica acceso al viático; el colaborador solo al suyo. */
async function viaticoConAcceso(req) {
  const id = Number(req.params.id);
  const sol = await service.getById(id);
  if (!sol) throw new HttpError(404, 'Viático no encontrado');
  if (req.user.rol === 'colaborador' && sol.colaborador_id !== req.user.sub) throw new HttpError(403, 'Sin acceso');
  return sol;
}

async function guardarInforme(req, res) {
  const sol = await viaticoConAcceso(req);
  const esAdmin = req.user.rol === 'admin';
  if (!esAdmin && sol.estado === 'cerrado') {
    throw new HttpError(400, 'El viático ya está cerrado; el informe no se puede modificar');
  }
  const data = informeSchema.parse(req.body);
  const informe = await informeService.guardar(sol.id, data, req.user.sub, { esAdmin });
  res.json(informe);
}

async function descargarInformePdf(req, res) {
  const sol = await viaticoConAcceso(req);
  const { pdf, folio } = await informeDocService.generarPdf(sol.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="informe-comision-${folio}.pdf"`);
  res.send(pdf);
}

async function descargarInformeXlsx(req, res) {
  const sol = await viaticoConAcceso(req);
  const { buffer, folio } = await informeDocService.generarXlsx(sol.id);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="informe-comision-${folio}.xlsx"`);
  res.send(buffer);
}

module.exports = {
  guardarInforme, descargarInformePdf, descargarInformeXlsx,
  crear, listarMios, listarPendientes, listarActivos, listarCerrados,
  listarRechazados, listarTodos, detalle, guardarSharepoint,
  aprobar, rechazar, editar, duplicar, cerrar, solicitarCierre, eliminar, subirGasto, editarGasto, eliminarGasto, subirJustificantes, puedoCrear,
  listarPorPagar, listarPagosHistorial, pagarSolicitud, descargarComprobantePago,
  descargarGasto, descargarGastoXml, descargarJustificante, descargarJustificanteItem, descargarOficio,
  estadoFirmaOficio, enviarFirmaOficio, descargarOficioFirmado,
};
