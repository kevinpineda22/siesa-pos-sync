/**
 * kitsPlan.js — Planificador PURO de las salidas de componentes de los kits.
 * ============================================================================
 * Sin I/O, sin env y sin red: todo entra por argumentos para poder probarlo aislado.
 *
 * Regla de negocio (ver DOCUMENTACION.md §30):
 *   · Los kits/combos los definen los administradores en Supabase (`carnes_kits` y
 *     `carnes_kit_componentes`, migración 056 del Backend-Carnes).
 *   · Cuando ajusteCostos le da a un kit ACTIVO una ENTRADA de Q unidades en una bodega, se
 *     emite una SALIDA (CSA) de cada componente por Q × cantidad_base × cantidad_requerida.
 *   · Costo de la entrada de un kit definido: su costo promedio PROPIO (misma instalación/CO);
 *     si no tiene, el `costo_inicial` del kit; si tampoco, el kit se omite y se reporta.
 *   · Un kit "Kit" en Siesa que NO está definido en carnes_kits conserva el comportamiento
 *     anterior (solo entrada, sin salida de componentes).
 *
 * Las cantidades se manejan en enteros de 1e-4 (precisión de Siesa) para evitar deriva decimal.
 */
const { parsearFaltantes } = require('../siesaFaltantes');
const {
    DOC_SALIDA, UNIDADES, aUnidades, truncarUnidades, construirPayloadDocumento, resumenLineas
} = require('../transformacionNegativosPlan');

const UNIDADES_MEDIDA_VALIDAS = new Set(['KL', 'UND']);
const LARGO_MAX_ITEM = 7;      // f470_id_item admite 7 caracteres
const NOTA_MAX = 100;
const NOTA_BASE = 'Salida componentes kit'; // sin tildes, igual que las demás notas de transformaciones
const ESTADOS_ENVIABLES = new Set(['PLANNED', 'ERROR']);

const formatDecimal = (n) => parseFloat(n).toFixed(4).padStart(20, '0');
const txt = (v) => (v == null ? '' : String(v).trim());
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const fechaCorta = (f) => String(f).slice(0, 10);

// Códigos de ítem sin ceros a la izquierda ("0182223" y "182223" son el mismo ítem).
const claveItem = (v) => txt(v).replace(/^0+/, '');
// El CO se normaliza a 3 dígitos, igual que el flujo de chicharrón.
const normalizarCo = (v) => txt(v).padStart(3, '0');

// ── Definiciones de kits ────────────────────────────────────────────────────

// kits: filas de carnes_kits; componentes: filas de carnes_kit_componentes.
// Devuelve Map(item sin ceros → definición). Los kits inactivos se ignoran (se comportan como no
// definidos). Una definición con problemas queda marcada en `problemas` y el kit se omite al ajustar.
function normalizarKits(kits = [], componentes = []) {
    const porKit = new Map();
    componentes.forEach((c) => {
        const k = String(c.kit_id);
        if (!porKit.has(k)) porKit.set(k, []);
        porKit.get(k).push(c);
    });

    const mapa = new Map();
    kits.forEach((k) => {
        if (k.activo === false) return;
        const item = claveItem(k.codigo_item);
        if (!item) return;

        const problemas = [];
        const lista = (porKit.get(String(k.id)) || [])
            .slice()
            .sort((a, b) => num(a.orden) - num(b.orden))
            .map((c) => {
                const itemComp = claveItem(c.codigo_item);
                const um = txt(c.unidad_medida).toUpperCase();
                const base = Number(c.cantidad_base);
                const requerida = Number(c.cantidad_requerida);
                if (!/^\d+$/.test(itemComp)) problemas.push(`componente con código inválido "${txt(c.codigo_item)}"`);
                else if (itemComp.length > LARGO_MAX_ITEM) problemas.push(`componente ${itemComp} excede ${LARGO_MAX_ITEM} dígitos`);
                if (!UNIDADES_MEDIDA_VALIDAS.has(um)) problemas.push(`componente ${itemComp} con unidad de medida inválida "${txt(c.unidad_medida)}"`);
                if (!(Number.isFinite(base) && base > 0)) problemas.push(`componente ${itemComp} con cantidad base inválida`);
                if (!(Number.isFinite(requerida) && requerida > 0)) problemas.push(`componente ${itemComp} con cantidad requerida inválida`);
                return { item: itemComp, descripcion: txt(c.descripcion), um, cantidadBase: base, cantidadRequerida: requerida };
            });

        if (mapa.has(item)) {
            // Dos kits activos con el mismo código: no se adivina cuál aplica.
            mapa.get(item).problemas.push(`hay más de un kit activo con el código ${item}`);
            return;
        }
        const costoInicial = Number(k.costo_inicial);
        mapa.set(item, {
            id: k.id,
            item,
            descripcion: txt(k.descripcion),
            costoInicial: Number.isFinite(costoInicial) && costoInicial > 0 ? costoInicial : null,
            componentes: lista,
            problemas
        });
    });
    return mapa;
}

// Separa los ajustes de entrada en:
//   · definidos: kit activo en carnes_kits con costo resuelto (a.kit, a.costo, a.origenCosto)
//   · omitidos : kit definido sin costo o con definición inválida (NO se ajusta ni se descuenta)
//   · resto    : ítems que no son kit + kits NO definidos (comportamiento anterior)
//   · sinDefinir: subconjunto informativo de `resto` (kits no definidos, para el log)
// costoPropio(item, co) -> { costo, origen } | null  (costo promedio del kit en su propio CO)
function clasificarKitsEntrada(ajustes, kitsMapa, costoPropio) {
    const resultado = { definidos: [], omitidos: [], resto: [], sinDefinir: [] };
    ajustes.forEach((a) => {
        if (!a.esKit) { resultado.resto.push(a); return; }
        const kit = kitsMapa.get(claveItem(a.item));
        if (!kit) {
            resultado.resto.push(a);
            resultado.sinDefinir.push(a);
            return;
        }
        if (kit.problemas.length > 0) {
            resultado.omitidos.push({ ...a, razon: `definición del kit inválida en carnes_kits: ${kit.problemas.join('; ')}` });
            return;
        }
        const propio = costoPropio(a.item, a.co);
        if (propio) {
            a.costo = propio.costo;
            a.origenCosto = propio.origen;
        } else if (kit.costoInicial) {
            a.costo = kit.costoInicial;
            a.origenCosto = `costo inicial del kit ($${kit.costoInicial})`;
        } else {
            resultado.omitidos.push({ ...a, razon: 'kit sin costo promedio propio ni costo inicial en carnes_kits' });
            return;
        }
        a.kit = kit;
        resultado.definidos.push(a);
    });
    return resultado;
}

// ── Líneas y documento de salida ────────────────────────────────────────────

// Cantidad de un componente por una entrada de `cantidadKit` kits, en unidades de 1e-4.
// Ej.: 5 combos × base 2 × requerida 1 = 10 (chorizo de la picada).
const unidadesComponente = (cantidadKit, base, requerida) => aUnidades(num(cantidadKit) * base * requerida);

// Une los componentes de varios kits de la misma bodega en una sola línea por (ítem, UM, unidad de negocio) y
// topa cada línea con el stock disponible del componente (SIESA NO permite dejar un componente en negativo):
//   enviada   = min(requerida, stock restante del ítem)   (el stock se reparte en orden entre las líneas del mismo ítem)
//   pendiente = requerida - enviada                        (se reporta; NO se reintenta en días posteriores)
// Una línea con enviada = 0 queda con estado 'SIN_STOCK' (se conserva para el reporte, pero no va en el payload).
//
// costoComponente(itemComponente, co) -> costo unitario (>= 0; 0 = Siesa valoriza con su promedio).
// disponibleComponente(itemComponente) -> stock disponible del ítem en la bodega:
//   · número: se topa (negativo = 0);
//   · null/undefined: stock DESCONOCIDO (sin fila de inventario, p. ej. página faltante de la consulta): no se topa,
//     se envía lo requerido y la red de seguridad (Faltante Inv.) lo reduce si Siesa lo rechaza; la línea queda
//     marcada con `stockDesconocido: true` para reportarlo aparte.
//   Si no se pasa la función, no hay tope (solo para pruebas del cálculo de la fórmula).
// restante: Map item -> stock aún sin asignar (en 1e-4) compartido entre llamadas de la MISMA bodega
//   (dos grupos de CO en una bodega comparten el tope).
function calcularLineasSalida(ajustesKit, costoComponente = () => 0, disponibleComponente = null, restante = new Map()) {
    const porClave = new Map();
    ajustesKit.forEach((a) => {
        if (!(num(a.cantidad) > 0)) return;
        a.kit.componentes.forEach((c) => {
            const unidades = unidadesComponente(a.cantidad, c.cantidadBase, c.cantidadRequerida);
            if (unidades <= 0) return;
            const clave = `${c.item}|${c.um}|${a.unidadNegocio}`;
            if (!porClave.has(clave)) {
                porClave.set(clave, {
                    item: c.item, um: c.um, unidadNegocio: a.unidadNegocio,
                    costo: Math.max(0, num(costoComponente(c.item, a.co))), unidades: 0, kits: []
                });
            }
            const l = porClave.get(clave);
            l.unidades += unidades;
            l.kits.push({ kit: claveItem(a.item), cantidadKit: num(a.cantidad), aporte: unidades / UNIDADES });
        });
    });

    const desconocidos = new Set();
    const stockInicial = (item) => {
        if (!restante.has(item)) {
            const crudo = disponibleComponente ? disponibleComponente(item) : null;
            if (crudo === null || crudo === undefined || Number.isNaN(Number(crudo))) {
                restante.set(item, Infinity);
                if (disponibleComponente) desconocidos.add(item);
            } else {
                const d = num(crudo);
                // Se trunca: nunca se promete stock que no se tiene. Negativo o 0 -> nada que sacar.
                restante.set(item, d > 0 ? truncarUnidades(d) : 0);
            }
        }
        return restante.get(item);
    };
    return [...porClave.values()].map((l, i) => {
        const enviadaU = Math.min(l.unidades, stockInicial(l.item));
        if (enviadaU !== Infinity) restante.set(l.item, stockInicial(l.item) - enviadaU);
        return {
            nro: i + 1,
            item: l.item,
            um: l.um,
            unidadNegocio: l.unidadNegocio,
            costo: l.costo,
            requerida: l.unidades / UNIDADES,
            enviada: enviadaU / UNIDADES,
            pendiente: (l.unidades - enviadaU) / UNIDADES,
            cantidad: enviadaU / UNIDADES,   // lo que usa el constructor del payload
            estado: enviadaU > 0 ? 'ACTIVA' : 'SIN_STOCK',
            stockDesconocido: desconocidos.has(l.item),
            kits: l.kits
        };
    });
}

// Reparte el pendiente de una línea entre los kits que la originaron, en proporción a su aporte.
// El resto de redondeo (1e-4) queda en el último kit. Devuelve [{ kit, pendiente }].
function repartirPendiente(linea) {
    const pendienteU = aUnidades(num(linea.pendiente));
    if (pendienteU <= 0) return [];
    const aportes = (linea.kits || []).map((k) => aUnidades(num(k.aporte)));
    const total = aportes.reduce((a, b) => a + b, 0) || 1;
    let asignado = 0;
    return (linea.kits || []).map((k, idx, arr) => {
        const u = idx === arr.length - 1 ? pendienteU - asignado : Math.round((pendienteU * aportes[idx]) / total);
        asignado += u;
        return { kit: k.kit, pendiente: u / UNIDADES };
    }).filter((x) => x.pendiente > 0);
}

// Pendientes de una fila (para el reporte): una entrada por (kit, componente) con lo requerido, enviado y pendiente.
function pendientesDeFila(fila) {
    const salida = [];
    (fila.lineas || []).forEach((l) => {
        if (!(num(l.pendiente) > 0)) return;
        repartirPendiente(l).forEach((p) => salida.push({
            co: fila.co, bodega: fila.bodega, ronda: fila.ronda, kit: p.kit, item: l.item, um: l.um,
            requerida: num(l.requerida), enviada: num(l.enviada), pendiente: p.pendiente, pendienteLinea: num(l.pendiente)
        }));
    });
    return salida;
}

function notaSalida(fecha, bodega, ronda) {
    const sufijo = ronda > 1 ? ` (${ronda})` : '';
    return `${NOTA_BASE} ${fecha} BOD ${bodega}${sufijo}`.slice(0, NOTA_MAX);
}

// Fila lista para persistir/enviar: un CSA por (fecha, CO, bodega, ronda) con los componentes que SÍ hay en stock.
// Reutiliza el constructor del conector de transformaciones (CSA clase 62, concepto 602, motivo 10).
// Si ninguna línea tiene stock, `payload` queda en null (no hay nada que enviar): el flujo la cierra como SIN_STOCK
// cuando la entrada del kit queda confirmada.
function construirFilaSalida({ entorno, fecha, ronda = 1, co, bodega, ajustesKit, costoComponente, disponibleComponente = null, restante = undefined }) {
    const coN = normalizarCo(co);
    const lineas = calcularLineasSalida(ajustesKit, (item) => costoComponente(item, coN), disponibleComponente, restante);
    if (lineas.length === 0) return null;

    const activas = lineas.filter((l) => l.estado === 'ACTIVA');
    let payload = null;
    if (activas.length > 0) {
        payload = construirPayloadDocumento({
            def: DOC_SALIDA, fecha, co: coN, bodega, lineas,
            unidadNegocio: activas[0].unidadNegocio,
            nota: notaSalida(fecha, bodega, ronda)
        });
        // Los movimientos conservan el orden de las líneas ACTIVA: cada componente lleva la unidad de negocio de SU kit.
        payload.Movimientos.forEach((m, k) => { m.UNIDAD_NEGOCIO = activas[k].unidadNegocio; });
    }

    return {
        entorno, fecha, ronda, co: coN, bodega, tipo_dto: DOC_SALIDA.tipoDto,
        status: 'PLANNED',
        entrada_ok: false,
        lineas,
        kits: ajustesKit.map((a) => ({ item: claveItem(a.item), descripcion: a.descripcion, cantidad: num(a.cantidad) })),
        ...resumenLineas(lineas),
        pendiente_total: totalPendiente(lineas),
        payload,
        respuesta: null,
        error: null,
        intentos: 0
    };
}

const resumenSalida = (lineas) => ({ ...resumenLineas(lineas), pendiente_total: totalPendiente(lineas) });
const totalPendiente = (lineas) => lineas.reduce((acc, l) => acc + aUnidades(num(l.pendiente)), 0) / UNIDADES;

// Safety net: Siesa rechazó el CSA con "Item sin cantidad disponible ... Faltante Inv.: X" (el stock leído ya estaba
// desactualizado). Resta ese faltante de la línea del payload (lo opuesto a aplicarFaltantes de las entradas); si la
// línea queda en 0 se quita. `activas` son las líneas ACTIVA alineadas con payload.Movimientos: se actualizan igual
// (enviada/pendiente/cantidad) y se quitan en paralelo. `bodega` (opcional) ignora entradas de otra bodega.
// Devuelve [{ item, anterior, faltante, nueva }].
//
// Ubicación del movimiento (mismo criterio que siesaFaltantes.ubicarLinea): Siesa imprime el ítem con ceros a la
// izquierda y a veces concatenado con su extensión ("0001705A-0001705"). Primero coincidencia exacta sin ceros;
// si no, el ITEM del movimiento más LARGO del que el texto es prefijo. Si varios movimientos comparten el mismo
// ITEM (misma línea con distinta unidad de negocio) se reduce el de MAYOR cantidad (documentado: Siesa no dice cuál).
function reducirPorFaltantes(payload, detalle, activas = [], bodega = null) {
    const cambios = [];
    const sinCerosB = (v) => txt(v).replace(/^0+/, '').toUpperCase();
    parsearFaltantes(detalle).forEach((e) => {
        if (bodega && sinCerosB(e.bodega) !== sinCerosB(bodega)) return;
        const faltanteU = aUnidades(e.faltante);
        if (!(faltanteU > 0)) return;
        const buscado = claveItem(e.itemTexto);
        const movs = payload.Movimientos;
        const clave = (m) => claveItem(m.ITEM);
        const mayorCantidad = (idxs) => idxs.reduce((mejor, k) => (mejor < 0 || Number(movs[k].CANTIDAD) > Number(movs[mejor].CANTIDAD) ? k : mejor), -1);
        let candidatos = movs.map((m, k) => k).filter((k) => clave(movs[k]) === buscado);
        if (candidatos.length === 0) {
            const prefijos = movs.map((m, k) => k).filter((k) => clave(movs[k]) !== '' && buscado.startsWith(clave(movs[k])));
            const largo = Math.max(0, ...prefijos.map((k) => clave(movs[k]).length));
            candidatos = prefijos.filter((k) => clave(movs[k]).length === largo);
        }
        const idx = mayorCantidad(candidatos);
        if (idx < 0) return;

        const anteriorU = aUnidades(Number(movs[idx].CANTIDAD));
        const nuevaU = Math.max(0, anteriorU - faltanteU);
        cambios.push({ item: clave(movs[idx]), anterior: anteriorU / UNIDADES, faltante: faltanteU / UNIDADES, nueva: nuevaU / UNIDADES });
        const linea = activas[idx];
        if (linea) {
            linea.enviada = nuevaU / UNIDADES;
            linea.cantidad = nuevaU / UNIDADES;
            linea.pendiente = Math.max(0, aUnidades(num(linea.requerida)) - nuevaU) / UNIDADES;
        }
        if (nuevaU === 0) {
            movs.splice(idx, 1);
            if (linea) { linea.estado = 'SIN_STOCK'; activas.splice(idx, 1); }
        } else {
            movs[idx].CANTIDAD = formatDecimal(nuevaU / UNIDADES);
        }
    });
    payload.Movimientos.forEach((m, k) => { m.NRO_REGISTRO = String(k + 1); });
    return cambios;
}

// Agrupa las entradas de kits definidos por (CO, bodega) y arma una fila por grupo.
// previos: filas ya guardadas (para calcular la siguiente `ronda` del mismo día/CO/bodega).
// disponibleComponente(item, bodega) -> stock del componente en la bodega (ver calcularLineasSalida).
// Devuelve { filas, sinLineas }; sinLineas = grupos sin componentes definidos.
function planificarSalidasKits({ ajustesKit = [], fecha, entorno, previos = [], costoComponente = () => 0, disponibleComponente = null } = {}) {
    if (!fecha || !entorno) throw new Error('planificarSalidasKits requiere fecha y entorno.');
    const grupos = new Map();
    ajustesKit.forEach((a) => {
        const clave = `${normalizarCo(a.co)}|${txt(a.bodega)}`;
        if (!grupos.has(clave)) grupos.set(clave, { co: normalizarCo(a.co), bodega: txt(a.bodega), ajustesKit: [] });
        grupos.get(clave).ajustesKit.push(a);
    });

    const filas = [];
    const sinLineas = [];
    const restantes = new Map();   // bodega -> Map(item -> stock restante): los grupos de una bodega comparten el tope
    [...grupos.values()]
        .sort((x, y) => x.co.localeCompare(y.co, 'en', { numeric: true }) || x.bodega.localeCompare(y.bodega, 'en', { numeric: true }))
        .forEach((g) => {
            const ronda = 1 + previos
                .filter((d) => fechaCorta(d.fecha) === fecha && normalizarCo(d.co) === g.co && txt(d.bodega) === g.bodega)
                .reduce((max, d) => Math.max(max, Number(d.ronda) || 0), 0);
            const fila = construirFilaSalida({
                entorno, fecha, ronda, co: g.co, bodega: g.bodega, ajustesKit: g.ajustesKit, costoComponente,
                disponibleComponente: disponibleComponente ? (item) => disponibleComponente(item, g.bodega) : null,
                restante: restantes.get(g.bodega) || restantes.set(g.bodega, new Map()).get(g.bodega)
            });
            if (fila) filas.push(fila);
            else sinLineas.push(g);
        });
    return { filas, sinLineas };
}

// ── Reanudación (pura) ──────────────────────────────────────────────────────
// docs: filas guardadas de la ventana de reanudación (ya filtradas por entorno).
//   1) SENDING huérfano (corrida caída) -> AMBIGUO. Nunca se reenvía.
//   2) PLANNED sin `entrada_ok` -> AMBIGUO: se planificó pero nunca se confirmó el ajuste del kit
//      (corrida interrumpida entre el plan y el resultado). No se sabe si la entrada existe en Siesa.
//   3) PLANNED/ERROR con entrada confirmada dentro de la ventana (fecha >= desde, incluye días previos)
//      -> `enviables` (se reintentan, NO se replanifican).
//   4) PLANNED/ERROR con entrada confirmada MÁS VIEJOS que la ventana (fecha < desde) -> `vencidas`:
//      ya no se reenvían solas, pero se reportan en cada corrida hasta resolverlas a mano.
//   5) AMBIGUO (cualquier fecha cargada) -> `ambiguos`: se reportan en CADA corrida hasta resolverlas a mano.
function planificarReanudacionKits({ docs = [], fecha, desde, ahora = new Date() } = {}) {
    const iso = ahora.toISOString();
    const filas = docs.map((d) => ({ ...d, fecha: fechaCorta(d.fecha) }));
    const cambiados = new Set();

    filas.forEach((d, i) => {
        if (d.status === 'SENDING') {
            filas[i] = { ...d, status: 'AMBIGUO', updated_at: iso, error: 'AMBIGUO: quedó en SENDING en una corrida anterior (caída o fallo al guardar). Verificar en Siesa si el documento existe antes de reenviar.' };
            cambiados.add(i);
        } else if (d.status === 'PLANNED' && !d.entrada_ok) {
            filas[i] = { ...d, status: 'AMBIGUO', updated_at: iso, error: 'AMBIGUO: salida planificada sin entrada del kit confirmada (corrida interrumpida). Verificar en Siesa si el ajuste del kit existe antes de reenviar.' };
            cambiados.add(i);
        }
    });

    const id = (d) => ({ fecha: d.fecha, ronda: d.ronda, co: d.co, bodega: d.bodega, tipo_dto: d.tipo_dto || 'CSA' });
    const pendiente = (d) => ESTADOS_ENVIABLES.has(d.status) && d.entrada_ok;

    return {
        docs: filas,
        cambios: [...cambiados].sort((a, b) => a - b).map((i) => filas[i]),
        enviables: filas.filter((d) => pendiente(d) && d.fecha <= fecha && (!desde || d.fecha >= desde)),
        vencidas: filas.filter((d) => pendiente(d) && desde && d.fecha < desde).map((d) => ({ ...id(d), estado: d.status })),
        ambiguos: filas
            .filter((d) => d.status === 'AMBIGUO')
            .map((d) => ({ ...id(d), error: d.error, previo: true }))
    };
}

module.exports = {
    UNIDADES_MEDIDA_VALIDAS,
    ESTADOS_ENVIABLES,
    claveItem,
    normalizarCo,
    normalizarKits,
    clasificarKitsEntrada,
    unidadesComponente,
    calcularLineasSalida,
    notaSalida,
    construirFilaSalida,
    repartirPendiente,
    pendientesDeFila,
    resumenSalida,
    reducirPorFaltantes,
    planificarSalidasKits,
    planificarReanudacionKits
};
