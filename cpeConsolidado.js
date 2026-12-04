/**
 * cpeConsolidado.js — Pure helpers for the daily consolidated inventory-adjustment (CPE) email.
 *
 * The sync no longer emails one message per invoice when it injects stock. Instead, every
 * injected item is stored in sps_facturas.cpe_items with an `inyectado_en` timestamp, and a
 * daily job (scripts/runCpeConsolidado.js) sends ONE email with everything injected during
 * the previous "jornada".
 *
 * A jornada D covers [D 06:00, D+1 06:00) Bogota time. Cutting at 06:00 instead of midnight
 * keeps the nightly sync (which can run past midnight) inside the day it belongs to, and
 * consecutive jornadas never overlap or leave gaps.
 *
 * No I/O here: no .env, Supabase or SMTP, so it can be unit-tested safely.
 */

const OFFSET_BOGOTA_HORAS = 5; // Bogota is UTC-5 all year (no DST).
const HORA_CORTE = 6;          // Jornada boundary, Bogota local hour.
const MS_HORA = 3600 * 1000;

// ISO window [desde, hasta) of jornada `fecha` (YYYY-MM-DD).
function ventanaJornada(fecha) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || ''))) {
        throw new Error(`Invalid jornada date "${fecha}", expected YYYY-MM-DD.`);
    }
    const [y, m, d] = fecha.split('-').map(Number);
    const desde = new Date(Date.UTC(y, m - 1, d, HORA_CORTE + OFFSET_BOGOTA_HORAS));
    const hasta = new Date(desde.getTime() + 24 * MS_HORA);
    return { desde: desde.toISOString(), hasta: hasta.toISOString() };
}

// Last jornada that is fully closed at `ahora`.
// At 06:00 Bogota or later → yesterday's date; before 06:00 → the day before yesterday.
function jornadaCerrada(ahora = new Date()) {
    const corte = new Date(ahora.getTime() - (OFFSET_BOGOTA_HORAS + HORA_CORTE) * MS_HORA);
    corte.setUTCDate(corte.getUTCDate() - 1);
    return corte.toISOString().slice(0, 10);
}

// Flattens invoices into one row per injected item whose `inyectado_en` falls in the window.
// Items without `inyectado_en` (stored before this change) are ignored on purpose: their
// injection time is unknown, so they cannot be assigned to a jornada.
function extraerAjustes(facturas, { desde, hasta }) {
    const inicio = Date.parse(desde);
    const fin = Date.parse(hasta);
    const filas = [];

    (facturas || []).forEach((f) => {
        (Array.isArray(f.cpe_items) ? f.cpe_items : []).forEach((i) => {
            const t = Date.parse(i && i.inyectado_en);
            if (!Number.isFinite(t) || t < inicio || t >= fin) return;
            const cantidad = Number(i.cantidad) || 0;
            const costo = Number(i.costo) || 0;
            filas.push({
                tipo: f.tipo || '',
                consec: String(f.consec ?? ''),
                co: String(f.co || '').trim(),
                caja: String(f.caja || '').trim(),
                fechaFactura: f.fecha_factura || '',
                estado: f.estado || '',
                item: String(i.item ?? ''),
                bodega: String(i.bodega ?? ''),
                cantidad,
                un: String(i.un ?? ''),
                costo,
                total: cantidad * costo,
                inyectadoEn: new Date(t).toISOString(),
            });
        });
    });

    filas.sort((a, b) =>
        a.co.localeCompare(b.co)
        || a.tipo.localeCompare(b.tipo)
        || (Number(a.consec) - Number(b.consec)) || a.consec.localeCompare(b.consec)
        || a.inyectadoEn.localeCompare(b.inyectadoEn));
    return filas;
}

// Totals overall and per CO.
function resumir(filas) {
    const porCo = new Map();
    const facturas = new Set();
    let valor = 0;

    filas.forEach((r) => {
        const clave = `${r.tipo}:${r.co}:${r.caja}:${r.consec}`;
        facturas.add(clave);
        valor += r.total;
        if (!porCo.has(r.co)) porCo.set(r.co, { co: r.co, facturas: new Set(), ajustes: 0, valor: 0 });
        const c = porCo.get(r.co);
        c.facturas.add(clave);
        c.ajustes += 1;
        c.valor += r.total;
    });

    return {
        ajustes: filas.length,
        facturas: facturas.size,
        valor,
        porCo: [...porCo.values()].map((c) => ({ co: c.co, facturas: c.facturas.size, ajustes: c.ajustes, valor: c.valor })),
    };
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pesos = (v) => `$${Number(v || 0).toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
const cant = (v) => Number(v || 0).toLocaleString('es-CO', { maximumFractionDigits: 4 });
const horaBogota = (iso) => new Date(iso).toLocaleString('es-CO', {
    timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

// Builds { subject, html } for jornada `fecha` from the extracted rows.
function buildCpeConsolidadoEmail({ fecha, desde, hasta, filas }) {
    const r = resumir(filas);
    const ventana = `${horaBogota(desde)} → ${horaBogota(hasta)} (hora Bogotá)`;

    const subject = r.ajustes > 0
        ? `📦 [SiesaPOS] Consolidado ajustes de inventario ${fecha} (${r.ajustes} ajuste(s), ${r.facturas} factura(s))`
        : `📦 [SiesaPOS] Consolidado ajustes de inventario ${fecha} (sin ajustes)`;

    const td = 'padding: 6px 8px; border-bottom: 1px solid #eee;';
    const filasCo = r.porCo.map((c) => `
        <tr>
          <td style="${td}">${esc(c.co || '—')}</td>
          <td style="${td} text-align: right;">${c.facturas}</td>
          <td style="${td} text-align: right;">${c.ajustes}</td>
          <td style="${td} text-align: right;">${pesos(c.valor)}</td>
        </tr>`).join('');

    const filasDetalle = filas.map((f) => `
        <tr>
          <td style="${td}">${esc(f.co || '—')}</td>
          <td style="${td}">${esc(f.caja || '—')}</td>
          <td style="${td}">${esc(f.tipo)} <strong>${esc(f.consec)}</strong></td>
          <td style="${td}">${esc(f.fechaFactura || '—')}</td>
          <td style="${td}">${esc(horaBogota(f.inyectadoEn))}</td>
          <td style="${td}">${esc(f.item)}</td>
          <td style="${td} text-align: center;">${esc(f.bodega)}</td>
          <td style="${td} text-align: right;">${cant(f.cantidad)}</td>
          <td style="${td} text-align: center;">${esc(f.un || '—')}</td>
          <td style="${td} text-align: right;">${pesos(f.costo)}</td>
          <td style="${td} text-align: right;">${pesos(f.total)}</td>
        </tr>`).join('');

    const cuerpo = r.ajustes === 0
        ? '<p style="font-size: 14px; color: #555;">No hubo ajustes automáticos de inventario en esta jornada.</p>'
        : `
      <h3 style="margin: 20px 0 10px; color: #333;">Resumen por CO</h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
        <thead>
          <tr style="background: #ecf0f1;">
            <th style="padding: 8px; text-align: left;">CO</th>
            <th style="padding: 8px; text-align: right;">Facturas</th>
            <th style="padding: 8px; text-align: right;">Ajustes</th>
            <th style="padding: 8px; text-align: right;">Valor</th>
          </tr>
        </thead>
        <tbody>${filasCo}</tbody>
      </table>

      <h3 style="margin: 24px 0 10px; color: #333;">Detalle de items inyectados</h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 12px;">
        <thead>
          <tr style="background: #ecf0f1;">
            <th style="padding: 8px; text-align: left;">CO</th>
            <th style="padding: 8px; text-align: left;">Caja</th>
            <th style="padding: 8px; text-align: left;">Factura</th>
            <th style="padding: 8px; text-align: left;">Fecha factura</th>
            <th style="padding: 8px; text-align: left;">Ajuste</th>
            <th style="padding: 8px; text-align: left;">Item</th>
            <th style="padding: 8px; text-align: center;">Bodega</th>
            <th style="padding: 8px; text-align: right;">Cantidad</th>
            <th style="padding: 8px; text-align: center;">UN</th>
            <th style="padding: 8px; text-align: right;">Costo</th>
            <th style="padding: 8px; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>${filasDetalle}</tbody>
        <tfoot>
          <tr style="font-weight: bold; border-top: 2px solid #2980b9;">
            <td style="padding: 8px;" colspan="10">${r.ajustes} ajuste(s) en ${r.facturas} factura(s)</td>
            <td style="padding: 8px; text-align: right;">${pesos(r.valor)}</td>
          </tr>
        </tfoot>
      </table>`;

    const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: Arial, sans-serif; background: #f5f5f5; padding: 20px;">
  <div style="max-width: 960px; margin: 0 auto; background: white; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
    <div style="background: #2980b9; color: white; padding: 20px; text-align: center;">
      <h2 style="margin: 0;">📦 Consolidado de ajustes de inventario</h2>
      <p style="margin: 5px 0 0; opacity: 0.9;">Inyección de stock por facturas con inventario insuficiente · Jornada ${esc(fecha)}</p>
    </div>
    <div style="padding: 20px;">
      <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
        <tr><td style="padding: 8px; font-weight: bold; color: #555; width: 160px;">Ventana</td><td style="padding: 8px;">${esc(ventana)}</td></tr>
        <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">Facturas</td><td style="padding: 8px;">${r.facturas}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold; color: #555;">Items ajustados</td><td style="padding: 8px;">${r.ajustes}</td></tr>
        <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">Valor total</td><td style="padding: 8px;">${pesos(r.valor)}</td></tr>
      </table>
      ${cuerpo}
      <p style="margin-top: 20px; font-size: 13px; color: #999; text-align: center;">
        Consolidado generado automáticamente por SiesaPOS Sync.
      </p>
    </div>
  </div>
</body>
</html>`;

    return { subject, html, resumen: r };
}

module.exports = {
    ventanaJornada,
    jornadaCerrada,
    extraerAjustes,
    resumir,
    buildCpeConsolidadoEmail,
};
