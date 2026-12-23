/**
 * kitsSalidas.js — I/O por defecto de las salidas de componentes de kits (Supabase + Siesa).
 * ============================================================================
 * Todo se carga de forma perezosa (Supabase, axios, transformacionCarnes) para que ajusteCostos
 * pueda probarse inyectando estas funciones, sin credenciales ni red.
 *
 * La máquina de estados por documento (PLANNED|ERROR -> SENDING -> OK | ERROR | AMBIGUO) es la del
 * flujo fruver (`enviarDocumento` de transformacionFruverEnvio.js): se persiste el payload exacto
 * ANTES del POST y un resultado ambiguo (timeout, sin respuesta, 5xx sin detalle) NUNCA se reenvía.
 */
const axios = require('axios');
const { enviarDocumento } = require('../transformacionFruverEnvio');
const { guardarConReintento } = require('../transformacionNegativosEnvio');
const { reducirPorFaltantes, resumenSalida } = require('./kitsPlan');

const MAX_RONDAS_FALTANTE_CSA = 5;   // reintentos reduciendo líneas cuando Siesa reporta "Faltante Inv."
const TABLA_SALIDAS = 'sps_kits_salidas';
const CONFLICTO_SALIDAS = 'entorno,fecha,co,bodega,ronda';
const TABLA_KITS = 'carnes_kits';
const TABLA_COMPONENTES = 'carnes_kit_componentes';

const getSupabase = () => require('../logger').supabase;

const esTablaFaltante = (e) => !!e && (
    e.code === '42P01' || e.code === 'PGRST205'
    || /relation .* does not exist|could not find the table/i.test(String(e.message || ''))
);

// Clasifica el error de un POST a Siesa. Copia de `clasificarErrorSiesa` de transformacionCarnes.js (misma regla),
// duplicada aquí para no importar ese módulo: imprime un banner con ENTORNO_SIESA_TRANSF=QA que confunde en los logs de PROD.
//   DEFINITIVO (Siesa rechazó, el documento NO se creó): hay respuesta Y (status 4xx O detalle estructurado no vacío).
//   AMBIGUO (no sabemos si Siesa lo creó): sin respuesta, timeout, ECONNRESET, 5xx sin detalle estructurado.
function clasificarErrorSiesa(error) {
    const response = error && error.response;
    const data = response && response.data;
    const detalleEstructurado = !!data && Array.isArray(data.detalle) && data.detalle.length > 0;
    const status = response ? Number(response.status) : null;
    const definitivo = !!response && ((status >= 400 && status <= 499) || detalleEstructurado);

    let mensaje = error && error.message ? error.message : String(error);
    if (data) {
        mensaje = detalleEstructurado
            ? data.detalle.map((d) => [d.f_detalle, d.f_valor].filter(Boolean).join(' ')).join(' | ')
            : (typeof data === 'string' ? data : JSON.stringify(data));
    }
    return { ok: false, ambiguo: !definitivo, respuesta: data || null, mensaje };
}

// Lee los kits ACTIVOS y sus componentes. `select('*')` tolera que costo_inicial (migración 057) aún no exista.
async function cargarKitsDefault() {
    const sb = getSupabase();
    const { data: kits, error: errKits } = await sb.from(TABLA_KITS).select('*').eq('activo', true);
    if (errKits) throw new Error(`No se pudo leer ${TABLA_KITS}: ${errKits.message}`);
    if (!kits || kits.length === 0) return { kits: [], componentes: [] };
    const { data: componentes, error: errComp } = await sb.from(TABLA_COMPONENTES).select('*').in('kit_id', kits.map((k) => k.id));
    if (errComp) throw new Error(`No se pudo leer ${TABLA_COMPONENTES}: ${errComp.message}`);
    return { kits, componentes: componentes || [] };
}

async function cargarSalidasDefault({ entorno, desde, hasta }) {
    const TAM = 1000;
    const todas = [];
    for (let d = 0; ; d += TAM) {
        const { data, error } = await getSupabase().from(TABLA_SALIDAS).select('*')
            .eq('entorno', entorno).gte('fecha', desde).lte('fecha', hasta)
            .order('id', { ascending: true }).range(d, d + TAM - 1);
        if (error) throw Object.assign(new Error(`No se pudo leer ${TABLA_SALIDAS}: ${error.message}`), { code: error.code });
        todas.push(...(data || []));
        if (!data || data.length < TAM) break;
    }
    // Filas abiertas MÁS VIEJAS que la ventana: no se reenvían, pero deben seguir reportadas hasta resolverlas a mano.
    const { data: viejas, error: errViejas } = await getSupabase().from(TABLA_SALIDAS).select('*')
        .eq('entorno', entorno).lt('fecha', desde).in('status', ['PLANNED', 'SENDING', 'ERROR', 'AMBIGUO'])
        .order('id', { ascending: true }).limit(1000);
    if (errViejas) throw Object.assign(new Error(`No se pudo leer ${TABLA_SALIDAS}: ${errViejas.message}`), { code: errViejas.code });
    todas.push(...(viejas || []));
    return todas;
}

const sinIdentidad = ({ id, created_at, ...resto }) => resto;

// Actualiza/crea UNA fila (cambios de estado). Solo el emisor cambia estados.
async function guardarSalidaDefault(fila) {
    const { error } = await getSupabase().from(TABLA_SALIDAS).upsert(sinIdentidad(fila), { onConflict: CONFLICTO_SALIDAS });
    if (error) throw Object.assign(new Error(`No se pudo guardar en ${TABLA_SALIDAS}: ${error.message}`), { code: error.code });
}

// El plan se INSERTA (nunca upsert): si la llave ya existe falla y no se envía la entrada del kit.
async function insertarPlanDefault(filas) {
    const { error } = await getSupabase().from(TABLA_SALIDAS).insert(filas.map(sinIdentidad));
    if (error) throw Object.assign(new Error(`No se pudo guardar el plan en ${TABLA_SALIDAS}: ${error.message}`), { code: error.code });
}

// Crea el POST al conector de transformaciones (mismo 259946 del chicharrón) en el entorno de ESCRITURA
// de ajusteCostos (COSTOS_ENTORNO), no en el de ENTORNO_SIESA_TRANSF.
function crearEnviarCsa({ urlSiesa, headers }) {
    return async function enviarCsa(payload) {
        try {
            const r = await axios.post(urlSiesa, payload, { headers: headers(), timeout: 120000 });
            return { ok: true, ambiguo: false, respuesta: r.data, mensaje: (r.data && r.data.mensaje) || 'OK' };
        } catch (error) {
            return clasificarErrorSiesa(error);
        }
    };
}

function crearIOKits({ urlSiesa, headers }) {
    return {
        cargarKits: cargarKitsDefault,
        cargarSalidas: cargarSalidasDefault,
        guardarSalida: guardarSalidaDefault,
        insertarPlan: insertarPlanDefault,
        enviarCsa: crearEnviarCsa({ urlSiesa, headers }),
        esperar: (ms) => new Promise((r) => setTimeout(r, ms))
    };
}

// Safety net del CSA: si Siesa rechaza con "Item sin cantidad disponible ... Faltante Inv.: X" (el stock leído estaba
// desactualizado) se RESTA el faltante de esa línea (se quita si llega a 0) y se reintenta, hasta `maxRondas` veces.
// `enviarUno(payload)` hace un POST y devuelve { ok, ambiguo, respuesta, mensaje } (nunca lanza).
// `activas` = líneas ACTIVA alineadas con payload.Movimientos (se actualizan en paralelo: enviada/pendiente).
// `antesDeReintentar(payload)` (opcional, async) persiste el payload reducido ANTES de cada reintento: lo guardado
// siempre refleja lo que realmente se envía. Si falla, NO se reintenta (el rechazo previo fue definitivo).
// Devuelve el resultado del último POST más { cambios, sinStock }; sinStock = todas las líneas llegaron a 0 y no se envió nada.
async function enviarConFaltantes(payload, activas, enviarUno, { maxRondas = MAX_RONDAS_FALTANTE_CSA, log = () => {}, bodega = null, antesDeReintentar = null } = {}) {
    const cambios = [];
    for (let ronda = 0; ; ronda++) {
        const res = await enviarUno(payload);
        if (res.ok || res.ambiguo || ronda >= maxRondas) return { ...res, cambios, sinStock: false };
        const detalle = res.respuesta && Array.isArray(res.respuesta.detalle) ? res.respuesta.detalle : null;
        const nuevos = detalle ? reducirPorFaltantes(payload, detalle, activas, bodega) : [];
        if (nuevos.length === 0) return { ...res, cambios, sinStock: false };   // no es un faltante corregible
        cambios.push(...nuevos);
        nuevos.forEach((c) => log(`CSA item ${c.item}: faltan ${c.faltante} → cantidad ${c.anterior} → ${c.nueva}. Reintentando...`));
        if (payload.Movimientos.length === 0) {
            return { ok: false, ambiguo: false, respuesta: res.respuesta, mensaje: 'Sin stock: Siesa rechazó todas las líneas por faltante de inventario.', cambios, sinStock: true };
        }
        if (antesDeReintentar) {
            try {
                await antesDeReintentar(payload);
            } catch (e) {
                return { ...res, mensaje: `${res.mensaje} (no se reintentó: no se pudo guardar el payload reducido: ${e.message})`, cambios, sinStock: false, falloGuardado: e.message };
            }
        }
    }
}

// Envía UNA fila (PLANNED|ERROR) con la máquina de estados compartida y el safety net de faltantes.
// Devuelve { status, doc, posts, abortada, erroresGuardado, faltantes: { cambios, sinStock, payload, lineas } }.
// Si hubo reducciones, la fila final guarda el payload/líneas realmente enviados (y SIN_STOCK si nada salió);
// el resultado de ese guardado también alimenta `erroresGuardado`/`abortada`.
async function enviarSalida(fila, io, log = () => {}) {
    const lineas = JSON.parse(JSON.stringify(fila.lineas || []));
    const activas = lineas.filter((l) => l.estado === 'ACTIVA');
    const clonar = (x) => JSON.parse(JSON.stringify(x));
    const registro = { cambios: [], sinStock: false, payload: null, lineas };
    const guardarFila = (extra) => guardarConReintento({ ...fila, ...extra, lineas: clonar(lineas), ...resumenSalida(lineas), updated_at: new Date().toISOString() }, io.guardarSalida, io.esperar);
    const antesDeReintentar = (payload) => guardarFila({ status: 'SENDING', intentos: (fila.intentos || 0) + 1, payload: clonar(payload) });
    const enviar = async (payload) => {
        const enviarUno = (p) => { registro.payload = clonar(p); return io.enviarCsa(p); };   // lo último realmente enviado
        const r = await enviarConFaltantes(payload, activas, enviarUno, { log, bodega: fila.bodega, antesDeReintentar });
        registro.cambios = r.cambios;
        registro.sinStock = r.sinStock;
        if (r.falloGuardado) registro.falloGuardado = r.falloGuardado;
        return r;
    };
    const r = await enviarDocumento(fila, { guardar: io.guardarSalida, enviar, esperar: io.esperar, log });
    if (registro.falloGuardado) {
        r.erroresGuardado.push({ fase: 'REINTENTO', ok: false, error: registro.falloGuardado });
        r.abortada = true;
    }
    if (registro.cambios.length > 0 || registro.sinStock) {
        // enviarDocumento guardó el resultado con el payload ORIGINAL: se vuelve a guardar con lo realmente enviado.
        const extra = { ...r.doc, payload: registro.payload };
        if (registro.sinStock) Object.assign(extra, { status: 'SIN_STOCK', error: null });
        try {
            await guardarFila(extra);
            r.doc = { ...r.doc, ...extra, lineas, ...resumenSalida(lineas) };
        } catch (e) {
            r.erroresGuardado.push({ fase: 'PENDIENTE', ok: r.status === 'OK', error: e.message });
            r.abortada = true;
            r.doc = { ...r.doc, payload: registro.payload, lineas, ...resumenSalida(lineas), ...(registro.sinStock ? { status: 'SIN_STOCK' } : {}) };
        }
        if (registro.sinStock) r.status = 'SIN_STOCK';
    }
    return { ...r, faltantes: { ...registro, lineas } };
}

module.exports = {
    TABLA_SALIDAS,
    MAX_RONDAS_FALTANTE_CSA,
    esTablaFaltante,
    clasificarErrorSiesa,
    enviarConFaltantes,
    crearIOKits,
    enviarSalida
};
