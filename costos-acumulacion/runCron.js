/**
 * runCron.js — Punto de entrada del job diario de AJUSTE DE COSTOS / ACUMULACIÓN.
 *
 * Corre una sola vez al día (GitHub Actions, 9:50pm COT, procesa el día en curso) directamente en el runner.
 *
 * Los Kits solo se ajustan si su disponible está en negativo, así que una segunda corrida
 * no duplica nada. Las salidas de componentes de kits pendientes se reintentan sin replanificar
 * (ver ajusteCostos.js y sps_kits_salidas, migración 012).
 *
 * Variables de entorno:
 *   - CONNI_KEY, CONNI_TOKEN, CIA           (credenciales / compañía)
 *   - SUPABASE_URL, SUPABASE_SERVICE_KEY    (definición de kits y estado de las salidas de componentes)
 *   - COSTOS_ENTORNO   PROD (default) | QA  (entorno de ESCRITURA)
 *   - COSTOS_FECHA     YYYY-MM-DD           (opcional, para reprocesar un día puntual)
 *   - COSTOS_DRY_RUN   true                 (opcional, muestra el payload sin enviar)
 *
 * Salida: exit 0 si todo OK; exit 1 si algún documento falló o hubo error fatal.
 */
require('dotenv').config();
const { ajustarCostos } = require('./ajusteCostos');

(async () => {
    try {
        const res = await ajustarCostos({});

        if (res.dryRun) {
            console.log(`\n🏁 DRY-RUN finalizado. Ajustes detectados=${res.ajustes} | Descartados=${res.descartes}`);
            process.exit(res.errorInventario || res.fallosKits > 0 ? 1 : 0);
        }

        console.log(`\n🏁 Job finalizado. Ajustes=${res.ajustes} | Documentos=${res.total} | OK=${res.ok} | FALLO=${res.fail} | Descartados=${res.descartes}`);
        const k = res.kits;
        if (k) {
            console.log(`🧩 Kits: definidos=${k.definidos} | sin definir=${k.sinDefinir} | omitidos=${k.omitidos.length} | salidas OK=${k.salidas.ok} ERROR=${k.salidas.error} AMBIGUO=${k.salidas.ambiguo} SIN_STOCK=${k.salidas.sinStock || 0} | pendientes por stock=${(k.pendientes || []).length}`);
        }

        if (res.fail > 0) {
            console.error(`❌ ${res.fail} documento(s) rechazados por Siesa -> el job queda en ROJO.`);
            (res.errores || []).forEach((e) => console.error(`   [Bodega ${e.bodega}] ${e.detalle}`));
        }
        if (res.fallosKits > 0) {
            console.error(`❌ Kits con problemas (${res.fallosKits}) -> el job queda en ROJO:`);
            k.omitidos.forEach((o) => console.error(`   · Kit omitido Item ${o.item} | Bodega ${o.bodega}: ${o.razon}`));
            k.errores.forEach((e) => console.error(`   · ${e}`));
            k.erroresSiesa.forEach((e) => console.error(`   · CSA CO ${e.co} bodega ${e.bodega} rechazada por Siesa (se reintenta en las próximas corridas dentro de la ventana de reintento): ${e.error}`));
            k.ambiguos.forEach((e) => console.error(`   · CSA CO ${e.co} bodega ${e.bodega} AMBIGUO: verificar en Siesa antes de reenviar (${String(e.error).slice(0, 150)})`));
            k.erroresGuardado.forEach((e) => console.error(`   · No se pudo guardar en sps_kits_salidas CO ${e.co} bodega ${e.bodega}: ${e.error}`));
            k.pendientesVencidas.forEach((e) => console.error(`   · CSA pendiente fuera de la ventana de reintento CO ${e.co} bodega ${e.bodega} (${e.fecha}, ${e.estado}): requiere acción manual`));
        }
        if (res.fail > 0 || res.fallosKits > 0) process.exit(1);
        if (res.errorInventario) {
            console.error(`❌ No se pudo leer el inventario (${res.errorInventario}): los Kits no se ajustaron -> el job queda en ROJO.`);
            process.exit(1);
        }
        if (res.descartes > 0) {
            console.log(`ℹ️ ${res.descartes} ítem(s) descartados (ver detalle arriba). No ponen el job en rojo, pero conviene revisarlos.`);
        }
        process.exit(0);
    } catch (error) {
        console.error('❌ Error fatal en el job de ajuste de costos:', error.message);
        console.error(error.stack);
        process.exit(1);
    }
})();
