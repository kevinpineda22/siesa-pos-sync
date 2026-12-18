// Siesa rejects a CFZ/CNZ whose date differs from its system date ("La fecha del documento debe
// ser igual a la fecha del sistema"). This happens when a nightly run crosses midnight: the
// invoice is from yesterday but reaches Siesa today. Per the store managers, in that case the
// document is resent with today's date (the POS date is kept in sps_facturas.fecha_factura).
// Only invoices from YESTERDAY are retried this way; older ones still need a manual reprocess
// with an explicit fechaDocto, so a stale invoice never moves dates silently.

const TZ = 'America/Bogota';
const MS_DIA = 24 * 60 * 60 * 1000;

function hoyBogota(ahora = new Date()) {
    return ahora.toLocaleDateString('en-CA', { timeZone: TZ });
}

function ayerBogota(ahora = new Date()) {
    return hoyBogota(new Date(ahora.getTime() - MS_DIA));
}

function esErrorFechaSistema(errores) {
    return Array.isArray(errores) && errores.some(e =>
        typeof e?.f_detalle === 'string' && /fecha del documento debe ser igual a la fecha del sistema/i.test(e.f_detalle)
    );
}

// Returns today's date (YYYY-MM-DD, Bogota) when the document should be resent with it,
// or null when it should not (not that error, or the document is not from yesterday).
function fechaParaReintento(errores, fechaDocumento, ahora = new Date()) {
    if (!esErrorFechaSistema(errores)) return null;
    const fecha = String(fechaDocumento || '').split('T')[0];
    if (fecha !== ayerBogota(ahora)) return null;
    return hoyBogota(ahora);
}

module.exports = { esErrorFechaSistema, fechaParaReintento, hoyBogota, ayerBogota };
