// ============================================================================
//  transformacionFruver.js - FRUVER PLATANO NEGATIVE TRANSFORMATION (I/O orchestrator)
// ============================================================================
//  Where MADURO (0188703) inventory is negative in a store (co, bodega), enters |negative| of MADURO (CEI) valued at
//  the VERDE (0179773) unit cost of the same store and exits the same quantity of VERDE (CSA). Runs twice a day
//  (15:40 and 22:00 Bogota); every run is a distinct "corrida" (slot) stored in the `corrida` column, so a retry of
//  the same slot never duplicates documents while a later slot can process a negative that appeared again.
//  Planning is pure (transformacionFruverPlan.js); sending is in transformacionFruverEnvio.js. Same Siesa connector
//  and Connekta inventory query as the negativos job (whose I/O helpers are reused).
//  There is no "21:30 COT" guard: this flow is meant to run during the day.
//  Tables: sps_transformaciones_fruver_docs / sps_transformaciones_fruver_corridas (migration 011).
// ============================================================================
const notifier = require('./notifier');
const { ENTORNO, fechaBogota, ahoraBogota, registrarCorrida } = require('./transformacionCarnes');
const { trazaGithub } = require('./corridaTraza');
const {
    mapearInventario, leerInventarioDefault, enviarDefault, QUERY_INVENTARIO_POR_DEFECTO
} = require('./transformacionNegativos');
const { parsearCosFiltro, normCo } = require('./transformacionNegativosPlan');
const { guardarConReintento } = require('./transformacionNegativosEnvio');
const {
    UNIDAD_NEGOCIO_POR_DEFECTO, parsearBodegasExcluidas, resolverCorrida, planificarFruver, planificarReanudacionFruver
} = require('./transformacionFruverPlan');
const { enviarTienda, ESTADOS_ENVIABLES } = require('./transformacionFruverEnvio');

const TABLA_DOCS = 'sps_transformaciones_fruver_docs';
const TABLA_CORRIDAS = 'sps_transformaciones_fruver_corridas';
const CONFLICTO_DOCS = 'entorno,fecha,corrida,co,bodega,tipo_dto';
const DIAS_REANUDAR_POR_DEFECTO = 3;
const INSTRUCCION_AMBIGUO = 'verify manually in Siesa whether the document exists before resending';

const fechaCorta = (f) => String(f).slice(0, 10);
const idDoc = (d) => ({ fecha: fechaCorta(d.fecha), corrida: d.corrida, co: d.co, bodega: d.bodega, tipo_dto: d.tipo_dto });

function restarDias(fecha, dias) {
    const d = new Date(`${fecha}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - dias);
    return d.toISOString().slice(0, 10);
}

function leerConfig(opciones = {}) {
    const env = process.env;
    const dias = opciones.diasReanudar !== undefined ? opciones.diasReanudar : parseInt(env.TRANSF_FRUVER_DIAS_REANUDAR || String(DIAS_REANUDAR_POR_DEFECTO));
    return {
        queryInventario: String(opciones.queryInventario || env.TRANSF_FRUVER_QUERY_INVENTARIO || env.TRANSF_NEG_QUERY_INVENTARIO || QUERY_INVENTARIO_POR_DEFECTO).trim(),
        unidadNegocio: opciones.unidadNegocio || env.TRANSF_FRUVER_UNIDAD_NEGOCIO || UNIDAD_NEGOCIO_POR_DEFECTO,
        bodegasExcluidas: parsearBodegasExcluidas(opciones.bodegasExcluidas !== undefined ? opciones.bodegasExcluidas : env.TRANSF_FRUVER_BODEGAS_EXCLUIDAS),
        cos: parsearCosFiltro(opciones.cos !== undefined ? opciones.cos : env.TRANSF_FRUVER_COS),
        diasReanudar: Number.isFinite(dias) && dias >= 0 ? dias : DIAS_REANUDAR_POR_DEFECTO,
        corridaExplicita: opciones.corrida !== undefined ? opciones.corrida : env.TRANSF_FRUVER_CORRIDA,
        // true on every workflow_dispatch: an unlabeled manual run must not take a scheduled slot.
        manual: opciones.manual !== undefined ? opciones.manual === true : ['1', 'true'].includes(String(env.TRANSF_FRUVER_MANUAL || '').toLowerCase())
    };
}

// Job colour: RED on AMBIGUO, an unbalanced store (CEI OK but CSA not OK), a prior-day pending CSA, a save failure,
// an aborted run or a systemic failure (everything posted ended ERROR). Skipped stores and rejected CEIs are green
// but reported in the email.
function calcularFallosFruver({ alertas = {}, sistemico = false }) {
    return (alertas.ambiguos || []).length
        + (alertas.desbalanceadas || []).length
        + (alertas.pendientesDiaPrevio || []).length
        + (sistemico ? 1 : 0);
}

function decidirSalidaFruver(res) {
    const a = res.alertas || {};
    const erroresGuardado = (a.erroresGuardado || []).length;
    if ((res.fallos || 0) > 0 || erroresGuardado > 0 || res.abortada) {
        return { codigo: 1, mensajes: [`${res.fallos} failure(s), ${erroresGuardado} save error(s)${res.abortada ? ', run aborted' : ''} -> the job is RED.`] };
    }
    const otras = ['omitidos', 'erroresSiesa', 'cancelados', 'bloqueados', 'reenviosOtraCorrida'].filter(k => (a[k] || []).length > 0);
    return { codigo: 0, mensajes: otras.length ? [`There are alerts (${otras.join(', ')}). Review the email and the log. The job is NOT marked red.`] : [] };
}

function resumirCorridaFruver(resultado, meta = {}) {
    const a = resultado.alertas || {};
    let estado;
    if ((resultado.fallos || 0) > 0 || (a.erroresGuardado || []).length > 0) estado = 'CON_FALLO';
    else if ((resultado.tiendas || 0) === 0 && (resultado.documentos || 0) === 0) estado = 'SIN_NEGATIVOS';
    else estado = 'PROCESADO';
    const partes = [`mode=${resultado.modo}`, `corrida=${resultado.corrida}`, `stores=${resultado.tiendas}`, `documents_ok=${resultado.documentos}`, `skipped=${(a.omitidos || []).length}`, `failures=${resultado.fallos}`];
    if (meta.filasInventario !== undefined && meta.filasInventario !== null) partes.push(`inventory_rows=${meta.filasInventario}`);
    if (resultado.abortada) partes.push('ABORTED');
    return {
        fecha: resultado.fecha, entorno: resultado.entorno, corrida: resultado.corrida, resultado: estado,
        tiendas: resultado.tiendas || 0, documentos: resultado.documentos || 0,
        omitidos: (a.omitidos || []).length, ambiguos: (a.ambiguos || []).length, fallos: resultado.fallos || 0,
        mensaje: partes.join(' | ').slice(0, 500), origen: meta.origen ?? null
    };
}

// ──────────────────────────────────────────────────────────
// Default I/O (lazy Supabase)
// ──────────────────────────────────────────────────────────
const getSupabase = () => require('./logger').supabase;

async function cargarDocsDefault({ entorno, desde, hasta }) {
    const TAM = 1000;
    const todas = [];
    for (let d = 0; ; d += TAM) {
        const { data, error } = await getSupabase().from(TABLA_DOCS).select('*')
            .eq('entorno', entorno).gte('fecha', desde).lte('fecha', hasta)
            .order('id', { ascending: true }).range(d, d + TAM - 1);
        if (error) throw Object.assign(new Error(`Could not read ${TABLA_DOCS}: ${error.message}`), { code: error.code });
        todas.push(...(data || []));
        if (!data || data.length < TAM) break;
    }
    return todas;
}

async function upsertDocs(filas) {
    const limpias = filas.map(({ id, created_at, ...resto }) => resto);
    const { error, status } = await getSupabase().from(TABLA_DOCS).upsert(limpias, { onConflict: CONFLICTO_DOCS });
    if (error) throw Object.assign(new Error(`Could not save to ${TABLA_DOCS}: ${error.message}`), { code: error.code, status });
}

// Plan persistence is INSERT-ONLY: a row that already exists (same unique key) is never overwritten by a plan, so a
// stale read or a concurrent run can never reset an OK/AMBIGUO document back to PLANNED. Only the sender updates state.
async function insertarPlan(filas) {
    const limpias = filas.map(({ id, created_at, ...resto }) => resto);
    const { error, status } = await getSupabase().from(TABLA_DOCS).upsert(limpias, { onConflict: CONFLICTO_DOCS, ignoreDuplicates: true });
    if (error) throw Object.assign(new Error(`Could not save to ${TABLA_DOCS}: ${error.message}`), { code: error.code, status });
}

async function insertarCorridaDefault(fila) {
    const { error } = await getSupabase().from(TABLA_CORRIDAS).insert(fila);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
}

async function notificarDefault(resultado) {
    if (typeof notifier.sendTransformacionFruverNotification !== 'function') return;
    await notifier.sendTransformacionFruverNotification(resultado);
}

const DEPS_POR_DEFECTO = {
    leerInventario: leerInventarioDefault,
    cargarDocs: cargarDocsDefault,
    guardarDoc: (fila) => upsertDocs([fila]),
    guardarLote: insertarPlan,
    insertarCorrida: insertarCorridaDefault,
    enviar: enviarDefault,
    notificar: notificarDefault,
    esperar: (ms) => new Promise(r => setTimeout(r, ms))
};

function registrarCorridaFruver(fila, deps = {}) {
    return registrarCorrida(fila, {
        insertar: deps.insertarCorrida || insertarCorridaDefault,
        ...(deps.esperar ? { esperar: deps.esperar } : {})
    });
}

// ──────────────────────────────────────────────────────────
// Main flow
// ──────────────────────────────────────────────────────────
async function transformacionFruver(opciones = {}, depsInyectadas = {}) {
    const deps = { ...DEPS_POR_DEFECTO, ...depsInyectadas };
    const ahora = opciones.ahora || new Date();
    const hoy = ahoraBogota(ahora);
    const fecha = (opciones.fecha || process.env.TRANSF_FECHA || hoy.fecha || fechaBogota()).toString().trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new Error(`Invalid date "${fecha}" (expected YYYY-MM-DD).`);
    if (fecha > hoy.fecha) throw Object.assign(new Error(`Future date ${fecha} (today in Bogota is ${hoy.fecha}): not processed.`), { codigo: 'VALIDACION_FECHA' });
    const dryRun = opciones.dryRun !== undefined ? opciones.dryRun === true : ['1', 'true'].includes((process.env.TRANSF_DRY_RUN || '').toLowerCase());
    const config = leerConfig(opciones);
    const corrida = resolverCorrida({ explicita: config.corridaExplicita, manual: config.manual, minutosBogota: hoy.minutos });
    const modo = fecha === hoy.fecha ? 'PLANIFICAR' : 'SOLO_REANUDAR';

    console.log('==========================================');
    console.log('FRUVER PLATANO NEGATIVE TRANSFORMATION (one CEI + one CSA per store)');
    console.log(`   Date=${fecha} | Corrida=${corrida} | Entorno=${ENTORNO} | Mode=${modo} | DryRun=${dryRun ? 'YES' : 'no'}`);
    console.log(`   Excluded bodegas=${[...config.bodegasExcluidas].join(',') || '(none)'} | Business unit=${config.unidadNegocio}`);
    console.log('==========================================');
    if (config.cos.length > 0) console.log(`   CO filter active: only CO ${config.cos.join(', ')}.`);

    const alertas = {
        erroresSiesa: [], ambiguos: [], erroresGuardado: [], bloqueados: [], cancelados: [], omitidos: [],
        desbalanceadas: [], pendientesDiaPrevio: [], reenviosOtraCorrida: []
    };
    const detalle = [];
    const guardar = async (fila) => { if (!dryRun) await guardarConReintento(fila, deps.guardarDoc, deps.esperar); };

    // 1) Stored documents of the lookback window. Without them nothing is sent (could duplicate).
    const desde = restarDias(fecha, config.diasReanudar);
    let cargados = [];
    try {
        cargados = await deps.cargarDocs({ entorno: ENTORNO, desde, hasta: fecha });
    } catch (e) {
        if (!dryRun) {
            const faltante = e && (e.code === '42P01' || /relation .* does not exist|could not find the table/i.test(String(e.message || '')));
            throw faltante ? Object.assign(new Error(`Table ${TABLA_DOCS} is missing: apply migration 011 before running.`), { code: 'MIGRACION_011' }) : e;
        }
        console.warn(`[dry-run] Could not read stored documents (${e.message}). Assuming none.`);
    }

    // 2) Resume decisions (SENDING -> AMBIGUO, stale plans of other runs -> CANCELADO).
    const reanudacion = planificarReanudacionFruver({ docs: cargados.filter(d => fechaCorta(d.fecha) <= fecha), fecha, corrida, ahora: new Date() });
    for (const fila of reanudacion.cambios) await guardar(fila);
    alertas.ambiguos.push(...reanudacion.ambiguos);
    alertas.cancelados.push(...reanudacion.cancelados);
    alertas.pendientesDiaPrevio.push(...reanudacion.pendientes);
    for (const a of reanudacion.ambiguos) console.error(`   ${a.tipo_dto} CO ${a.co} ${a.bodega} was SENDING: now AMBIGUO (not resent).`);
    let actuales = reanudacion.docs;

    // 3) Plan (only when the target date is today).
    let inventarioStats = null;
    let nuevos = [];
    if (modo === 'PLANIFICAR') {
        const inv = await deps.leerInventario(config.queryInventario);
        const { filas: inventario, descartadas } = mapearInventario(inv.filas, {});
        inventarioStats = { filas: inv.filas.length, paginas: inv.paginas, descartadas };
        console.log(`   Inventory: ${inv.filas.length} rows in ${inv.paginas} page(s) (${descartadas} discarded as unparseable).`);
        const plan = planificarFruver({
            inventario, fecha, corrida, entorno: ENTORNO, previos: actuales,
            unidadNegocio: config.unidadNegocio, bodegasExcluidas: config.bodegasExcluidas, cos: config.cos
        });
        alertas.omitidos = plan.omitidos;
        const iso = new Date().toISOString();
        nuevos = plan.documentos.map(d => ({ ...d, status: 'PLANNED', intentos: 0, respuesta: null, error: null, updated_at: iso }));
        console.log(`   Plan: ${nuevos.length / 2} store(s), ${nuevos.length} document(s), ${plan.omitidos.length} skipped, ${plan.ignorados.length} already planned in this corrida.`);
        for (const o of plan.omitidos) console.warn(`   SKIPPED CO ${o.co} ${o.bodega}: ${o.motivo} (qty ${o.cantidad}) ${o.detalle}`);
        // The whole plan (CEI+CSA pairs) is persisted BEFORE any send. A failure throws: nothing sent.
        if (!dryRun && nuevos.length > 0) {
            await deps.guardarLote(nuevos);
            // Re-read what is really stored: rows that already existed (insert-only) keep their real state, so
            // an OK document is never resent because of a stale in-memory PLANNED copy.
            const recargados = await deps.cargarDocs({ entorno: ENTORNO, desde, hasta: fecha });
            actuales = planificarReanudacionFruver({ docs: recargados.filter(d => fechaCorta(d.fecha) <= fecha), fecha, corrida, ahora: new Date() }).docs;
        } else {
            actuales = [...actuales, ...nuevos];
        }
    } else {
        console.log('   Resume-only mode (past date): inventory is not queried and nothing new is planned.');
    }

    // 4) Send / resume store by store (CEI first, CSA only after the CEI is OK).
    const porTienda = new Map();
    for (const d of actuales) {
        const k = `${fechaCorta(d.fecha)}|${d.corrida}|${d.co}|${d.bodega}`;
        if (!porTienda.has(k)) porTienda.set(k, { cei: null, csa: null });
        porTienda.get(k)[d.tipo_dto === 'CEI' ? 'cei' : 'csa'] = d;
    }
    const permitidos = config.cos.map(normCo);
    const tiendas = [...porTienda.values()]
        .filter(t => t.cei && (fechaCorta(t.cei.fecha) === fecha))
        .filter(t => permitidos.length === 0 || permitidos.includes(normCo(t.cei.co)))
        .sort((a, b) => a.cei.corrida.localeCompare(b.cei.corrida) || a.cei.co.localeCompare(b.cei.co, 'en', { numeric: true }) || a.cei.bodega.localeCompare(b.cei.bodega, 'en', { numeric: true }));

    const depsEnvio = { guardar: deps.guardarDoc, enviar: deps.enviar, esperar: deps.esperar, log: (m) => console.log(`   ${m}`) };
    const resultados = [];
    let abortada = false;
    for (const t of tiendas) {
        if (abortada) break;
        const pendiente = (d) => d && ESTADOS_ENVIABLES.has(d.status);
        if (!pendiente(t.cei) && !pendiente(t.csa)) continue;
        if (dryRun) {
            for (const d of [t.cei, t.csa].filter(pendiente)) {
                console.log(`   [dry-run] ${d.tipo_dto} CO ${d.co} bodega ${d.bodega}: item ${d.lineas[0].item} qty ${d.cantidad_total} ${d.lineas[0].um} cost ${d.lineas[0].costo}\n${JSON.stringify(d.payload, null, 2)}`);
                detalle.push({ ...idDoc(d), cantidad_total: d.cantidad_total, resultado: 'DRY_RUN', error: null });
            }
            continue;
        }
        const ceiEnviable = pendiente(t.cei);
        const csaEnviable = pendiente(t.csa);
        console.log(`   Store CO ${t.cei.co} bodega ${t.cei.bodega} [${t.cei.corrida}]: CEI ${t.cei.status}${t.csa ? `, CSA ${t.csa.status}` : ''}`);
        const r = await enviarTienda(t, depsEnvio);

        for (const [res, enviable] of [[r.cei, ceiEnviable], [r.csa, csaEnviable]]) {
            if (!res || !enviable) continue;
            const d = res.doc;
            const id = idDoc(d);
            resultados.push({ status: res.status, posts: res.posts });
            for (const e of res.erroresGuardado) alertas.erroresGuardado.push({ ...id, ...e });
            if (res.status === 'ERROR') {
                console.error(`   ${d.tipo_dto} CO ${d.co} ${d.bodega} rejected by Siesa: ${d.error}`);
                alertas.erroresSiesa.push({ ...id, error: d.error });
            } else if (res.status === 'AMBIGUO') {
                const motivo = d.error || 'POST accepted but its result could not be saved';
                console.error(`   ${d.tipo_dto} CO ${d.co} ${d.bodega} outcome AMBIGUO: ${motivo}. ${INSTRUCCION_AMBIGUO}.`);
                alertas.ambiguos.push({ ...id, error: motivo, previo: false });
            } else {
                console.log(`   ${d.tipo_dto} CO ${d.co} ${d.bodega} ${res.status}.`);
            }
            detalle.push({ ...idDoc(d), cantidad_total: d.cantidad_total, resultado: res.status, error: d.error ?? null });
        }
        // A CSA of an earlier slot resent now (its CEI was OK): make it visible with slot of origin, store and qty.
        if (csaEnviable && r.csa && t.csa.corrida !== corrida) {
            alertas.reenviosOtraCorrida.push({
                ...idDoc(t.csa), corridaActual: corrida, cantidad: t.csa.cantidad_total, resultado: r.csa.status
            });
            console.log(`   CSA of corrida ${t.csa.corrida} resent in corrida ${corrida}: CO ${t.csa.co} ${t.csa.bodega} qty ${t.csa.cantidad_total} -> ${r.csa.status}`);
        }
        if (r.bloqueo && csaEnviable) {
            alertas.bloqueados.push({ ...idDoc(t.csa), cantidad: t.csa.cantidad_total, motivo: `${r.bloqueo}; CSA not sent.`, causa: r.bloqueo });
        }
        // Unbalanced store: MADURO entered but VERDE not exited (needs a human or the next run of this corrida).
        if (r.cei.status === 'OK' && r.csa && r.csa.status !== 'OK') {
            alertas.desbalanceadas.push({ ...idDoc(t.csa), estadoCsa: r.csa.status, motivo: 'CEI OK but CSA not OK: MADURO entered without the VERDE exit.' });
        }
        if (r.abortada) abortada = true;
    }
    if (abortada) console.error('Run aborted: remaining stores were not processed.');

    const sistemico = resultados.filter(x => x.posts >= 1).length >= 1 && resultados.filter(x => x.posts >= 1).every(x => x.status === 'ERROR');
    if (sistemico) console.error('SYSTEMIC FAILURE: every document sent in this run ended in ERROR. The job is RED.');
    const documentos = detalle.filter(d => d.resultado === 'OK').length;
    const fallos = calcularFallosFruver({ alertas, sistemico });
    const nTiendas = new Set(nuevos.map(d => `${d.co}|${d.bodega}`)).size;
    console.log(`\nSUMMARY ${fecha} [${corrida}]: new stores=${nTiendas} | docs sent OK=${documentos} | failures=${fallos} | skipped=${alertas.omitidos.length}`);

    const resultado = {
        fecha, corrida, entorno: ENTORNO, dryRun, modo, tiendas: nTiendas, documentos, fallos, abortada, sistemico,
        inventario: inventarioStats, detalle, alertas
    };
    if (dryRun) {
        console.log('DRY-RUN: nothing was sent to Siesa, nothing was written to Supabase and no email is sent.');
    } else {
        try { await deps.notificar(resultado); } catch (e) { console.error(`Notification error: ${e.message}`); }
        try {
            await registrarCorridaFruver({
                ...resumirCorridaFruver(resultado, { filasInventario: inventarioStats ? inventarioStats.filas : null, origen: process.env.GITHUB_EVENT_NAME || 'local' }),
                ...trazaGithub(process.env)
            }, deps);
        } catch (e) {
            console.warn(`Could not build the run record: ${e.message}`);
        }
    }
    return resultado;
}

module.exports = {
    transformacionFruver, registrarCorridaFruver, resumirCorridaFruver, calcularFallosFruver, decidirSalidaFruver,
    leerConfig, ENTORNO
};
