// Pure planner for the "fruver platano negativo" transformation job.
// No I/O, no env access, no network: everything comes in through arguments so it can be tested in isolation.
//
// Rule: in every (co, bodega) where MADURO (0189646) availability is negative, enter |negative| of MADURO (CEI)
// valued at the VERDE (0179773) unit cost of the same store, and exit the same quantity of VERDE (CSA).
// The full negative is transformed even if VERDE becomes negative (no capping by VERDE stock).

const { DOC_ENTRADA, DOC_SALIDA, UNIDADES, aUnidadesCeil, normCo, parsearCosFiltro } = require('./transformacionNegativosPlan');

const ITEM_MADURO = 189646;   // 0189646 PLATANO MADURO EXTRA KILO
const ITEM_VERDE = 179773;    // 0179773 PLATANO VERDE EXTRA KILO
const UNIDAD_NEGOCIO_POR_DEFECTO = '002';
const BODEGAS_EXCLUIDAS_POR_DEFECTO = ['PV009'];
const NOTA_BASE = 'Transformacion fruver platano negativo'; // no accents: same convention as the other flows
const NOTA_MAX = 100;

const ESTADOS_BLOQUEAN = new Set(['SENDING', 'AMBIGUO']);

const norm = (v) => (v ?? '').toString().trim();

// Item codes may arrive as 189646, "189646" or "0189646": compare as integers. Anything else is NaN.
function normalizarItem(v) {
    const t = norm(v);
    if (!/^\d+$/.test(t)) return NaN;
    return Number(t);
}

function padItem(id) {
    return String(id).trim().padStart(7, '0');
}

function formatDecimal(number) {
    if (number === null || number === undefined) return '000000000000000.0000';
    return parseFloat(number).toFixed(4).padStart(20, '0');
}

function costoValido(c) {
    const n = Number(c);
    return c !== null && c !== undefined && c !== '' && Number.isFinite(n) && n > 0;
}

// Bodega exclusions (env TRANSF_FRUVER_BODEGAS_EXCLUIDAS): comma list or array, compared upper-cased.
// `undefined`/blank -> default list. A configured list REPLACES the default (explicit business decision).
function parsearBodegasExcluidas(valor) {
    if (valor === undefined || valor === null || (typeof valor === 'string' && valor.trim() === '')) {
        return new Set(BODEGAS_EXCLUIDAS_POR_DEFECTO.map(b => b.toUpperCase()));
    }
    const lista = Array.isArray(valor) ? valor : String(valor).split(',');
    return new Set(lista.map(norm).filter(Boolean).map(b => b.toUpperCase()));
}

// Run slot ("corrida"): explicit value wins. A MANUAL run without a label gets a distinct label 'M' + HHmm (Bogota),
// e.g. 'M1612', so it can never take over the 1540/2200 slots of the scheduled runs (the GitHub workflow sets
// TRANSF_FRUVER_MANUAL=true on every workflow_dispatch). Only when neither is given (local/runner use without the
// workflow) the slot is derived from the clock: before 18:00 COT = '1540', otherwise '2200'.
function resolverCorrida({ explicita, manual = false, minutosBogota } = {}) {
    const e = norm(explicita);
    if (e !== '') {
        if (!/^[A-Za-z0-9]{1,8}$/.test(e)) throw new Error(`Invalid run slot "${e}": expected 1-8 alphanumeric characters.`);
        return e;
    }
    if (!Number.isFinite(minutosBogota)) throw new Error('Cannot derive the run slot: Bogota minutes are not available.');
    if (manual) {
        const hh = String(Math.floor(minutosBogota / 60)).padStart(2, '0');
        const mm = String(minutosBogota % 60).padStart(2, '0');
        return `M${hh}${mm}`;
    }
    return minutosBogota < 18 * 60 ? '1540' : '2200';
}

function notaDocumento(def, fecha, co, bodega) {
    return `${NOTA_BASE} ${fecha} CO ${co} BOD ${bodega}`.slice(0, NOTA_MAX);
}

function resumenLineas(lineas = []) {
    const activas = lineas.filter(l => l.estado === 'ACTIVA');
    const unidades = activas.reduce((acc, l) => acc + Math.round(Number(l.cantidad) * UNIDADES), 0);
    return { cantidad_total: unidades / UNIDADES, lineas_activas: activas.length };
}

// Single-line payload of one document (same connector shape as the negativos/carnes flows).
function construirPayloadDocumento({ def, fecha, co, bodega, linea, unidadNegocio, nota }) {
    return {
        Documentos: [{
            'TIPO_DTO': def.tipoDto,
            'FECHA_DOCUMENTO=8 (AAAAMMDD)': fecha.replace(/-/g, ''),
            'CLASE_DTO': def.claseDto,
            'NOTA': nota,
            'CONCEPTO': def.concepto
        }],
        Movimientos: [{
            'TIPO_DTO': def.tipoDto,
            'CONSECUTIVO': '0',
            'NRO_REGISTRO': '1',
            'BODEGA': bodega,
            'CONCEPTO': def.concepto,
            'MOTIVO': def.motivo,
            'CENTRO_OPERA_MOVIMIENTO': co,
            'UNIDAD_MEDIDA': linea.um,
            'CANTIDAD': formatDecimal(linea.cantidad),
            'ITEM': padItem(linea.item),
            'UNIDAD_NEGOCIO': unidadNegocio,
            'COSTO_PROMEDIO_UNITARIO': formatDecimal(linea.costo)
        }]
    };
}

function armarDocumento({ def, entorno, fecha, corrida, co, bodega, linea, unidadNegocio }) {
    const lineas = [linea];
    return {
        entorno, fecha, corrida, co, bodega, tipo_dto: def.tipoDto,
        lineas, ...resumenLineas(lineas),
        payload: construirPayloadDocumento({ def, fecha, co, bodega, linea, unidadNegocio, nota: notaDocumento(def, fecha, co, bodega) })
    };
}

// inventario: [{ co, bodega, item, disponible, costo, um }]  (item may be number or zero padded string)
// previos:    stored document rows (same entorno) of the lookback window, AFTER the resume decisions
// Returns { documentos, omitidos, ignorados }  (ignorados = stores already planned in this same corrida)
function planificarFruver({
    inventario = [], fecha, corrida, entorno, previos = [],
    unidadNegocio = UNIDAD_NEGOCIO_POR_DEFECTO, bodegasExcluidas, cos
} = {}) {
    if (!fecha || !corrida || !entorno) throw new Error('planificarFruver requires fecha, corrida and entorno.');
    const excluidas = bodegasExcluidas instanceof Set ? bodegasExcluidas : parsearBodegasExcluidas(bodegasExcluidas);
    const cosPermitidos = new Set(parsearCosFiltro(cos).map(normCo));

    // Inventory rows of the two items only, one per (co, bodega, item). Conflicting duplicates are ambiguous.
    const filas = new Map();
    const conflictivos = new Set();
    for (const r of inventario) {
        const item = normalizarItem(r.item);
        if (item !== ITEM_MADURO && item !== ITEM_VERDE) continue;
        const disp = Number(r.disponible);
        if (r.disponible === null || r.disponible === undefined || norm(r.disponible) === '' || !Number.isFinite(disp)) continue;
        const co = norm(r.co);
        const bodega = norm(r.bodega);
        const k = `${co}|${bodega}|${item}`;
        const fila = { co, bodega, item, disp, costo: r.costo, um: norm(r.um) };
        const previa = filas.get(k);
        if (!previa) { filas.set(k, fila); continue; }
        const igual = previa.disp === fila.disp && Number(previa.costo) === Number(fila.costo) && previa.um.toUpperCase() === fila.um.toUpperCase();
        if (!igual) conflictivos.add(k);
    }

    const yaPlanificadas = new Set();   // same fecha + same corrida: a retry resumes, never re-plans
    const bloqueadas = new Set();       // possibly-posted document of this fecha (any corrida)
    for (const d of previos) {
        const f = norm(d.fecha).slice(0, 10);
        if (f !== fecha) continue;
        const kt = `${norm(d.co)}|${norm(d.bodega)}`;
        if (norm(d.corrida) === corrida) yaPlanificadas.add(kt);
        if (ESTADOS_BLOQUEAN.has(d.status)) bloqueadas.add(kt);
    }

    const maduros = [...filas.values()].filter(f => f.item === ITEM_MADURO && f.disp < 0)
        .sort((a, b) => a.co.localeCompare(b.co, 'en', { numeric: true }) || a.bodega.localeCompare(b.bodega, 'en', { numeric: true }));

    const documentos = [];
    const omitidos = [];
    const ignorados = [];
    for (const m of maduros) {
        const base = { co: m.co, bodega: m.bodega };
        if (excluidas.has(m.bodega.toUpperCase())) continue;
        if (cosPermitidos.size > 0 && !cosPermitidos.has(normCo(m.co))) continue;
        const kt = `${m.co}|${m.bodega}`;
        if (yaPlanificadas.has(kt)) { ignorados.push(base); continue; }

        const q = aUnidadesCeil(m.disp);
        if (q === 0) continue;
        const cantidad = q / UNIDADES;
        const omitir = (motivo, detalle) => omitidos.push({ ...base, motivo, cantidad, detalle });

        if (conflictivos.has(`${m.co}|${m.bodega}|${ITEM_MADURO}`) || conflictivos.has(`${m.co}|${m.bodega}|${ITEM_VERDE}`)) {
            omitir('INVENTARIO_DUPLICADO', 'Conflicting inventory rows for MADURO/VERDE in this store; skipped.');
            continue;
        }
        if (bloqueadas.has(kt)) {
            omitir('BLOQUEADO_PREVIO', 'A document of this date is SENDING/AMBIGUO for this store; verify it in Siesa before transforming again.');
            continue;
        }
        const verde = filas.get(`${m.co}|${m.bodega}|${ITEM_VERDE}`);
        if (!verde) { omitir('VERDE_SIN_FILA', 'No VERDE inventory row in this store: cost unknown, nothing sent.'); continue; }
        if (!costoValido(verde.costo)) { omitir('VERDE_SIN_COSTO', 'VERDE unit cost is missing or zero: MADURO is never entered at cost 0, nothing sent.'); continue; }
        if (!m.um || !verde.um) { omitir('UM_FALTANTE', 'MADURO or VERDE row has no UM; nothing sent.'); continue; }
        if (m.um.toUpperCase() !== verde.um.toUpperCase()) {
            omitir('UM_DISTINTA', `MADURO UM ${m.um} differs from VERDE UM ${verde.um}; nothing sent.`);
            continue;
        }

        const comunes = { entorno, fecha, corrida, co: m.co, bodega: m.bodega, unidadNegocio };
        const costo = Number(verde.costo);
        const linea = (item, um) => ({ nro: 1, item, um, costo, cantidad, disponible_snapshot: item === ITEM_MADURO ? m.disp : verde.disp, estado: 'ACTIVA' });
        documentos.push(armarDocumento({ ...comunes, def: DOC_ENTRADA, linea: linea(ITEM_MADURO, m.um) }));
        // CSA carries the VERDE cost too: the connector requires COSTO_PROMEDIO_UNITARIO on every movement.
        documentos.push(armarDocumento({ ...comunes, def: DOC_SALIDA, linea: linea(ITEM_VERDE, verde.um) }));
    }
    return { documentos, omitidos, ignorados };
}

// ──────────────────────────────────────────────────────────
// Resume decisions (pure). docs: stored rows of the lookback window.
// 1) SENDING left by a crashed run -> AMBIGUO (never resent).
// 2) A store whose CEI is not OK and that belongs to ANOTHER corrida (earlier slot or earlier day): its pending
//    CEI/CSA (ERROR, or PLANNED without attempts) -> CANCELADO. Inventory is re-read each run, so a stale plan
//    must not be sent. Same-corrida documents are NOT cancelled: they are the retry of this very slot.
// 3) A pending CSA whose CEI is OK on a PRIOR day is reported (CSA_PENDIENTE) and never resent.
// ──────────────────────────────────────────────────────────
const fechaCorta = (f) => String(f).slice(0, 10);
const cancelable = (d) => d.status === 'ERROR' || (d.status === 'PLANNED' && (d.intentos || 0) === 0);

function planificarReanudacionFruver({ docs = [], fecha, corrida, ahora = new Date() } = {}) {
    const iso = ahora.toISOString();
    const filas = docs.map(d => ({ ...d, fecha: fechaCorta(d.fecha) }));
    const cambiados = new Set();
    const ambiguos = [];
    const cancelados = [];
    const pendientes = [];

    for (let i = 0; i < filas.length; i++) {
        if (filas[i].status !== 'SENDING') continue;
        filas[i] = { ...filas[i], status: 'AMBIGUO', updated_at: iso, error: 'AMBIGUO: left in SENDING by a previous run (crash or failed save). verify manually in Siesa whether the document exists before resending.' };
        cambiados.add(i);
        ambiguos.push({ fecha: filas[i].fecha, corrida: filas[i].corrida, co: filas[i].co, bodega: filas[i].bodega, tipo_dto: filas[i].tipo_dto, error: filas[i].error, previo: true });
    }

    const porTienda = new Map();
    filas.forEach((d, i) => {
        const k = `${d.fecha}|${d.corrida}|${d.co}|${d.bodega}`;
        if (!porTienda.has(k)) porTienda.set(k, []);
        porTienda.get(k).push(i);
    });
    for (const indices of porTienda.values()) {
        const iCei = indices.find(i => filas[i].tipo_dto === 'CEI');
        if (iCei === undefined) continue;
        const cei = filas[iCei];
        const mismaCorrida = cei.fecha === fecha && cei.corrida === corrida;
        if (mismaCorrida) continue;
        if (cei.status === 'OK') {
            const iCsa = indices.find(i => filas[i].tipo_dto === 'CSA');
            const csa = iCsa === undefined ? null : filas[iCsa];
            if (csa && cei.fecha < fecha && (csa.status === 'ERROR' || csa.status === 'PLANNED')) {
                pendientes.push({ fecha: csa.fecha, corrida: csa.corrida, co: csa.co, bodega: csa.bodega, tipo_dto: 'CSA', estado: csa.status });
            }
            continue;
        }
        if (!cancelable(cei)) continue;
        for (const i of indices.filter(j => cancelable(filas[j]))) {
            const previo = filas[i].status;
            filas[i] = { ...filas[i], status: 'CANCELADO', updated_at: iso, error: 'CANCELADO: document of an earlier run not sent and CEI not OK.' };
            cambiados.add(i);
            cancelados.push({ fecha: filas[i].fecha, corrida: filas[i].corrida, co: filas[i].co, bodega: filas[i].bodega, tipo_dto: filas[i].tipo_dto, estadoPrevio: previo });
        }
    }
    return { docs: filas, cambios: [...cambiados].sort((a, b) => a - b).map(i => filas[i]), ambiguos, cancelados, pendientes };
}

module.exports = {
    ITEM_MADURO, ITEM_VERDE, UNIDAD_NEGOCIO_POR_DEFECTO, BODEGAS_EXCLUIDAS_POR_DEFECTO, NOTA_BASE,
    DOC_ENTRADA, DOC_SALIDA,
    normalizarItem, padItem, formatDecimal, costoValido, parsearBodegasExcluidas, resolverCorrida,
    notaDocumento, resumenLineas, construirPayloadDocumento, planificarFruver, planificarReanudacionFruver
};
