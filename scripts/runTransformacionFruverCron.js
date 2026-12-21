/**
 * runTransformacionFruverCron.js
 *
 * Entry point of the FRUVER PLATANO NEGATIVE TRANSFORMATION job (GitHub Actions, twice a day: 15:40 and 22:00 COT).
 * In every store (CO + bodega) where MADURO (0188703) inventory is negative, sends ONE CEI (MADURO entry, valued at
 * the VERDE unit cost of the store) and ONE CSA (VERDE exit, same quantity). Bodega PV009 is excluded by default.
 * Runs directly on the GitHub Actions runner (not through Vercel).
 *
 * Configuration (environment variables / GitHub Secrets):
 *   - CONNI_KEY, CONNI_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_KEY, CIA.
 *   - TRANSF_FRUVER_HABILITADO        must be 'true' to run (safety switch; the workflow also gates on the repo variable).
 *   - ENTORNO_SIESA_TRANSF            QA (default) | PROD   (write environment, shared with the other transformation flows).
 *   - TRANSF_FECHA                    YYYY-MM-DD (optional). A past date runs resume-only; future dates are rejected.
 *   - TRANSF_DRY_RUN                  1 | true (optional, no Siesa POST and no Supabase writes; the habilitado switch is not required).
 *   - TRANSF_FRUVER_CORRIDA           run slot label. Empty: with TRANSF_FRUVER_MANUAL=true it is 'M' + HHmm (Bogota, e.g.
 *                                     M1612); without it (local use outside the workflow) it is derived from the clock
 *                                     ('1540' before 18:00, else '2200').
 *   - TRANSF_FRUVER_MANUAL            'true' on every workflow_dispatch: an unlabeled manual run never takes the 1540/2200 slots.
 *   - TRANSF_FRUVER_BODEGAS_EXCLUIDAS comma separated bodegas to skip (default PV009; a configured value replaces the default).
 *   - TRANSF_FRUVER_UNIDAD_NEGOCIO    business unit (default 002).
 *   - TRANSF_FRUVER_COS               comma separated CO ids to process (empty = every store).
 *   - TRANSF_FRUVER_QUERY_INVENTARIO  Connekta inventory query (default: TRANSF_NEG_QUERY_INVENTARIO or
 *                                     merkahorro_items_inventario_costo_dev_transformaciones).
 *   - TRANSF_FRUVER_DIAS_REANUDAR     lookback window in days for resume (default 3).
 *   - TRANSF_ID_DOCUMENTO, TRANSF_NOMBRE_DOCUMENTO  connector (shared with the carnes jobs).
 *   - NOTIFY_TRANSF_FRUVER_EMAILS     (or NOTIFY_TRANSF_EMAILS / NOTIFY_EMAILS) comma separated list.
 *
 * Requires migration 011 (sps_transformaciones_fruver_docs and sps_transformaciones_fruver_corridas).
 *
 * Exit 1 (RED) only when: a document is AMBIGUO, a store ends unbalanced (CEI OK but CSA not OK), a prior-day CSA is
 * pending, a result/plan could not be saved, the run was aborted, or a SYSTEMIC failure happened (everything sent
 * ended in ERROR). Skipped stores (VERDE without cost/row) and a rejected CEI are green but reported in the email.
 */
require('dotenv').config();
const { transformacionFruver, registrarCorridaFruver, decidirSalidaFruver, ENTORNO } = require('../transformacionFruver');
const { fechaBogota } = require('../transformacionCarnes');
const { trazaGithub } = require('../corridaTraza');

const esVerdadero = (v) => ['1', 'true'].includes(String(v || '').toLowerCase());

// Registers an ERROR_FATAL run (best effort): never throws and never masks the original error.
async function registrarErrorFatal(e) {
    try {
        if (esVerdadero(process.env.TRANSF_DRY_RUN)) return;
        if (e && e.codigo === 'VALIDACION_FECHA') return;
        const esFechaValida = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f);
        const forzada = (process.env.TRANSF_FECHA || '').trim();
        const fecha = esFechaValida(forzada) ? forzada : fechaBogota();
        if (!esFechaValida(fecha) || !['QA', 'PROD'].includes(ENTORNO)) return;
        const corrida = (process.env.TRANSF_FRUVER_CORRIDA || '').trim() || 'FATAL';
        await registrarCorridaFruver({
            fecha, entorno: ENTORNO, corrida, resultado: 'ERROR_FATAL',
            mensaje: String((e && e.message) || e).slice(0, 500),
            origen: process.env.GITHUB_EVENT_NAME || 'local',
            ...trazaGithub(process.env)
        });
    } catch (err) {
        console.warn(`Could not register the fatal error: ${err.message}`);
    }
}

(async () => {
    console.log('==================================================');
    console.log('JOB FRUVER PLATANO NEGATIVE TRANSFORMATION');
    console.log(`   Write environment=${process.env.ENTORNO_SIESA_TRANSF || 'QA'} (default QA)`);
    if (process.env.TRANSF_FECHA) console.log(`   Forced date=${process.env.TRANSF_FECHA}`);
    console.log('==================================================');

    if (!esVerdadero(process.env.TRANSF_FRUVER_HABILITADO) && !esVerdadero(process.env.TRANSF_DRY_RUN)) {
        console.log('TRANSF_FRUVER_HABILITADO is not "true": the job is disabled, nothing was done.');
        process.exit(0);
    }

    try {
        const res = await transformacionFruver({});
        console.log(`\nJob finished. Date=${res.fecha} | Corrida=${res.corrida} | Mode=${res.modo} | New stores=${res.tiendas} | Documents OK=${res.documentos} | Failures=${res.fallos} | Skipped=${res.alertas.omitidos.length} | Aborted=${res.abortada ? 'YES' : 'no'}`);
        const salida = decidirSalidaFruver(res);
        for (const m of salida.mensajes) (salida.codigo === 1 ? console.error : console.log)(m);
        process.exit(salida.codigo);
    } catch (e) {
        console.error('Fatal error in the fruver platano transformation job:', e.message);
        console.error(e.stack);
        await registrarErrorFatal(e);
        process.exit(1);
    }
})();
