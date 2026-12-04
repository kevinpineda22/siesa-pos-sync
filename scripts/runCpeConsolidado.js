/**
 * runCpeConsolidado.js — Daily consolidated email of inventory adjustments (CPE).
 *
 * Runs once a day (GitHub Actions, 6:15am Bogota). Reads sps_facturas.cpe_items from Supabase,
 * keeps the items injected during the jornada (see cpeConsolidado.js) and sends ONE email.
 * Read-only on data: it never writes to Supabase or Siesa.
 *
 * Environment variables:
 *   - SUPABASE_URL, SUPABASE_SERVICE_KEY
 *   - SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM
 *   - NOTIFY_CPE_EMAILS (falls back to NOTIFY_EMAILS)
 *   - CPE_CONSOLIDADO_FECHA  YYYY-MM-DD (optional; resend a given jornada; empty = last closed one)
 *   - CPE_CONSOLIDADO_DRY_RUN true (optional; print the summary without sending the email)
 *
 * Exit 0 when the email was sent (also when there were no adjustments); exit 1 on any error.
 */
require('dotenv').config();
const { obtenerFacturasConCpe } = require('../logger');
const { sendCpeConsolidadoNotification } = require('../notifier');
const {
    ventanaJornada, jornadaCerrada, extraerAjustes, buildCpeConsolidadoEmail,
} = require('../cpeConsolidado');

(async () => {
    try {
        const fecha = String(process.env.CPE_CONSOLIDADO_FECHA || '').trim() || jornadaCerrada();
        const dryRun = String(process.env.CPE_CONSOLIDADO_DRY_RUN || '').toLowerCase() === 'true';
        const { desde, hasta } = ventanaJornada(fecha);

        console.log('==========================================');
        console.log('📦 CONSOLIDADO DIARIO DE AJUSTES DE INVENTARIO (CPE)');
        console.log(`   Jornada=${fecha} | Ventana UTC ${desde} → ${hasta}`);
        if (dryRun) console.log('   🧪 DRY-RUN: no se envía el correo.');
        if (Date.parse(hasta) > Date.now()) {
            console.warn('   ⚠️ La jornada todavía no cerró: el consolidado puede salir incompleto.');
        }
        console.log('==========================================');

        const facturas = await obtenerFacturasConCpe(desde);
        console.log(`   📄 Facturas con CPE tocadas desde el inicio de la jornada: ${facturas.length}`);

        const filas = extraerAjustes(facturas, { desde, hasta });
        const correo = buildCpeConsolidadoEmail({ fecha, desde, hasta, filas });
        const r = correo.resumen;

        console.log(`   ✅ Ajustes en la jornada: ${r.ajustes} en ${r.facturas} factura(s) | Valor $${r.valor.toLocaleString('es-CO')}`);
        r.porCo.forEach((c) => console.log(`      · CO ${c.co || '—'}: ${c.ajustes} ajuste(s), ${c.facturas} factura(s)`));
        console.log(`   ✉️  Asunto: ${correo.subject}`);

        if (dryRun) {
            console.log('\n🏁 DRY-RUN finalizado. No se envió nada.');
            process.exit(0);
        }

        await sendCpeConsolidadoNotification(correo);
        console.log('\n🏁 Consolidado enviado.');
        process.exit(0);
    } catch (error) {
        console.error('❌ Error en el consolidado de ajustes de inventario:', error.message);
        console.error(error.stack);
        process.exit(1);
    }
})();
