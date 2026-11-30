// ============================================================================
//  sync011Gen.js — FLUJO CLIENTES GENÉRICOS POR CO (011 / Z01 y 012 / Z01+Z02)
// ============================================================================
//  Corre 1 vez al día (8:30pm COT), un CO a la vez (opciones.co, default '011').
//  Toma las facturas GENÉRICAS (222222222222) del día del CO y procesa un MUESTREO del 10% (determinista
//  distribuido) con la MISMA mecánica que el flujo normal: CNZ primero, CFZ
//  después, auto-corrección (cliente/inventario/CxC), conversión DOM→EFE, etc.
//
//  ⚠️ FORK de syncVentas.js (decisión explícita: NO tocar el original).
//     Este archivo es una COPIA adaptada. Diferencias respecto al original:
//       1. Queries Connekta → *_<co>_gen (solo genéricos del CO: 011/Z01, 012/Z01+Z02).
//       2. Fetch paginado completo (no solo la 1ª página de 100).
//       3. Muestreo 10% determinista distribuido, compartido por CNZ y CFZ.
//       4. NO guarda estadísticas diarias (eso lo mantiene el flujo normal).
//       5. ESCRITURA a Siesa QA por default (switch propio ENTORNO_SIESA_011, ver abajo):
//          este flujo NO afecta al flujo normal, que sigue escribiendo a PROD.
//     👉 Si arreglás un bug en la lógica de payload/cuadre/CxC del flujo normal
//        (syncVentas.js), acordate de replicarlo ACÁ también, o los dos flujos
//        divergen. La lógica de armado de documento debe seguir siendo idéntica.
// ============================================================================
const axios = require('axios');
const { syncPOS } = require('./syncPOS');
const { normalizarTipos, validarFechaDocto, exigirDocumentos } = require('./opcionesReproceso');
const logger = require('./logger');
const notifier = require('./notifier');
require('dotenv').config();

const CIA = process.env.CIA || '7375';

// ──────────────────────────────────────────────────────────
// ENTORNO DE ESCRITURA (independiente del flujo normal):
//   PROD → servicios.siesacloud.com
//   QA   → serviciosqa.siesacloud.com
//
// ⚠️ Este flujo (011-genéricos) usa su PROPIO switch `ENTORNO_SIESA_011`, DISTINTO del
//    `ENTORNO_SIESA` del flujo normal. Default = QA: mientras se prueba, este flujo escribe
//    SIEMPRE a Siesa QA sin importar lo que use el flujo normal en producción (que sigue
//    intacto en PROD). Para pasar ESTE flujo a producción: setear ENTORNO_SIESA_011=PROD.
//
// Connekta (lectura de datos POS) SIEMPRE apunta a PRODUCCIÓN porque los datos reales de
// ventas están ahí (es solo lectura / SELECT, no inserta nada). Solo las URLs de ESCRITURA
// a Siesa se switchean según el entorno.
// ──────────────────────────────────────────────────────────
const ENTORNO = (process.env.ENTORNO_SIESA_011 || 'QA').toUpperCase();
const SIESA_DOMAIN = ENTORNO === 'QA' ? 'serviciosqa.siesacloud.com' : 'servicios.siesacloud.com';
const CONNEKTA_DOMAIN = 'servicios.siesacloud.com'; // siempre PROD para lectura POS

console.log(`🌍 [gen] ENTORNO_SIESA_011=${ENTORNO} | Connekta=${CONNEKTA_DOMAIN} (lectura PROD) | Siesa=${SIESA_DOMAIN} (escritura)`);

// URLs de Connekta (lectura — siempre PROD)
// Queries EXCLUSIVAS del flujo genérico por CO (solo cliente 222222222222):
//   011 → caja Z01 | 012 → cajas Z01 y Z02.
// Para agregar otro CO genérico: crear sus 3 queries `_<co>_gen` en Connekta y sumarlo acá.
//
// ⚠️ IMPORTANTE — HORARIO: estas queries leen las tablas VIVAS del POS (t9820/t9830...),
//    que SOLO conservan el DÍA EN CURSO: cuando el POS cierra el día, los documentos se mueven
//    a las tablas de acumulados (t9920/t9930...) y la tabla viva queda vacía.
//    Por eso este flujo DEBE correr ANTES del cierre de la tienda. El 21 y 22-ago-2026 corría
//    a las 10pm y procesó 0 facturas porque el cierre ya había ocurrido (el 19-ago a las
//    10:17pm sí funcionó: ese día el cierre fue más tarde). Se bajó a las 8:30pm para tener margen.
//    Si algún día vuelve a dar 0, revisar a qué hora está cerrando el POS.
// Las del 012 quedaron creadas en Connekta con el prefijo "merkahorro_" duplicado y la
// descripción no se puede editar después de creada, así que se usan tal cual existen.
//
// `queriesAcum`: queries ACUMULADAS (t9920/t9930/t9931/t9932/t9921) para el reproceso manual de
// días pasados (fuente=acumulado). Replican las queries vivas `_gen` (mismas columnas y alias) pero
// leyendo los acumulados. Deben existir en Connekta con estas descripciones exactas.
const CONFIG_GEN = {
    '011': {
        label: '011',
        queries: { ventas: 'merkahorro_venta_pos_011_gen', pagos: 'merkahorro_pagos_pos_011_gen', impuestos: 'merkahorro_imptos_pos_011_gen' },
        queriesAcum: { ventas: 'merkahorro_venta_pos_011_gen_acum', pagos: 'merkahorro_pagos_pos_011_gen_acum', impuestos: 'merkahorro_imptos_pos_011_gen_acum' },
    },
    '012': {
        label: '012',
        queries: { ventas: 'merkahorro_merkahorro_venta_pos_012_gen', pagos: 'merkahorro_merkahorro_pagos_pos_012_gen', impuestos: 'merkahorro_merkahorro_imptos_pos_012_gen' },
        queriesAcum: { ventas: 'merkahorro_venta_pos_012_gen_acum', pagos: 'merkahorro_pagos_pos_012_gen_acum', impuestos: 'merkahorro_imptos_pos_012_gen_acum' },
    },
};
const urlConnekta = (descripcion) => `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=${descripcion}`;
// Contexto de un CO (URLs y etiquetas). Se arma por corrida: nada del CO queda fijo a nivel de módulo.
function contextoGen(co, fuente = 'vivo') {
    const cfg = CONFIG_GEN[co];
    if (!cfg) throw new Error(`CO genérico no soportado: "${co}". Soportados: ${Object.keys(CONFIG_GEN).join(', ')}`);
    const q = fuente === 'acumulado' ? cfg.queriesAcum : cfg.queries;
    return {
        co,
        label: cfg.label,
        fuente,
        urlDetalle: urlConnekta(q.ventas),
        urlPagos: urlConnekta(q.pagos),
        urlImpuestos: urlConnekta(q.impuestos),
    };
}
const URL_CONSULTA_INVENTARIO_BASE = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_consulta_inventario`;
// OJO: el costo promedio se lee de PRODUCCIÓN (servicios, no serviciosqa) a propósito: solo se
// CONSULTA (GET, no escribe nada) para tener el costo real.
const URL_COSTO_PROMEDIO_BASE = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_costo_promedio_dev`;
const INVENTARIO_TAM_PAGINA = parseInt(process.env.INVENTARIO_TAM_PAGINA || '1000');
const INVENTARIO_MAX_PAGINAS = parseInt(process.env.INVENTARIO_MAX_PAGINAS || '100');

// URLs de Siesa (escritura — switchean según ENTORNO)
// Documento 242756 (FACTURA_DEV)
const URL_SIESA_POST = `https://${SIESA_DOMAIN}/api/siesa/v3.1/conectoresimportar?idCompania=${CIA}&idSistema=1&idDocumento=242756&nombreDocumento=FACTURA_DEV`;
// Documento 241913 (AJUSTE_INVENTARIO_DEV)
const URL_AJUSTE_INVENTARIO = `https://${SIESA_DOMAIN}/api/siesa/v3.1/conectoresimportar?idCompania=${CIA}&idSistema=1&idDocumento=241913&nombreDocumento=AJUSTE_INVENTARIO_DEV`;

async function fetchFromConnekta(url) {
    try {
        const response = await axios.get(url, {
            headers: {
                'ConniKey': process.env.CONNI_KEY,
                'ConniToken': process.env.CONNI_TOKEN
            }
        });
        
        let data = response.data;
        if (data.detalle && data.detalle.Datos) {
            data = data.detalle.Datos;
        } else if (data.detalle && data.detalle.Table) {
            data = data.detalle.Table;
        } else if (data.Table) {
            data = data.Table;
        }

        console.log(`\n🔍 RESPUESTA DE CONNEKTA PARA: ${url.split('descripcion=')[1]} - STATUS: ${response.data.mensaje}`);

        return Array.isArray(data) ? data : [];
    } catch (error) {
        console.error(`❌ Error consultando a Connekta en ${url}:`, error.message);
        if (error.response) {
            console.error(error.response.data);
        }
        return [];
    }
}

// Descarga UNA página de un query paginado de Connekta. Devuelve { registros, totalPaginas }.
async function fetchPagina(baseUrl, pagina) {
    const url = `${baseUrl}&paginacion=numPag=${pagina}|tamPag=${INVENTARIO_TAM_PAGINA}`;
    const response = await axios.get(url, {
        headers: { 'ConniKey': process.env.CONNI_KEY, 'ConniToken': process.env.CONNI_TOKEN },
        timeout: 60000
    });
    const data = response.data;
    let registros = [];
    let totalPaginas = null;
    if (data.detalle && data.detalle.Datos) {
        registros = data.detalle.Datos;
        // total_páginas: la "á" puede traer problemas de encoding -> búsqueda robusta por substring.
        const detalleKeys = Object.keys(data.detalle);
        const keyTotalPag = detalleKeys.find(k => k.toLowerCase().includes('total_p') || k.toLowerCase().includes('página') || k.toLowerCase().includes('pagina'));
        if (keyTotalPag && data.detalle[keyTotalPag]) totalPaginas = parseInt(data.detalle[keyTotalPag]);
    } else if (data.detalle && data.detalle.Table) {
        registros = data.detalle.Table;
    } else if (data.Table) {
        registros = data.Table;
    }
    return { registros: registros || [], totalPaginas };
}

// Descarga una página con reintento + backoff. NUNCA lanza: si agota reintentos
// devuelve registros vacíos (para no tumbar toda la descarga por una página).
async function fetchPaginaConReintento(baseUrl, pagina, etiqueta) {
    const MAX_REINTENTOS = 3;
    let ultimoError = null;
    for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
        try {
            return await fetchPagina(baseUrl, pagina);
        } catch (error) {
            ultimoError = error;
            console.warn(`⚠️ ${etiqueta} pág ${pagina} (intento ${intento}/${MAX_REINTENTOS}): ${error.message}`);
            if (intento === MAX_REINTENTOS) {
                console.error(`❌ ${etiqueta} pág ${pagina} falló ${MAX_REINTENTOS} veces. Se omite esa página.`);
                // Se devuelve el error para que quien llama pueda distinguir "Connekta falló"
                // de "no hay datos". Sin esto, un 500/429 se ve igual que un día sin ventas.
                return { registros: [], totalPaginas: null, error: ultimoError };
            }
            await new Promise(r => setTimeout(r, 1000 * intento)); // backoff incremental
        }
    }
    return { registros: [], totalPaginas: null, error: ultimoError };
}

// Descarga TODO un query paginado de Connekta.
// Estrategia: 1) página 1 secuencial para conocer el total; 2) páginas 2..N en
// POOL de concurrencia acotada (configurable con PAGINACION_CONCURRENCIA, default 4).
// El orden de los registros no importa (luego se indexan por item/bodega), así que
// el paralelismo es seguro para la correctitud. El reintento+backoff por página
// garantiza que ninguna página se pierda aunque Connekta dé ECONNRESET puntual.
// opciones.estricto: si una página falla tras los reintentos, LANZA en vez de omitirla. Se usa en la
// fuente acumulada: una página perdida enviaría a Siesa facturas con líneas o impuestos incompletos.
async function fetchPaginadoCompleto(baseUrl, etiqueta, opciones = {}) {
    const CONC = Math.max(1, parseInt(process.env.PAGINACION_CONCURRENCIA || '4'));
    const TOPE_PAGINAS = 2000; // tope duro de seguridad

    // 1) Página 1 (secuencial) -> nos dice el total de páginas.
    const primera = await fetchPaginaConReintento(baseUrl, 1, etiqueta);
    const todas = [...primera.registros];

    // Si la página 1 falló por error de Connekta (500/429/timeout), NO lo tratamos como
    // "no hay datos": se lanza para que el job falle de forma visible. Antes esto se
    // reportaba como "página 1 vacía" y el flujo terminaba en verde procesando 0 facturas.
    if (primera.error) {
        throw new Error(`${etiqueta}: Connekta falló en la página 1 (${primera.error.message}). No se puede confirmar si hay datos.`);
    }

    if (primera.registros.length === 0) {
        console.log(`   📦 ${etiqueta}: página 1 vacía, fin.`);
        return todas;
    }
    if (primera.registros.length < INVENTARIO_TAM_PAGINA) {
        console.log(`   📦 ${etiqueta}: única página (${primera.registros.length} registros).`);
        return todas;
    }

    // total_páginas reportado por Connekta; si no vino, caemos a INVENTARIO_MAX_PAGINAS.
    let totalPaginas = primera.totalPaginas && primera.totalPaginas > 0 ? primera.totalPaginas : INVENTARIO_MAX_PAGINAS;
    totalPaginas = Math.min(totalPaginas, TOPE_PAGINAS);
    console.log(`   📦 ${etiqueta}: ${totalPaginas} páginas estimadas, descargando 2..${totalPaginas} con concurrencia=${CONC}...`);

    // 2) Páginas 2..total en lotes concurrentes.
    let cursor = 2;
    while (cursor <= totalPaginas) {
        const lote = [];
        for (let k = 0; k < CONC && cursor <= totalPaginas; k++, cursor++) lote.push(cursor);
        const resultados = await Promise.all(lote.map(p => fetchPaginaConReintento(baseUrl, p, etiqueta)));
        if (opciones.estricto) {
            const idxFallida = resultados.findIndex(r => r.error);
            if (idxFallida >= 0) {
                throw new Error(`${etiqueta}: la página ${lote[idxFallida]} no se pudo descargar. Se aborta para no enviar facturas incompletas.`);
            }
        }
        let registrosLote = 0;
        for (const r of resultados) {
            if (r.registros.length > 0) { todas.push(...r.registros); registrosLote += r.registros.length; }
        }
        console.log(`   📦 ${etiqueta}: lote hasta pág ${cursor - 1}/${totalPaginas} (+${registrosLote}, acumulado=${todas.length})`);

        // Corte temprano: si el total reportado no era confiable y el lote completo vino
        // vacío, no tiene sentido seguir pidiendo páginas inexistentes.
        if (registrosLote === 0) {
            console.log(`   📦 ${etiqueta}: lote vacío, se asume fin de datos.`);
            break;
        }
    }

    console.log(`   ✅ ${etiqueta}: descarga completa, ${todas.length} registros.`);
    return todas;
}

// Wrappers con los nombres usados por el resto del código.
async function fetchInventarioCompleto() {
    return fetchPaginadoCompleto(URL_CONSULTA_INVENTARIO_BASE, 'Inventario');
}

async function fetchCostoPromedioCompleto() {
    return fetchPaginadoCompleto(URL_COSTO_PROMEDIO_BASE, 'Costo');
}

// Caché global para evitar descargas masivas concurrentes
let _inventarioPromise = null;
let _inventarioData = null;
let _inventarioTimestamp = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5 minutos

async function getInventarioCached() {
    if (_inventarioData && (Date.now() - _inventarioTimestamp < CACHE_TTL)) {
        console.log("♻️ Usando caché de inventario (válido por 5 min)...");
        return _inventarioData;
    }
    if (!_inventarioPromise) {
        console.log("🔍 Consultando inventario en Siesa (merkahorro_consulta_inventario, paginado)...");
        _inventarioPromise = fetchInventarioCompleto().then(data => {
            _inventarioData = data;
            _inventarioTimestamp = Date.now();
            _inventarioPromise = null;
            return data;
        }).catch(err => {
            _inventarioPromise = null;
            throw err;
        });
    } else {
        console.log("⏳ Esperando descarga de inventario en curso...");
    }
    return _inventarioPromise;
}

let _costoPromise = null;
let _costoData = null;
let _costoTimestamp = 0;

async function getCostoCached() {
    if (_costoData && (Date.now() - _costoTimestamp < CACHE_TTL)) {
        console.log("♻️ Usando caché de costos promedio (válido por 5 min)...");
        return _costoData;
    }
    if (!_costoPromise) {
        console.log("🔍 Consultando costos promedio en Siesa (merkahorro_costo_promedio_dev, paginado)...");
        _costoPromise = fetchCostoPromedioCompleto().then(data => {
            _costoData = data;
            _costoTimestamp = Date.now();
            _costoPromise = null;
            return data;
        }).catch(err => {
            _costoPromise = null;
            throw err;
        });
    } else {
        console.log("⏳ Esperando descarga de costos promedio en curso...");
    }
    return _costoPromise;
}

// Reproceso manual (`fechaDoctoForzada` o `usarFechaDocumento`): igual que syncVentas, el CPE usa la
// fecha de inserción forzada o, si no hay, la fecha del documento (no la de la corrida). El cron
// nocturno no pasa estos parámetros y conserva el comportamiento original.
async function ajustarInventario(errores, itemsFactura, consecDocto, fechaDoctoForzada = null, usarFechaDocumento = false) {
    const fechaBase = fechaDoctoForzada || (usarFechaDocumento ? itemsFactura[0]?.FECHA_DOCTO : null);
    const fecha = (fechaBase ? formatDate(fechaBase) : '')
        || new Date().toISOString().split('T')[0].replace(/-/g, '');
    // El CPE va en el mismo CO que la factura que lo necesita (ver coDocumento).
    const coDocCPE = coDocumento(itemsFactura[0]?.CoDoc, fechaBase || itemsFactura[0]?.FECHA_DOCTO);
    const baseConsec = parseInt(consecDocto) || 99999;
    const itemsMap = {};
    itemsFactura.forEach(det => { itemsMap[det.id_item] = det; });

    const mapBodegaAInstalacion = (bodega) => {
        if (!bodega) return null;
        const raw = bodega.toString().trim();
        if (/^\d{5}$/.test(raw)) return raw.substring(0, 3);
        if (/^PV\d{3}$/i.test(raw)) return raw.substring(2, 5);
        return raw.substring(0, 3);
    };

    // Consultar inventario para obtener disponibilidad por bodega
    let inventarioDatos = [];
    try {
        // El conteo ya se loguea en fetchPaginadoCompleto (descarga real) o en getInventarioCached
        // (cache hit). No re-loguear aquí para no duplicar la salida cuando varias facturas
        // concurrentes consumen la misma caché.
        inventarioDatos = await getInventarioCached();
    } catch (e) {
        console.warn("⚠️ No se pudo obtener el inventario.");
    }
    const inventarioMap = {};
    inventarioDatos.forEach(inv => {
        const itemId = inv.iditem || inv.IdItem || inv.id_item;
        if (itemId) {
            const itemStr = itemId.toString();
            const bodegaVal = inv.idbodega || inv.IdBodega;
            const bodegaStr = bodegaVal ? bodegaVal.toString().trim() : 'DEFAULT';
            const cantDisp = inv.CantidadDisponible !== undefined ? parseFloat(inv.CantidadDisponible) : (inv.Cantidad !== undefined ? parseFloat(inv.Cantidad) : 0);
            
            if (!inventarioMap[itemStr]) inventarioMap[itemStr] = {};
            inventarioMap[itemStr][bodegaStr] = {
                disponible: cantDisp,
                costo: parseFloat(inv.CostoProm || inv.costoprom || inv.Costo_Promedio || 0)
            };
        }
    });

    // Consultar costos promedio por instalación (fallback cuando inventario no trae costo)
    let costosDatos = [];
    try {
        // Mismo criterio que el inventario: el conteo se loguea en la capa de caché/descarga.
        costosDatos = await getCostoCached();
    } catch (e) {
        console.warn("⚠️ No se pudo obtener costos promedio.");
    }

    const costoMap = {};
    costosDatos.forEach(c => {
        const itemId = c.IdItem || c.iditem || c.id_item;
        const instId = c.IdInstalacion || c.id_instalacion || c.idinstalacion;
        if (!itemId || !instId) return;
        const itemStr = itemId.toString().trim();
        const instStr = instId.toString().trim().padStart(3, '0');
        if (!costoMap[itemStr]) costoMap[itemStr] = {};
        const costo = parseFloat(c.CostoPromInst || c.costo_prom_inst || c.CostoProm || 0);
        if (costo > 0) costoMap[itemStr][instStr] = costo;
    });

    const movimientos = [];
    const bodegas = new Set();
    let nroRegistro = 0;

    errores.forEach(err => {
        // El código de ítem en el f_valor de Siesa puede ser ALFANUMÉRICO o traer guiones /
        // equivalencias (ej. "Item:0002979A-0002979Bodega:PV001"), no solo dígitos. Capturamos
        // TODO lo que haya entre "Item:" y "Bodega:" (no-greedy). Antes la regex usaba \d+ y NO
        // casaba con esos ítems -> se descartaban del CPE -> seguían fallando con "Item sin
        // cantidad disponible" porque nunca se les inyectaba inventario.
        const match = err.f_valor && err.f_valor.match(/Item:(.+?)Bodega:(\w+)/);
        const faltanteMatch = err.f_detalle && err.f_detalle.match(/Faltante Inv\.:\s*(-?[\d.]+)/);
        if (!match) return;

        const bodega = match[2];
        bodegas.add(bodega);

        // El error de Siesa reporta el f_valor en el formato "Item:00050645064Bodega:PV001"
        // Siesa concatena el ID rellenado a 7 ceros con el ID otra vez (ej: 0005064 + 5064).
        // Tomaremos los primeros 7 caracteres de los dígitos del item.
        const errorIdStr = match[1].substring(0, 7).replace(/^0+/, '');
        
        let idItem = null;
        if (itemsMap[errorIdStr] || itemsMap[parseInt(errorIdStr)]) {
            idItem = parseInt(errorIdStr);
        } else {
            // Fallback por si la estructura cambia
            const connektaIds = Object.keys(itemsMap).sort((a, b) => b.length - a.length);
            for (const cid of connektaIds) {
                const cidStr = String(cid);
                if (match[1].replace(/^0+/, '').includes(cidStr)) {
                    idItem = parseInt(cid);
                    break;
                }
            }
        }
        console.log(`🔎 [CPE] Error Siesa item raw: ${match[1]}, errorIdStr: ${errorIdStr}, itemsMap keys (top 5): ${Object.keys(itemsMap).slice(0,5).join(',')}`);
        console.log(`🔎 [CPE] Match test - itemsMap["${errorIdStr}"]=${itemsMap[errorIdStr]!==undefined}, itemsMap[${parseInt(errorIdStr)}]=${itemsMap[parseInt(errorIdStr)]!==undefined}`);
        console.log(`Procesando error item Siesa: ${match[1]}, encontrado idItem Connekta: ${idItem}`);
        if (!idItem) {
            console.warn(`⚠️ No se pudo mapear el item ${errorIdStr} a un id_item de Connekta.`);
            return;
        }

        // Saltar items cuyo ID exceda 7 caracteres (límite del campo ITEM en Siesa)
        const idItemStr = String(idItem);
        if (idItemStr.length > 7) {
            console.warn(`⚠️ Item ${idItem} excede 7 caracteres, se omite del ajuste de inventario.`);
            return;
        }

        nroRegistro++;
        const faltante = faltanteMatch ? Math.abs(parseFloat(faltanteMatch[1])) : 10;
        const det = itemsMap[idItem];
        const unidad = normalizarUM(det ? det.UNIDAD_MEDIDA : null);

        // Buscar costo REAL siempre desde merkahorro_costo_promedio_dev (NUNCA de merkahorro_consulta_inventario).
        // PRIORIDAD: el costo de la instalación = CO de la factura que estamos procesando va PRIMERO.
        // Solo si ese CO no tiene costo para el ítem se buscan otras instalaciones.
        let costo = 0;
        let instElegida = null;
        // CO de la factura (la instalación en t132 coincide con el CO: PV001 → CO 001 → instalación 001).
        const coFactura = (itemsFactura[0] && itemsFactura[0].CoDoc != null)
            ? itemsFactura[0].CoDoc.toString().trim().padStart(3, '0')
            : null;
        const instBodega = mapBodegaAInstalacion(bodega); // fallback: instalación de la bodega del error de Siesa
        const prioridad = ['001', '003', '002', '007'];
        const costosItem = costoMap[idItemStr] || {};
        const candidatos = [];
        if (coFactura) candidatos.push(coFactura);                                       // 1) CO de la factura -> PRIMERO
        if (instBodega && !candidatos.includes(instBodega)) candidatos.push(instBodega); // 2) instalación de la bodega
        prioridad.forEach(p => { if (!candidatos.includes(p)) candidatos.push(p); });    // 3) prioridad fija
        Object.keys(costosItem).forEach(inst => { if (!candidatos.includes(inst)) candidatos.push(inst); }); // 4) cualquier otra

        for (const inst of candidatos) {
            if (costosItem[inst] && costosItem[inst] > 0) {
                costo = costosItem[inst];
                instElegida = inst;
                const origen = inst === coFactura ? 'CO de la factura'
                    : (inst === instBodega ? 'instalacion de la bodega' : 'fallback otra instalacion');
                console.log(`💰 Costo item ${idItemStr} instalacion ${inst} (${origen}): ${costo} (t132). CO factura=${coFactura}. Disponibles: ${JSON.stringify(costosItem)}`);
                break;
            }
        }

        if (!costo || costo <= 0) {
            console.warn(`⚠️ Sin costo real para item ${idItemStr} (bodega ${bodega}, CO factura ${coFactura}, inst bodega ${instBodega}). costoMap[${idItemStr}]=${JSON.stringify(costosItem)}. Se omite del ajuste de inventario.`);
            return;
        }

        // Cross-check defensivo: comparar el costo por instalación (t132) con el costo por
        // bodega (t400 / consulta_inventario) que ya descargamos en inventarioMap. Si difieren
        // de forma significativa, lo avisamos para detectar divergencias como 5894 vs 5975.
        const costoBodega = inventarioMap[idItemStr] && inventarioMap[idItemStr][bodega]
            ? inventarioMap[idItemStr][bodega].costo
            : null;
        if (costoBodega && costoBodega > 0 && Math.abs(costoBodega - costo) > 1) {
            console.warn(`⚠️ [DIVERGENCIA COSTO] item ${idItemStr} bodega ${bodega}: t132(inst ${instElegida})=${costo} vs t400(bodega)=${costoBodega}. Se usa el de t132 (${costo}).`);
        }

        const inyectar = faltanteMatch ? Math.abs(parseFloat(faltanteMatch[1])) : 10;
        const inyectarFinal = unidad === 'UND' ? Math.ceil(inyectar) : inyectar;
        const costoFinal = Math.round(Math.max(costo, 1));

        // UNIDAD_NEGOCIO debe ser la que pertenece al ítem (según su tipo_inv_serv). Si no está
        // mapeada (o el campo llega vacío), NO inyectamos con una UN incorrecta ni null:
        // se omite el ítem y se avisa para agregarlo al CASE en la query de Connekta.
        const tipoInvServ = (det?.tipo_inv_serv ?? '').trim();
        // Los SERVICIOS (tipo_inv_serv que empieza por "S-") no manejan stock → no aplica ajuste
        // de inventario. Se omiten del CPE de forma silenciosa (no es un error, no llevan UN).
        if (tipoInvServ.toUpperCase().startsWith('S-')) {
            console.log(`ℹ️ Item ${idItemStr}: tipo_inv_serv "${tipoInvServ}" es un SERVICIO → no aplica ajuste de inventario, se omite del CPE.`);
            return;
        }
        const un = (det?.unidad_de_negocio ?? '').trim();
        if (!un) {
            console.warn(`⚠️ Item ${idItemStr}: tipo_inv_serv "${tipoInvServ || '—'}" SIN unidad de negocio mapeada → se OMITE del CPE (no se envía UN incorrecta). Agregar al CASE en la query merkahorro_venta_pos_dev.`);
            return;
        }
        console.log(`🧾 [CPE movimiento] ITEM ${idItemStr.padStart(7, '0')} | BODEGA ${bodega} | inst ${instElegida} | costo crudo ${costo} | COSTO_PROMEDIO enviado ${formatDecimal(costoFinal)} (${costoFinal}) | CANTIDAD ${inyectarFinal} | UN ${un}`);

        movimientos.push({
            "C.O.": coDocCPE,
            "f470_id_tipo_docto": "CPE",
            "f470_consec_docto": 0,
            "f470_nro_registro": nroRegistro,
            "BODEGA": bodega,
            "f470_id_concepto": 601,
            "f470_id_motivo": "17",
            "ind_naturaleza": 2,
            "C.O MOVIMIENTO": coFactura || "001",
            "UNIDAD_MEDIDA": unidad,
            "CANTIDAD": formatDecimal(inyectarFinal, true),
            "ITEM": idItemStr.padStart(7, '0'),
            "UNIDAD_NEGOCIO": un,
            "COSTO_PROMEDIO": formatDecimal(costoFinal)
        });
    });

    if (movimientos.length === 0) return [];

    const payload = {
        "Documentos": [{
            "f350_id_co": coDocCPE,
            "f350_id_tipo_docto": "CPE",
            "f350_id_clase_docto": 61,
            "f450_id_concepto": 601,
            "f350_consec_docto": "0",
            "F_CONSEC_AUTO_REG": "1",
            "FECHA_DOCTO": fecha,
            "BODEGA": [...bodegas][0]
        }],
        "Movimientos": movimientos
    };

    let intentosAjuste = 0;
    const MAX_INTENTOS_AJUSTE = 3;
    let ajusteExitoso = false;

    while (intentosAjuste < MAX_INTENTOS_AJUSTE && !ajusteExitoso) {
        intentosAjuste++;
        console.log(`📦 Inyectando inventario automáticamente (Intento ${intentosAjuste}/${MAX_INTENTOS_AJUSTE})...`);
        // Trazabilidad: qué ENVIAMOS exactamente (motivo/concepto/clase + items).
        const _doc = payload.Documentos[0] || {};
        const _mov0 = payload.Movimientos[0] || {};
        console.log(`📤 [CPE payload] Documento: clase=${_doc.f350_id_clase_docto} concepto_doc=${_doc.f450_id_concepto} | Movimiento: motivo=${_mov0.f470_id_motivo} concepto=${_mov0.f470_id_concepto} naturaleza=${_mov0.ind_naturaleza}`);
        console.log(`📤 [CPE items] ${payload.Movimientos.map(m => `${m.ITEM}:cost=${m.COSTO_PROMEDIO}:cant=${m.CANTIDAD}:mot=${m.f470_id_motivo}`).join(' | ')}`);
        try {
            const response = await axios.post(URL_AJUSTE_INVENTARIO, payload, {
                headers: {
                    'ConniKey': process.env.CONNI_KEY,
                    'ConniToken': process.env.CONNI_TOKEN,
                    'Content-Type': 'application/json'
                }
            });
            console.log(`✅ Inventario inyectado: ${response.data.mensaje}`);
            ajusteExitoso = true;
        } catch (error) {
            if (error.response && error.response.data && error.response.data.detalle) {
                const erroresAjuste = error.response.data.detalle;
                let recalculoHecho = false;
                
                // Buscar si Siesa nos rechazó el ajuste por seguir debiendo inventario
                if (Array.isArray(erroresAjuste)) {
                    erroresAjuste.forEach(errAjuste => {
                        const matchFaltante = errAjuste.f_detalle && errAjuste.f_detalle.match(/Faltante Inv\.:\s*(-?[\d.]+)/);
                        const matchItem = errAjuste.f_valor && errAjuste.f_valor.match(/Item:(.+?)Bodega:(\w+)/);
                        
                        if (matchFaltante && matchItem) {
                            const errorIdStr = matchItem[1].substring(0, 7).replace(/^0+/, '');
                            const faltanteAdicional = Math.abs(parseFloat(matchFaltante[1]));
                            
                            // Buscar el movimiento en el payload y sumarle el faltante adicional
                            const movToUpdate = payload.Movimientos.find(m => m.ITEM.replace(/^0+/, '') === errorIdStr);
                            if (movToUpdate && faltanteAdicional > 0) {
                                const cantidadActual = parseFloat(movToUpdate.CANTIDAD);
                                const nuevaCantidad = cantidadActual + faltanteAdicional;
                                const isUnd = movToUpdate.UNIDAD_MEDIDA.trim() === 'UND';
                                const cantidadFinalFormateada = isUnd ? Math.ceil(nuevaCantidad) : nuevaCantidad;
                                
                                movToUpdate.CANTIDAD = formatDecimal(cantidadFinalFormateada, true);
                                console.log(`🔄 Auto-corrección de Ajuste Siesa: Ítem ${errorIdStr} requiere ${faltanteAdicional} adicionales. Nueva cantidad a inyectar: ${movToUpdate.CANTIDAD}`);
                                recalculoHecho = true;
                            }
                        }
                    });
                }

                if (recalculoHecho && intentosAjuste < MAX_INTENTOS_AJUSTE) {
                    console.log(`⚠️ Siesa demandó más stock. Reintentando inyección con cantidades actualizadas...`);
                    continue; // Pasa a la siguiente iteración del while para reintentar con el payload modificado
                }
            }

            console.error("❌ Error en ajuste de inventario (abortado tras reintentos):");
            if (error.response) {
                console.error("[AJUSTE] Status:", error.response.status);
                console.error("[AJUSTE] Payload enviado:", JSON.stringify(payload, null, 2));
                console.error("[AJUSTE] Respuesta Siesa:", JSON.stringify(error.response.data, null, 2));
            } else if (error.request) {
                console.error("[AJUSTE] Sin respuesta del servidor (timeout/red).");
                console.error("[AJUSTE] Code:", error.code, "Message:", error.message);
            } else {
                console.error("[AJUSTE] Error JS:", error.message);
                console.error(error.stack);
            }
            throw error; // Propaga el error para que la factura principal sepa que la inyección falló
        }
    }
    // Retornar los items inyectados para trazabilidad en frontend
    return payload.Movimientos.map(m => ({
        item: m.ITEM.replace(/^0+/, ''),
        bodega: m.BODEGA,
        cantidad: parseFloat(m.CANTIDAD),
        un: m.UNIDAD_NEGOCIO,
        costo: parseFloat(m.COSTO_PROMEDIO)
    }));
}

function formatDate(isoString) {
    if (!isoString) return "";
    return isoString.split('T')[0].replace(/-/g, '');
}

// CO con el que se crea el documento en Siesa (encabezado, movimientos, impuestos, descuentos,
// caja, id_caja y CPE). Copia de syncVentas.js: desde CO_DOCUMENTO_DESDE cada CO va en su propio
// CO (011, 012); los documentos con fecha anterior siguen en 001 para que los reintentos de
// ventas viejas no cambien de CO. Se decide por la FECHA DEL DOCUMENTO, no por la de la corrida.
const CO_DOCUMENTO_DESDE = (process.env.CO_DOCUMENTO_DESDE || '2026-11-01').trim();

function coDocumento(coVenta, fechaDocto) {
    const fecha = (fechaDocto || '').toString().split('T')[0];
    const co = (coVenta ?? '').toString().trim();
    if (!fecha || !co || fecha < CO_DOCUMENTO_DESDE) return '001';
    return co.padStart(3, '0');
}

// Código de la caja contable en Siesa para el CO del documento (copia de syncVentas.js).
// Casi todas usan el código del CO; la del CO 003 está creada como "03".
const CAJA_SIESA_POR_CO = { '003': '03' };

// Líneas con valor bruto 0 (obsequios del POS), igual que en el flujo normal: Siesa rechaza el
// plano completo ("el valor bruto debe ser mayor a 0"), así que se omiten del CNZ y del CFZ y se
// avisa a inventarios para el ajuste manual.
const esLineaValorCero = (det) => !(Math.abs(Number(det.VALOR_BRUTO)) > 0);
const lineasValorCero = (items) => (items || []).filter(esLineaValorCero).map(det => ({
    item: det.id_item,
    descripcion: String(det.DescItem || '').trim(),
    cantidad: Math.abs(Number(det.CANTIDAD || det.cant_1) || 0),
    um: String(det.UNIDAD_MEDIDA || '').trim(),
    bodega: det.BODEGA || ''
}));

function cajaSiesa(coDoc) {
    return CAJA_SIESA_POR_CO[coDoc] || coDoc;
}

function formatDecimal(number, isQuantity = false) {
    if (number === null || number === undefined) return isQuantity ? "000000000000000.0000" : "000000000000000.0000";
    return parseFloat(number).toFixed(4).padStart(20, '0');
}

function formatNegCantidad(valor) {
    const absStr = Math.abs(valor).toFixed(4);
    const parts = absStr.split('.');
    const intPart = parts[0].padStart(14, '0');
    return '-' + intPart + '.' + parts[1];
}

function formatTasa(number) {
    const num = parseFloat(number);
    if (isNaN(num)) return "000.0000";
    return num.toFixed(4).padStart(8, '0');
}

// Normaliza la unidad de medida del POS antes de enviarla a Siesa.
// Las UM de "presentación / paca" tipo P6, P12, P24 (P seguida de número) NO existen como
// tales en la maestra de Siesa: el ítem se maneja en UND. Se relabelan a "UND".
// Cualquier otra UM (KG, GR, LB, UND, …) se respeta tal cual. Vacío -> "UND".
function normalizarUM(um) {
    const u = (um ?? '').toString().trim();
    if (!u) return 'UND';
    if (/^P\d/i.test(u)) return 'UND'; // P6, P12, P24... -> UND
    return u;
}

// Convierte un string "001,002" en array ["001","002"].
// Prioridad: 1) valor explícito, 2) variable de entorno, 3) fallback hardcodeado, 4) array vacío.
function parseFilterParam(val, envKey, fallback = '') {
    const raw = (val !== null && val !== undefined) ? String(val) : (process.env[envKey] || fallback);
    return raw.split(',').map(s => s.trim()).filter(Boolean);
}

// Clave de muestreo de una factura: CAJA|CONSEC. El consecutivo solo NO alcanza cuando el CO tiene
// varias cajas (ej. 012: Z01 y Z02 pueden repetir el mismo consecutivo). Misma normalización de caja
// que `buildKey` (trim, vacío -> '000').
const claveMuestra = (d) => `${String(d.ID_TIPO_DOCTO ?? '').trim() || '000'}|${String(d.CONSEC_DOCTO ?? '').trim()}`;
// Etiqueta legible de una clave de muestreo: "Z01|10234" -> "Z01-10234".
const etiquetaMuestra = (clave) => clave.replace('|', '-');

// Llave normalizada de un registro de venta: CO (3 dígitos) | caja (mayúsculas) | consec (entero sin
// ceros a la izquierda). Misma normalización que syncVentas (claveDocumento / parsearDocumentos).
function claveDocumento(d) {
    const co = (d.CoDoc ?? '').toString().trim().padStart(3, '0');
    const caja = (d.ID_TIPO_DOCTO ?? '').toString().trim().toUpperCase();
    const n = parseInt(d.CONSEC_DOCTO, 10);
    const consec = Number.isFinite(n) ? String(n) : String(d.CONSEC_DOCTO ?? '').trim();
    return `${co}|${caja}|${consec}`;
}

// Normaliza la lista de documentos (array o string separado por comas/espacios/saltos de línea).
// Formato por ítem: CO-CAJA-CONSEC. Devuelve { validos: [{co, caja, consec, clave}], invalidos: [] }.
function parsearDocumentos(raw) {
    const items = Array.isArray(raw)
        ? raw.map(x => String(x ?? '')).flatMap(x => x.split(/[\s,]+/))
        : String(raw ?? '').split(/[\s,]+/);
    const validos = [];
    const invalidos = [];
    const vistos = new Set();
    for (const item of items.map(s => s.trim()).filter(Boolean)) {
        const m = item.match(/^(\d{1,3})-([A-Za-z0-9]+)-(\d+)$/);
        if (!m) { invalidos.push(item); continue; }
        const co = m[1].padStart(3, '0');
        const caja = m[2].toUpperCase();
        const consec = String(parseInt(m[3], 10));
        const clave = `${co}|${caja}|${consec}`;
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        validos.push({ co, caja, consec, clave });
    }
    return { validos, invalidos };
}

// true si no hay fecha de filtro o si FECHA_DOCTO del registro coincide con ella.
function fechaCoincide(d, fecha) {
    if (!fecha) return true;
    return (d.FECHA_DOCTO || '').toString().split('T')[0] === fecha;
}

// Descarga las 3 queries ACUMULADAS UNA sola vez por corrida (compartido por CNZ y CFZ). Estricto:
// si falla cualquier página se aborta. `ctx.cacheAcum` lo crea syncGen (sin estado global).
function leerAcumuladoUnaVez(ctx) {
    if (!ctx.cacheAcum.promesa) {
        ctx.cacheAcum.promesa = (async () => {
            console.log(`📥 Fuente ACUMULADO (${ctx.label}-gen): descargando las 3 queries _gen_acum (una sola vez por corrida)...`);
            const detalles = await fetchPaginadoCompleto(ctx.urlDetalle, `Ventas${ctx.label} acum`, { estricto: true });
            const pagos = await fetchPaginadoCompleto(ctx.urlPagos, `Pagos${ctx.label} acum`, { estricto: true });
            const impuestos = await fetchPaginadoCompleto(ctx.urlImpuestos, `Impuestos${ctx.label} acum`, { estricto: true });
            return { detalles, pagos, impuestos };
        })();
    }
    return ctx.cacheAcum.promesa;
}

async function ejecutarPaso(pasoActual, muestraClaves, ctx) {
    console.log("==========================================");
    console.log(`🚀 Iniciando Sincronización ${ctx.label}-GENÉRICOS`);
    console.log("==========================================");

    // Fork gen: paginación completa (tamPag=1000) en vez de fetchFromConnekta (que solo
    // trae la 1ª página de 100). Así ninguna línea de la muestra se pierde si el día tiene
    // más de 100 líneas de detalle / impuestos / pagos.
    let detallesRaw, pagosRaw, impuestosRaw;
    if (ctx.fuente === 'acumulado') {
        const acum = await leerAcumuladoUnaVez(ctx);
        detallesRaw = acum.detalles;
        pagosRaw = acum.pagos;
        impuestosRaw = acum.impuestos;
    } else {
        detallesRaw = await fetchPaginadoCompleto(ctx.urlDetalle, `Ventas${ctx.label}`);
        pagosRaw = await fetchPaginadoCompleto(ctx.urlPagos, `Pagos${ctx.label}`);
        impuestosRaw = await fetchPaginadoCompleto(ctx.urlImpuestos, `Impuestos${ctx.label}`);
    }

    // --- FILTRO A LA MUESTRA DEL 10% ---
    // La query _<co>_gen ya restringe al CO / cajas / cliente 222222222222 / últimos ~2 días.
    // Acá nos quedamos SOLO con las facturas (caja|consec) que entraron en la muestra del día
    // (calculada una vez en sync011Gen y compartida entre CNZ y CFZ, para que ambos pasos procesen
    // EXACTAMENTE las mismas facturas).
    let detalles;
    if (ctx.modoDocumentos) {
        // Reproceso manual: SIN muestreo, exactamente los documentos pedidos (CO+caja+consec).
        const clavesPedidas = new Set(ctx.documentos.map(d => d.clave));
        detalles = detallesRaw.filter(d => clavesPedidas.has(claveDocumento(d)) && fechaCoincide(d, ctx.fechaFiltro));
        console.log(`🎯 Modo documentos ${ctx.label}-gen: ${ctx.documentos.length} documento(s) solicitado(s) → ${detalles.length} líneas de detalle.`);
        if (pasoActual === ctx.pasoLog) {
            const encontrados = new Set(detalles.map(claveDocumento));
            const noEncontrados = ctx.documentos.filter(d => !encontrados.has(d.clave));
            if (noEncontrados.length > 0) {
                console.warn(`⚠️ Documentos solicitados que NO están en la fuente (${ctx.fuente}): ${noEncontrados.map(d => `${d.co}-${d.caja}-${d.consec}`).join(', ')}`);
            }
        }
    } else {
        const setMuestra = muestraClaves instanceof Set ? muestraClaves : new Set(muestraClaves || []);
        detalles = detallesRaw.filter(d => setMuestra.has(claveMuestra(d)));
        console.log(`🎯 Muestra ${ctx.label}-gen: ${setMuestra.size} factura(s) objetivo → ${detalles.length} líneas de detalle.`);
    }
    if (detalles.length === 0) {
        console.log("⚠️ No hay facturas de la muestra para este paso.");
        return [];
    }

    // AGRUPAR POR CO | CAJA | CONSEC (cada grupo solo tiene items y pagos de una caja)
    const buildKey = (co, caja, consec) => `${(co || '').trim() || '001'}|${(caja || '').trim() || '000'}|${consec}`;
    const facturas = {};
    detalles.forEach(det => {
        const key = buildKey(det.CoDoc, det.ID_TIPO_DOCTO, det.CONSEC_DOCTO);
        if (!facturas[key]) facturas[key] = { items: [], pagos: [], _porRowid: {} };

        // DEDUP de líneas por RowidMvto (GUID único del movimiento). Connekta puede traer la MISMA
        // línea repetida por el fan-out del JOIN de descuentos (t9831): un movimiento con varios
        // registros de descuento sale como varias filas (mismo RowidMvto, distinto vlr_tot_dscto).
        // Si la duplicáramos contaríamos el BRUTO y el IVA dos veces -> se infla la cartera y Siesa
        // rebota con "cartera != CxC". Fusionamos en UNA sola línea por movimiento SUMANDO los
        // descuentos de las filas repetidas (para no perder ninguno). El IVA se recalcula luego en
        // la Opción A sobre (BRUTO - descuento_total), así que queda correcto.
        const rowid = det.RowidMvto;
        const previo = (rowid != null && rowid !== '') ? facturas[key]._porRowid[rowid] : null;
        if (previo) {
            const dPrev = parseFloat(previo.vlr_tot_dscto) || 0;
            const dDup = parseFloat(det.vlr_tot_dscto) || 0;
            previo.vlr_tot_dscto = dPrev + dDup;
            previo.vlr_uni_dscto = null; // se recalcula (total / cantidad) al armar el descuento
            console.warn(`⚠️ [línea duplicada] consec ${det.CONSEC_DOCTO} · item ${det.id_item} · Rowid ${rowid} — fan-out de descuento, se fusiona (dscto ${dPrev}+${dDup}=${previo.vlr_tot_dscto}).`);
        } else {
            const copia = { ...det }; // copia: acumulamos descuentos sin mutar el dato crudo
            facturas[key].items.push(copia);
            if (rowid != null && rowid !== '') facturas[key]._porRowid[rowid] = copia;
        }
    });

    const facturasKeysValidas = new Set(detalles.map(d => buildKey(d.CoDoc, d.ID_TIPO_DOCTO, d.CONSEC_DOCTO)));
    const pagosRawFiltrados = pagosRaw.filter(p => facturasKeysValidas.has(buildKey(p.CoDoc, p.ID_TIPO_DOCTO, p.CONSEC_DOCTO)));
    const impuestosRawFiltrados = impuestosRaw;

    pagosRawFiltrados.forEach(p => {
        const key = buildKey(p.CoDoc, p.ID_TIPO_DOCTO, p.CONSEC_DOCTO);
        if (facturas[key]) facturas[key].pagos.push(p);
    });

    // Mapear impuestos por RowidMvto para búsqueda rápida.
    // DEDUP por (RowidMvto + ID_LLAVE_IMPUESTO): la PK de t472_cm_movto_invent_imp en Siesa es
    // (movimiento, impuesto), así que un mismo impuesto NO puede ir dos veces en la misma línea.
    // Si la query de Connekta trae el impuesto duplicado (p.ej. IV03 dos veces para un movimiento),
    // Siesa rebota con "Violation of PRIMARY KEY constraint 'PK_t472' ... duplicate key (..., IV03)".
    // Nos quedamos con la PRIMERA aparición (el VALOR_TOTAL se recalcula luego en la Opción A,
    // así que el valor del duplicado no importa).
    const impuestosPorRowid = {};
    const impVistos = new Set();
    impuestosRawFiltrados.forEach(imp => {
        if (imp.ID_LLAVE_IMPUESTO && imp.ID_LLAVE_IMPUESTO !== 'null' && imp.VALOR_TOTAL > 0) {
            const llave = `${imp.RowidMvto}|${String(imp.ID_LLAVE_IMPUESTO).trim()}`;
            if (impVistos.has(llave)) {
                // Connekta trajo el mismo impuesto repetido para este movimiento. Se omite (evita la
                // PK duplicada en t472). El warning permite detectar el dato redundante en el origen.
                console.warn(`⚠️ [impuesto duplicado] mov ${imp.RowidMvto} · impuesto ${String(imp.ID_LLAVE_IMPUESTO).trim()}${imp.CONSEC_DOCTO ? ` · consec ${imp.CONSEC_DOCTO}` : ''} — repetido por Connekta, se omite.`);
                return;
            }
            impVistos.add(llave);
            if (!impuestosPorRowid[imp.RowidMvto]) impuestosPorRowid[imp.RowidMvto] = [];
            impuestosPorRowid[imp.RowidMvto].push(imp);
        }
    });

    // ORDENAR FACTURAS: dentro de cada paso, las más recientes primero
    // (sort DESC por consec; el orden CFZ/CNZ entre pasos lo controla el caller)
    const parseKey = key => { const [co, caja, consec] = key.split('|'); return { co, caja, consec }; };
    const todasLasFacturas = Object.keys(facturas).sort((a, b) => parseInt(b.split('|')[2], 10) - parseInt(a.split('|')[2], 10));

    // Ya está acotado a la muestra del 10%: procesamos TODAS las facturas de la muestra
    // (sin LIMITE_FACTURAS ni CONSEC_ESPECIFICOS). La idempotencia evita reenviar las OK.
    const facturasOrdenadas = todasLasFacturas;

    // MOSTRAR LISTADO DE FACTURAS DE LA MUESTRA (solo en CFZ para no duplicar log).
    if (pasoActual === 3) {
        console.log("\n==========================================");
        console.log(`📋 FACTURAS DE LA MUESTRA ${ctx.label}-GEN (${facturasOrdenadas.length})`);
        console.log("==========================================");
        facturasOrdenadas.forEach((key, i) => {
            const { co, caja, consec } = parseKey(key);
            const f = facturas[key];
            const e = f.items[0];
            const fecha = e.FECHA_DOCTO ? e.FECHA_DOCTO.split('T')[0] : 'N/A';
            console.log(`  ${i + 1}. CO ${co} | Caja ${caja} | Consec ${consec} | Fecha ${fecha} | Cliente: ${e.NitTercero} | Items: ${f.items.length} | Neto: $${e.VrNetoDocto}`);
        });
        console.log("==========================================\n");
    }

    // Genera el payload completo para UNA SOLA factura (devuelve objeto listo para POST a Siesa).
    const generarPayloadDocumento = (fac, enc, tipoDocumentoSimulado, co = '', caja = '', conversiones = []) => {
        // Arrays LOCALES a esta factura - cada factura genera su propio payload independiente.
        const Docto_ventas_comercial = [];
        const Movimientos = [];
        const Impuestos = [];
        const Descuentos = [];
        const Caja = [];

        const esSimulacionCNZ = (tipoDocumentoSimulado === 'CNZ');
        const tipoDoctoSiesa = esSimulacionCNZ ? 'CNZ' : 'CFZ';
        // Para diferenciar las consecuciones y que Siesa no se confunda, a la simulacion le ponemos el mismo consecutivo
        // Ya que ID_TIPO_DOCTO es distinto, Siesa las agrupa por separado.
        const consecDoc = enc.CONSEC_DOCTO;
        // Fecha de inserción forzada (solo reproceso manual): manda sobre la fecha original del POS y
        // decide también el CO (ver coDocumento). Sin ella todo queda igual que antes.
        const fechaDoctoForzada = ctx.fechaDocto || null;
        const fechaDocumento = fechaDoctoForzada || enc.FECHA_DOCTO;
        const coDoc = coDocumento(enc.CoDoc, fechaDocumento);

        const absIfCNZ = (val) => {
            if (val === null || val === undefined) return val;
            return esSimulacionCNZ ? Math.abs(parseFloat(val)) : parseFloat(val);
        };

        Docto_ventas_comercial.push({
            "ID_CO": coDoc,
            "ID_TIPO_DOCTO": tipoDoctoSiesa,
            "CONSEC_DOCTO": consecDoc,
            "FECHA_DOCTO": formatDate(fechaDocumento),
            "ID_TERCERO": enc.NitTercero,
            "ID_CLASE_DOCTO": esSimulacionCNZ ? 525 : 522,
            "SUCURSAL_CLIENTE": "001",
            "id_co_fact": enc.CoDoc,
            "TERCERO_REM": enc.NitTercero,
            "F_CONSEC_AUTO_REG": "1",
            // IND_ESTADO -> F350_IND_ESTADO del conector (0=Elaboración, 1=Aprobado, 2=Anulado).
            // Siempre 1; solo el fallback de CNZ sin saldo de caja lo cambia a 0 (ver enviarFacturaASiesa).
            "IND_ESTADO": 1,
            "id_cond_pago": enc.id_cond_pago ? enc.id_cond_pago.toString().trim().padStart(3, '0') : "000",
            // id_caja: código de la caja contable en Siesa. Desde CO_DOCUMENTO_DESDE cada CO
            // tiene su propia caja (ver cajaSiesa), igual que en el flujo normal.
            "id_caja": cajaSiesa(coDoc)
        });

        // Las líneas en $0 no se envían (ver esLineaValorCero); quedan en automatizaciones_aplicadas
        // y en el correo a inventarios desde enviarFacturaASiesa.
        const itemsEnviar = fac.items.filter(det => {
            if (!esLineaValorCero(det)) return true;
            console.warn(`⚠️ [${tipoDoctoSiesa} ${consecDoc}] Línea con valor bruto 0 omitida: ítem ${det.id_item} ${String(det.DescItem || '').trim()}.`);
            return false;
        });

        itemsEnviar.forEach((det, index) => {
            const lineaItem = index + 1;
            const cant = absIfCNZ(det.CANTIDAD || det.cant_1);
            const vrBruto = absIfCNZ(det.VALOR_BRUTO);
            const precioUnit = Number(cant) > 0 ? vrBruto / cant : 0;

            Movimientos.push({
                "id_co": coDoc,
                "id_tipo_docto": tipoDoctoSiesa,
                "consec_docto": consecDoc,
                "nro_registro": lineaItem,
                "BODEGA": det.BODEGA || "MG001",
                "id_concepto": esSimulacionCNZ ? 502 : ({"1201": 501, "1202": 502}[det.Concepto] || 501),
                "id_motivo": "03",
                "ind_naturaleza": esSimulacionCNZ ? 1 : 2,
                "id_co_movto": enc.CoDoc,
                "UNIDAD_MEDIDA": normalizarUM(det.UNIDAD_MEDIDA),
                "CANTIDAD": formatDecimal(cant, true),
                "VALOR_BRUTO": formatDecimal(vrBruto),
                "id_item": det.id_item,
                "id_un_movto": (det?.unidad_de_negocio ?? '').trim() || "001",
                "VLR_UNITARIO": formatDecimal(precioUnit)
            });

            // CRUCE DE IMPUESTOS POR ROWIDMVTO
            const imptosItem = impuestosPorRowid[det.RowidMvto] || [];
            imptosItem.forEach(imp => {
                // VALOR_TOTAL viene de Connekta (o se calcula como VLR_UNI × cant si falta).
                // VLR_UNI se deriva SIEMPRE de VALOR_TOTAL / cantidad para garantizar que sea
                // el valor unitario REAL. Connekta a veces devuelve el total en VLR_UNI (ej. ICO),
                // así que no podemos confiar en imp.VLR_UNI directo.
                const totalImp = absIfCNZ(imp.VALOR_TOTAL) || (Number(imp.VLR_UNI || 0) * Number(cant || 0));
                const unitarioImp = Number(cant || 0) > 0
                    ? absIfCNZ(totalImp) / Number(cant)
                    : 0;
                // Regla del documento FACTURA_DEV:
                //   TASA > 0 → VLR_UNI debe ser 0 (el impuesto se calcula como %)
                //   VLR_UNI > 0 → TASA debe ser 0 (el impuesto es valor fijo)
                // Siesa tolera VLR_UNI>0 con TASA>0 cuando solo hay IVA, pero
                // si aparece ICO (TASA=0, VLR_UNI>0) en la misma factura, activa
                // la validación estricta y rechaza las líneas de IVA.
                const tasaNum = parseFloat(imp.TASA || 0);
                const vlrUniFinal = tasaNum > 0 ? 0 : unitarioImp;
                Impuestos.push({
                    "ID_CO": coDoc,
                    "TIPO_DOCTO": tipoDoctoSiesa,
                    "CONSEC_DOCTO": consecDoc,
                    "NRO_REGISTRO": lineaItem,
                    "ID_LLAVE_IMPUESTO": (imp.ID_LLAVE_IMPUESTO || '').trim(),
                    "PORCENTAJE_BASE": formatTasa(imp.PORCENTAJE_BASE), 
                    "TASA": formatTasa(imp.TASA),
                    "VLR_UNI": formatDecimal(vlrUniFinal),
                    "VALOR_TOTAL": formatDecimal(totalImp) 
                });
            });

            // DESCUENTOS
            if (det.vlr_tot_dscto && Math.abs(parseFloat(det.vlr_tot_dscto)) > 0) {
                const totalDescuentoItem = parseFloat(det.vlr_tot_dscto);
                const vlrUniDscto = (det.vlr_uni_dscto && Math.abs(parseFloat(det.vlr_uni_dscto)) > 0) ? parseFloat(det.vlr_uni_dscto) : (totalDescuentoItem / parseFloat(det.CANTIDAD || det.cant_1 || 1));
                
                Descuentos.push({
                    "id_co": coDoc,
                    "id_tipo_docto": tipoDoctoSiesa,
                    "consec_docto": consecDoc,
                    "nro_registro": lineaItem,
                    "vlr_uni": formatDecimal(absIfCNZ(vlrUniDscto)),
                    "vlr_tot": formatDecimal(absIfCNZ(totalDescuentoItem))
                });
            }
        });

        // PROCESAR PAGOS DE ESTA FACTURA
        const cajaConsolidada = {};
        fac.pagos.forEach(p => {
            if (!cajaConsolidada[p.ID_MEDIOS_PAGO]) {
                cajaConsolidada[p.ID_MEDIOS_PAGO] = { ...p, neto: 0 };
            }
            cajaConsolidada[p.ID_MEDIOS_PAGO].neto += (p.VLR_MEDIO_PAGO_INGRESO || 0) - (p.VLR_MEDIO_PAGO_EGRESO || 0);
        });

        // RECÁLCULO DE IMPUESTOS (Opción A) — alinear el IVA por línea con el redondeo de Siesa.
        // Para cada línea con TASA > 0, recalculamos VALOR_TOTAL = round(base_neta × tasa) AL PESO,
        // que es exactamente como Siesa recalcula el impuesto al derivar la "cartera". Si en cambio
        // enviáramos el IVA del POS (que a veces redondea distinto, ej. 239.4 → 240 en vez de 239),
        // la CxC (usa nuestro IVA) y la cartera (Siesa recalcula) difieren 1-N pesos y el documento
        // rebota con "El valor de la cartera debe ser igual al valor de las CxC".
        //   base_neta = VALOR_BRUTO − descuento de la línea.
        //   Math.round coincide con el redondeo half-up de Siesa (verificado con datos reales:
        //   4398.69 → 4399, 1444.95 → 1445, 940.45 → 940, 239.4 → 239).
        // ICO (TASA = 0) NO se toca: su VALOR_TOTAL viene de VLR_UNI × CANT y se respeta tal cual.
        // NOTA: BASE_GRAVABLE se calcula en el paso de extracción meta.impuestos (más abajo),
        // no aquí, para no contaminar el payload que se envía a Siesa.
        Impuestos.forEach(i => {
            if (i.CONSEC_DOCTO === consecDoc && i.TIPO_DOCTO === tipoDoctoSiesa) {
                const m = Movimientos.find(x => x.nro_registro === i.NRO_REGISTRO && x.consec_docto === consecDoc && x.id_tipo_docto === tipoDoctoSiesa);
                if (m) {
                    const dscLinea = Descuentos.find(d => d.consec_docto === consecDoc && d.id_tipo_docto === tipoDoctoSiesa && d.nro_registro === i.NRO_REGISTRO);
                    const dsctoVal = dscLinea ? parseFloat(dscLinea.vlr_tot || 0) : 0;
                    const baseNeta = parseFloat(m.VALOR_BRUTO) - dsctoVal;
                    if (parseFloat(i.TASA) > 0) {
                        const tasa = parseFloat(i.TASA);
                        const valorImpuesto = Math.round(baseNeta * tasa / 100);
                        i.VALOR_TOTAL = formatDecimal(valorImpuesto);
                    }
                }
            }
        });

        // PASO 2: Calcular el total REAL que se está enviando en el JSON (bruto - descuentos + impuestos)
        // usando el VALOR_TOTAL ya sobreescrito, y compararlo contra la caja para detectar el descuadre real.
        let siesaBruto = 0, siesaImp = 0, siesaDscto = 0, posCaja = 0;
        
        Movimientos.filter(m => m.consec_docto === consecDoc && m.id_tipo_docto === tipoDoctoSiesa).forEach(d => {
            siesaBruto += parseFloat(d.VALOR_BRUTO||0);
        });
        
        Impuestos.forEach(i => {
            if(i.CONSEC_DOCTO === consecDoc && i.TIPO_DOCTO === tipoDoctoSiesa) {
                siesaImp += parseFloat(i.VALOR_TOTAL||0);
            }
        });

        Descuentos.forEach(d => {
            if (d.consec_docto === consecDoc && d.id_tipo_docto === tipoDoctoSiesa) {
                siesaDscto += parseFloat(d.vlr_tot || 0);
            }
        });
        
        Object.values(cajaConsolidada).filter(p => esSimulacionCNZ ? Math.abs(p.neto) > 0 : p.neto > 0).forEach(p => posCaja += absIfCNZ(p.neto));
        
        // Total Siesa = bruto - descuentos + impuestos (igual al pie de la factura en el ERP).
        // Con los impuestos del POS sin tocar, totalSiesa debería coincidir con posCaja al peso.
        // Si por cualquier razón aparece un descuadre pequeño (<=5 pesos), se ajusta sobre el
        // EFE original (solo restas - sumas positivas como línea adicional). Mayor -> warning.
        const totalSiesa = siesaBruto - siesaDscto + siesaImp;
        let dif = Math.round(totalSiesa - posCaja);

        // Cuánto FALTA DE PAGOS se mide contra el neto que reporta el POS, NO contra totalSiesa.
        // Siesa calcula su "cartera" igual al neto del POS, mientras que nuestro totalSiesa puede
        // desviarse unos pesos por el redondeo de impuestos acumulado. Medir el faltante contra
        // totalSiesa hacía leer esa desviación propia como un medio de pago ausente.
        // (Portado de syncVentas.js; ver ahí los casos reales que lo motivaron.)
        const netoPOS = Math.abs(parseFloat(enc.VrNetoDocto) || 0);
        const faltantePagos = netoPOS > 0 ? Math.round(netoPOS - posCaja) : 0;

        let ajusteEfeExtra = null;
        if (Math.abs(dif) > 0 && Math.abs(dif) <= 5) {
            if (dif > 0) {
                ajusteEfeExtra = dif;
                console.log(`💰 AJUSTE CAJA [${tipoDoctoSiesa}] consec ${consecDoc}: +${dif} pesos en línea EFE de ajuste (independiente). Total ${totalSiesa} vs Caja ${posCaja}.`);
            } else {
                // dif < 0: caja paga más que el total -> restar del medio de pago.
                // Preferir EFE; si no hay, usar el primer medio de pago disponible.
                if (cajaConsolidada["EFE"]) {
                    cajaConsolidada["EFE"].neto += dif;
                    console.log(`💰 AJUSTE CAJA [${tipoDoctoSiesa}] consec ${consecDoc}: ${dif} pesos restados del EFE original. Total ${totalSiesa} vs Caja ${posCaja}.`);
                } else {
                    const medios = Object.values(cajaConsolidada).filter(p => esSimulacionCNZ ? Math.abs(p.neto) > 0 : p.neto > 0);
                    if (medios.length > 0) {
                        medios[0].neto += dif;
                        console.log(`💰 AJUSTE CAJA [${tipoDoctoSiesa}] consec ${consecDoc}: ${dif} pesos restados del medio de pago ${medios[0].ID_MEDIOS_PAGO} (no había EFE). Total ${totalSiesa} vs Caja ${posCaja}.`);
                    } else {
                        console.warn(`⚠️ Descuadre negativo (${dif}) en ${tipoDoctoSiesa} consec ${consecDoc} pero no hay medios de pago para ajustar.`);
                    }
                }
            }
        } else if (faltantePagos > 5 && posCaja > 0) {
            // FALTA plata en los pagos que devuelve Connekta, pero llegó UNA PARTE (caso DOM:
            // el POS sí lo registra, merkahorro_pagos_pos_dev no lo devuelve). Se completa con
            // una línea EFE. El `posCaja > 0` es obligatorio: si no llegó ningún pago, de eso se
            // encarga el EFE sintético de abajo; sumar acá también duplicaría la CxC.
            ajusteEfeExtra = faltantePagos;
            conversiones.push(`pago_faltante_a_EFE:${faltantePagos}`);
            console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Pagos incompletos desde Connekta (probable DOM): neto POS ${netoPOS} vs Caja ${posCaja}. Se agrega línea EFE por $${faltantePagos.toLocaleString('es-CO')}.`);
        } else if (dif > 5 && posCaja > 0) {
            // Los pagos cuadran con el neto POS; la desviación es nuestra (redondeo). No se toca.
            console.warn(`⚠️ Descuadre de ${dif} pesos en ${tipoDoctoSiesa} consec ${consecDoc} pero los pagos cuadran con el neto POS (${netoPOS}). Es redondeo propio: no se ajusta la caja.`);
        } else if (dif > 5) {
            // posCaja === 0: lo cubre íntegro el EFE sintético de abajo.
            console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Sin pagos desde Connekta: el total ($${totalSiesa.toLocaleString('es-CO')}) lo cubre el EFE sintético.`);
        } else if (dif < -5) {
            console.warn(`⚠️ Descuadre negativo (${dif} pesos) en ${tipoDoctoSiesa} consec ${consecDoc}: la caja reporta más que el total. Total Siesa ${totalSiesa} vs Caja ${posCaja}. No se aplica ajuste automático.`);
        } else {
            console.log(`✅ Cuadre exacto [${tipoDoctoSiesa}] consec ${consecDoc}: Total ${totalSiesa} = Caja ${posCaja}.`);
        }

        // Si el documento tiene total > 0 pero no hay pagos positivos (DOM/domicilio no genera
        // entrada en la tabla de pagos de Connekta), creamos una línea EFE sintética para que
        // Siesa no rechace con "cartera != CxC".
        //
        // TODO medio de pago se envía a Siesa como EFE (portado de syncVentas.js): desde septiembre
        // 2026 las cajas admiten otros medios, y cualquiera que Siesa no tenga configurado rechazaría
        // el documento. El medio original queda en automatizaciones_aplicadas como pago_<medio>_a_EFE.
        const pagosPositivos = Object.values(cajaConsolidada).filter(p => esSimulacionCNZ ? Math.abs(p.neto) > 0 : p.neto > 0);
        if (pagosPositivos.length === 0 && totalSiesa > 0) {
            // Por el neto del POS, no por totalSiesa: es el valor con el que Siesa arma su cartera y
            // totalSiesa puede desviarse por redondeo. Fallback a totalSiesa si el POS no trajo neto.
            const montoSintetico = netoPOS > 0 ? netoPOS : totalSiesa;
            console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Sin pagos POS detectados (DOM/domicilio). Creando EFE sintético por $${montoSintetico.toLocaleString('es-CO')}.`);
            conversiones.push(`pago_efe_sintetico:${montoSintetico}`);
            Caja.push({
                "ID_CO": coDoc,
                "ID_TIPO_DOCTO": tipoDoctoSiesa,
                "CONSEC_DOCTO": consecDoc,
                "ID_MEDIOS_PAGO": "EFE",
                "VLR_MEDIO_PAGO": formatDecimal(montoSintetico),
                "NRO_CUENTA": "1",
                "NRO_CHEQUE": "1",
                "REFERENCIA": "1",
                "COD_SEGURIDAD": 1,
                "NRO_AUTORIZACION": "1",
                "FECHA_VCTO": fechaDoctoForzada ? formatDate(fechaDoctoForzada) : (enc.FECHA ? formatDate(enc.FECHA) : formatDate(new Date().toISOString()))
            });
        }
        Object.values(cajaConsolidada).filter(p => esSimulacionCNZ ? Math.abs(p.neto) > 0 : p.neto > 0).forEach(pago => {
            const idMedioOriginal = String(pago.ID_MEDIOS_PAGO || '').trim();
            const idMedioEfectivo = "EFE";
            if (idMedioOriginal !== idMedioEfectivo) {
                console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Medio de pago ${idMedioOriginal || '(vacío)'} → enviado como EFE.`);
                conversiones.push(`pago_${idMedioOriginal || 'SIN_MEDIO'}_a_EFE`);
            }
            Caja.push({
                "ID_CO": coDoc,
                "ID_TIPO_DOCTO": tipoDoctoSiesa,
                "CONSEC_DOCTO": consecDoc,
                "ID_MEDIOS_PAGO": esSimulacionCNZ ? "EFE" : idMedioEfectivo,
                "VLR_MEDIO_PAGO": formatDecimal(absIfCNZ(pago.neto)),
                "NRO_CUENTA": pago.NRO_CUENTA || "1",
                "NRO_CHEQUE": "1",
                "REFERENCIA": "1",
                "COD_SEGURIDAD": pago.COD_SEGURIDAD || 1,
                "NRO_AUTORIZACION": pago.NRO_AUTORIZACION || "1",
                "FECHA_VCTO": fechaDoctoForzada ? formatDate(fechaDoctoForzada) : formatDate(pago.FECHA_VCTO)
            });
        });

        // Línea EFE independiente para absorber el redondeo de impuestos de Siesa.
        // Solo se crea cuando dif > 0 (Siesa espera más que la caja del POS).
        // CRÍTICO: debe replicar EXACTAMENTE el formato de la línea EFE original (FECHA_VCTO, etc.)
        // para que Siesa la consolide al medio de pago y no la deje "por aplicar".
        // El `posCaja > 0` hace explícita la exclusión con el EFE sintético: cuando no llegó ningún
        // pago, aquel ya cubre el total y este ajuste lo duplicaría. Las dos fuentes suman a la
        // MISMA caja desde bloques distintos; esa interacción rompió consecs en el flujo principal.
        if (ajusteEfeExtra !== null && ajusteEfeExtra > 0 && posCaja > 0) {
            const plantillaEfe = cajaConsolidada["EFE"];
            const fechaVcto = fechaDoctoForzada
                ? formatDate(fechaDoctoForzada)
                : (plantillaEfe ? formatDate(plantillaEfe.FECHA_VCTO) : formatDate(enc.FECHA));
            Caja.push({
                "ID_CO": coDoc,
                "ID_TIPO_DOCTO": tipoDoctoSiesa,
                "CONSEC_DOCTO": consecDoc,
                "ID_MEDIOS_PAGO": "EFE",
                "VLR_MEDIO_PAGO": formatDecimal(ajusteEfeExtra),
                "NRO_CUENTA": plantillaEfe?.NRO_CUENTA || "1",
                "NRO_CHEQUE": "1",
                "REFERENCIA": "1",
                "COD_SEGURIDAD": plantillaEfe?.COD_SEGURIDAD || 1,
                "NRO_AUTORIZACION": plantillaEfe?.NRO_AUTORIZACION || "1",
                "FECHA_VCTO": fechaVcto
            });
        }

        // Armar y devolver el payload aislado de ESTA factura.
        const payload = {
            "Docto. ventas comercial": Docto_ventas_comercial,
            "Movimientos": Movimientos
        };
        if (Impuestos.length > 0) payload["Impuestos"] = Impuestos;
        if (Descuentos.length > 0) payload["Descuentos"] = Descuentos;
        if (Caja.length > 0) payload["Caja"] = Caja;
        return payload;
    };

    // Función que envía 1 factura a Siesa con reintento automático ante cliente/inventario faltante.
    const enviarFacturaASiesa = async (consecutivo, payload, detallesFactura, tipoDoctoSiesa, meta, conversiones = []) => {
        const automatizaciones = [...conversiones];
        if (ctx.fechaDocto) automatizaciones.push(`fecha_docto:${ctx.fechaDocto}`);
        const lineasOmitidas = lineasValorCero(detallesFactura);
        lineasOmitidas.forEach(l => automatizaciones.push(`linea_valor_cero_omitida:${l.item}`));
        const registrar = async (resultado) => {
            await logger.registrarResultado(resultado, { ...meta, automatizaciones });
            // Notificar por correo si es un error final
            if (!resultado.ok) {
                notifier.sendErrorNotification({
                    tipo: resultado.tipo,
                    consecutivo: resultado.consecutivo,
                    mensaje: resultado.mensaje,
                    co: meta.co,
                    caja: meta.caja,
                    fecha: meta.fecha_factura,
                    cliente_nit: meta.cliente_nit,
                    neto: meta.neto,
                }).catch(err => console.error(`⚠️ Error en notificación de error: ${err.message}`));
            }
            // Incluir co/caja en el resultado para que el snapshot de corrida (sps_corridas)
            // y el Historial del frontend puedan mostrar de qué CO/Caja es cada CNZ/CFZ.
            return { ...resultado, co: meta.co, caja: meta.caja };
        };
        // Bucle acotado de automatización: reintenta el envío mientras el error siga siendo
        // "automatizable" (cliente faltante o inventario insuficiente), inyectando en CADA
        // ronda lo NUEVO que Siesa reporte (sirve igual para CNZ y CFZ, y cubre el caso de
        // que un reintento revele una falta adicional). Tope de rondas para evitar bucles infinitos.
        const MAX_RONDAS = Math.max(1, parseInt(process.env.MAX_RONDAS_AJUSTE || '3'));
        let clientesSincronizados = false;
        let fallosInyeccion = 0; // fallos CONSECUTIVOS del ajuste de inventario
        let cxcConvergido = false; // ya se aplicó UNA vez el ajuste de redondeo cartera↔CxC
        let cnzSinCajaIntentado = false; // ya se probó UNA vez la CNZ en elaboración y sin Caja
        let cnzEnElaboracion = false;    // el payload vigente va en elaboración (IND_ESTADO 0, sin Caja)
        for (let ronda = 0; ronda <= MAX_RONDAS; ronda++) {
            try {
                const responseSiesa = await axios.post(URL_SIESA_POST, payload, {
                    headers: {
                        'ConniKey': process.env.CONNI_KEY,
                        'ConniToken': process.env.CONNI_TOKEN,
                        'Content-Type': 'application/json'
                    }
                });
                if (cnzEnElaboracion) {
                    // Se registra como OK a propósito: la nota YA existe en Siesa (en elaboración), y
                    // solo el estado OK la excluye de obtenerConsecsExitosos. Dejarla como FALLO la
                    // reenviaría en la próxima corrida y la duplicaría.
                    const msgElaboracion = 'Nota crédito insertada EN ELABORACIÓN y sin caja (saldo de caja insuficiente). Debe completarse en Siesa.';
                    automatizaciones.push('cnz_en_elaboracion_sin_caja');
                    console.log(`📝 [${tipoDoctoSiesa} ${consecutivo}] ${msgElaboracion}`);
                    return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: true, mensaje: msgElaboracion });
                }
                const sufijo = automatizaciones.length > 0 ? ' (tras automatización)' : '';
                if (conversiones.length > 0) {
                    notifier.sendConversionNotification({
                        tipo: tipoDoctoSiesa,
                        consecutivo,
                        conversiones,
                        co: meta.co,
                        caja: meta.caja,
                        fecha: meta.fecha_factura,
                        neto: meta.neto,
                    }).catch(err => console.error(`⚠️ Error en notificación de conversión: ${err.message}`));
                }
                // Un solo aviso por factura: en el CFZ, que es la salida real de inventario.
                if (lineasOmitidas.length > 0 && tipoDoctoSiesa === 'CFZ') {
                    notifier.sendLineasValorCeroNotification({
                        tipo: tipoDoctoSiesa,
                        consecutivo,
                        co: meta.co,
                        caja: meta.caja,
                        fecha: meta.fecha_factura,
                        lineas: lineasOmitidas,
                    }).catch(err => console.error(`⚠️ Error en notificación de líneas en $0: ${err.message}`));
                }
                return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: true, mensaje: (responseSiesa.data.mensaje || 'OK') + sufijo });
            } catch (error) {
                // Error sin detalle estructurado de Siesa (red, timeout, 500, etc.) -> no automatizable.
                if (!(error.response && error.response.data && error.response.data.detalle)) {
                    const msg = error.response?.data ? JSON.stringify(error.response.data) : error.message;
                    return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: false, mensaje: msg });
                }

                const errores = error.response.data.detalle;
                const faltaCliente = Array.isArray(errores) && errores.some(e => e.f_detalle && (
                    e.f_detalle.toLowerCase().includes('cliente no existe') ||
                    e.f_detalle.toLowerCase().includes('sucursal del cliente') ||
                    e.f_detalle.toLowerCase().includes('sucursal de la')
                ));
                const faltaInventario = Array.isArray(errores) && errores.some(e => e.f_detalle && e.f_detalle.includes('Item sin cantidad disponible'));

                // Deadlock en Siesa: error transitorio de concurrencia, no de datos.
                // Reintentar con pausa para dar tiempo a que se libere el lock.
                const esDeadlock = Array.isArray(errores) && errores.some(e =>
                    e.f_detalle && e.f_detalle.toLowerCase().includes('deadlocked')
                );
                if (esDeadlock) {
                    console.log(`🔁 [${tipoDoctoSiesa} ${consecutivo}] Deadlock en Siesa — pausa y reintento (ronda ${ronda + 1}/${MAX_RONDAS + 1})...`);
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }

                let accionTomada = false;

                // Error no automatizable (maestras, valor inválido, etc.) -> fallo definitivo,
                // SALVO el descuadre de redondeo "cartera vs CxC", que sí convergemos abajo.
                if (!faltaCliente && !faltaInventario) {
                    // CONVERGENCIA cartera = CxC (data-driven, sin adivinar redondeo).
                    // Siesa reporta en el error sus DOS valores ya calculados:
                    //   - cartera = su recálculo del IVA por línea (FIJO; no depende de lo que enviemos).
                    //   - CxC     = nuestro total declarado (sale del IVA que mandamos).
                    // Lo único que calculamos es una RESTA de esos datos de Siesa: delta = cartera − CxC.
                    // Sumamos ese delta exacto a la línea de IVA (TASA>0) más grande -> nuestra CxC se
                    // mueve hasta la cartera de Siesa -> cuadran. También se ajusta la Caja para mantener
                    // el pago consistente. Se hace UNA sola vez y solo si |delta| ≤ $10 (rango de
                    // redondeo); un delta mayor es un error real y se deja fallar.
                    const errorCarteraCxC = Array.isArray(errores) && errores.find(e =>
                        e.f_detalle && e.f_detalle.includes('Valor cartera:')
                    );
                    if (errorCarteraCxC && !cxcConvergido) {
                        const match = errorCarteraCxC.f_detalle.match(/Valor cartera:\s*([\d.]+).*?Valor CxC:\s*([\d.]+)/);
                        if (match) {
                            const cartera = parseFloat(match[1]);
                            const cxc = parseFloat(match[2]);
                            const delta = Math.round(cartera - cxc); // p.ej. 72449 − 72446 = +3
                            // Línea de IVA con TASA>0 y mayor VALOR_TOTAL: ahí absorbemos el delta
                            // (no se toca ICO/TASA=0, ni VALOR_BRUTO, ni descuentos).
                            const lineaIva = (payload.Impuestos || [])
                                .filter(i => parseFloat(i.TASA) > 0)
                                .sort((a, b) => parseFloat(b.VALOR_TOTAL) - parseFloat(a.VALOR_TOTAL))[0];
                            if (delta !== 0 && Math.abs(delta) <= 10 && lineaIva) {
                                console.log(`🔁 [${tipoDoctoSiesa} ${consecutivo}] Convergiendo a la cartera de Siesa: cartera $${cartera} vs CxC $${cxc} -> ${delta > 0 ? '+' : ''}${delta} al IVA y reintentando...`);
                                lineaIva.VALOR_TOTAL = formatDecimal(parseFloat(lineaIva.VALOR_TOTAL) + delta);
                                // El delta se suma a la línea de Caja MÁS GRANDE (no a Caja[0]): la Caja
                                // puede traer una 2ª línea EFE chica de ajuste de redondeo, y un delta
                                // negativo sobre esa línea chica la dejaría en negativo. La línea mayor
                                // absorbe ±10 sin riesgo. El total de la Caja se mueve por 'delta' igual.
                                if (payload.Caja && payload.Caja.length > 0) {
                                    const lineaCaja = [...payload.Caja].sort((a, b) => parseFloat(b.VLR_MEDIO_PAGO) - parseFloat(a.VLR_MEDIO_PAGO))[0];
                                    lineaCaja.VLR_MEDIO_PAGO = formatDecimal(parseFloat(lineaCaja.VLR_MEDIO_PAGO) + delta);
                                }
                                automatizaciones.push(`cuadre_cxc:${delta}`);
                                cxcConvergido = true;
                                accionTomada = true; // NO retornamos: el for re-POSTea con el IVA ya alineado
                            }
                        }
                    }
                    // FALLBACK CNZ sin saldo de caja (regla del jefe de tienda): si Siesa rechaza la
                    // nota crédito porque la caja no tiene saldo, se inserta EN ELABORACIÓN
                    // (IND_ESTADO 0) y SIN el bloque Caja, solo con los movimientos. Una sola vez,
                    // solo CNZ (CFZ no aplica) y sin consumir ronda: es un reintento aparte del
                    // bucle de cliente/inventario, y el flag impide que se repita.
                    const faltaSaldoCaja = Array.isArray(errores) && errores.some(e =>
                        e.f_detalle && /saldo de caja del auxiliar .* debe ser mayor o igual a 0/i.test(e.f_detalle)
                    );
                    if (!accionTomada && tipoDoctoSiesa === 'CNZ' && faltaSaldoCaja && !cnzSinCajaIntentado && payload.Caja) {
                        cnzSinCajaIntentado = true;
                        cnzEnElaboracion = true;
                        console.log(`📝 [${tipoDoctoSiesa} ${consecutivo}] Saldo de caja insuficiente. Reintentando EN ELABORACIÓN (IND_ESTADO 0) y sin Caja...`);
                        // Copia: no se muta el payload original. Se reasigna para que cualquier
                        // reintento posterior (ej. deadlock) siga enviando la versión sin Caja.
                        const { Caja: _cajaOmitida, ...payloadSinCaja } = payload;
                        payloadSinCaja["Docto. ventas comercial"] = (payload["Docto. ventas comercial"] || []).map(h => ({ ...h, "IND_ESTADO": 0 }));
                        payload = payloadSinCaja;
                        ronda--; // no consume ronda de automatización
                        continue;
                    }
                    if (!accionTomada) {
                        return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: false, mensaje: JSON.stringify(error.response.data) });
                    }
                }

                // Sin rondas restantes y Siesa sigue pidiendo automatización -> fallo.
                if (ronda >= MAX_RONDAS) {
                    return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: false, mensaje: `Agotadas ${MAX_RONDAS} ronda(s) de automatización: ${JSON.stringify(error.response.data)}` });
                }

                if (faltaCliente && !clientesSincronizados) {
                    console.log(`⚠️ [${tipoDoctoSiesa} ${consecutivo}] Cliente no existe en Siesa. Ejecutando syncPOS()...`);
                    // Siesa devuelve el NIT en `f_valor` (ej. "42683051" o "900200807-1").
                    // Algunos POS guardan el NIT con sufijo (900200807-1) y otros sin él (42683051).
                    // Extraemos TANTEO: primero el valor completo, luego el base sin guión.
                    // syncPOS se encarga de matchear cualquiera de los dos formatos.
                    const nitsFaltantes = [...new Set(
                        errores
                            .filter(e => e.f_detalle && (
                                e.f_detalle.toLowerCase().includes('cliente no existe') ||
                                e.f_detalle.toLowerCase().includes('sucursal del cliente') ||
                                e.f_detalle.toLowerCase().includes('sucursal de la')
                            ))
                            .flatMap(e => {
                                const raw = String(e.f_valor || '').trim();
                                if (!raw) return [];
                                const base = raw.split('-')[0].trim();
                                // Si el raw ya es igual al base, no duplicar
                                return raw === base ? [base] : [raw, base];
                            })
                            .filter(Boolean)
                    )];
                    console.log(`🎯 [${tipoDoctoSiesa} ${consecutivo}] NIT(s) faltante(s) detectado(s): ${nitsFaltantes.join(', ') || '(ninguno extraído)'}`);
                    automatizaciones.push(`sync_cliente:${nitsFaltantes.join(',') || 'all'}`);
                    try {
                        await syncPOS(nitsFaltantes.length > 0 ? nitsFaltantes : null);
                        clientesSincronizados = true; // no reintentar syncPOS en rondas siguientes
                        accionTomada = true;
                    } catch (syncError) {
                        console.error(`❌ [${tipoDoctoSiesa} ${consecutivo}] Error en syncPOS:`, syncError.message);
                    }
                }

                if (faltaInventario) {
                    console.log(`⚠️ [${tipoDoctoSiesa} ${consecutivo}] Inventario insuficiente (ronda ${ronda + 1}/${MAX_RONDAS}). Inyectando lo que reporta Siesa...`);
                    automatizaciones.push(`ajuste_inventario:${consecutivo}`);
                    try {
                        const consecAjuste = parseInt(Date.now().toString().slice(-7));
                        const itemsInyectados = await ajustarInventario(errores, detallesFactura, consecAjuste, ctx.fechaDocto || null, ctx.modoDocumentos === true) || [];
                        if (itemsInyectados.length > 0) {
                            meta.cpeItems = [...(meta.cpeItems || []), ...itemsInyectados];
                            // Notificar ajuste de inventario
                            notifier.sendCpeNotification({
                                tipo: tipoDoctoSiesa,
                                consecutivo,
                                items: itemsInyectados,
                                co: meta.co,
                                caja: meta.caja,
                                fecha: meta.fecha_factura,
                            }).catch(err => console.error(`⚠️ Error en notificación de CPE: ${err.message}`));
                        }
                        accionTomada = true;
                        fallosInyeccion = 0;
                    } catch (ajusteError) {
                        console.error(`❌ [${tipoDoctoSiesa} ${consecutivo}] Error en ajuste de inventario:`, ajusteError.message);
                        // El ajuste LANZÓ, pero el stock pudo haberse inyectado parcialmente, o por
                        // otra factura concurrente del mismo lote. Damos un reintento del documento
                        // (puede que el stock ya esté), salvo que la inyección haya fallado 2 veces
                        // seguidas -> ahí sí lo tratamos como irrecuperable en esta corrida.
                        fallosInyeccion++;
                        if (fallosInyeccion < 2) {
                            accionTomada = true;
                            console.log(`↻ [${tipoDoctoSiesa} ${consecutivo}] Reintento de cortesía: el stock pudo haberse inyectado de todos modos.`);
                        }
                    }
                }

                // Si en esta ronda no se pudo hacer nada nuevo (ej. cliente ya sincronizado pero
                // sigue rebotando, o el ajuste falló), no tiene sentido seguir reintentando.
                if (!accionTomada) {
                    return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: false, mensaje: `Sin más automatización posible: ${JSON.stringify(error.response.data)}` });
                }

                console.log(`🔁 [${tipoDoctoSiesa} ${consecutivo}] Reintentando envío (ronda ${ronda + 1})...`);
                // El for vuelve a iterar -> nuevo POST con el inventario/cliente ya corregido.
            }
        }

        // Salvaguarda (no debería alcanzarse): salimos del for sin retornar.
        return await registrar({ consecutivo, tipo: tipoDoctoSiesa, ok: false, mensaje: 'No se pudo enviar tras agotar reintentos.' });
    };

    // Construir la lista de tareas (1 por factura aplicable a este paso).
    // Aplica idempotencia: si una factura YA está como OK en Supabase
    // (para este tipo CFZ/CNZ), se omite silenciosamente. Las que están en FALLO sí se reintentan.
    const consecsExitosos = await logger.obtenerConsecsExitosos();
    const omitidas = [];
    const tareas = [];
    // NOTA: ICO ya no se salta — se envía a Siesa con VLR_UNI corregido
    facturasOrdenadas.forEach(key => {
        const { co, caja, consec: consecutivo } = parseKey(key);
        const fac = facturas[key];
        const enc = fac.items[0];
        const meta = {
            fecha_factura: enc.FECHA_DOCTO ? enc.FECHA_DOCTO.split('T')[0] : null,
            cliente_nit: enc.NitTercero,
            items: fac.items.length,
            neto: enc.VrNetoDocto,
            co,
            caja
        };

        if (pasoActual === 1) {
            const tipoDocto = 'CNZ';
            const keyCNZ = `${tipoDocto}:${co}:${caja}:${consecutivo}`;
            if (consecsExitosos.has(keyCNZ)) {
                omitidas.push(`${tipoDocto} ${consecutivo}`);
                return;
            }
            const conversiones = [];
            const payload = generarPayloadDocumento(fac, enc, 'CNZ', co, caja, conversiones);
            meta.impuestos = (payload.Impuestos || []).map(i => {
                const pm = (payload.Movimientos || []).find(
                    x => x.nro_registro === i.NRO_REGISTRO && x.consec_docto === i.CONSEC_DOCTO && x.id_tipo_docto === i.TIPO_DOCTO
                );
                const pd = (payload.Descuentos || []).find(
                    x => x.nro_registro === i.NRO_REGISTRO && x.consec_docto === i.CONSEC_DOCTO && x.id_tipo_docto === i.TIPO_DOCTO
                );
                const dsctoVal = pd ? parseFloat(pd.vlr_tot || 0) : 0;
                const baseGravable = pm ? parseFloat(pm.VALOR_BRUTO) - dsctoVal : 0;
                return {
                    NRO_REGISTRO: i.NRO_REGISTRO,
                    ID_LLAVE_IMPUESTO: i.ID_LLAVE_IMPUESTO,
                    TASA: i.TASA,
                    PORCENTAJE_BASE: i.PORCENTAJE_BASE,
                    VLR_UNI: i.VLR_UNI,
                    VALOR_TOTAL: i.VALOR_TOTAL,
                    BASE_GRAVABLE: String(Math.round(baseGravable))
                };
            });
            tareas.push({ consecutivo, payload, detalles: fac.items, tipo: tipoDocto, meta, conversiones });
        } else if (pasoActual === 3) {
            const tipoDoc = 'CFZ';
            const keyCFZ = `${tipoDoc}:${co}:${caja}:${consecutivo}`;
            if (consecsExitosos.has(keyCFZ)) {
                omitidas.push(`${tipoDoc} ${consecutivo}`);
                return;
            }
            const conversiones = [];
            const payload = generarPayloadDocumento(fac, enc, 'CFZ', co, caja, conversiones);
            meta.impuestos = (payload.Impuestos || []).map(i => {
                const pm = (payload.Movimientos || []).find(
                    x => x.nro_registro === i.NRO_REGISTRO && x.consec_docto === i.CONSEC_DOCTO && x.id_tipo_docto === i.TIPO_DOCTO
                );
                const pd = (payload.Descuentos || []).find(
                    x => x.nro_registro === i.NRO_REGISTRO && x.consec_docto === i.CONSEC_DOCTO && x.id_tipo_docto === i.TIPO_DOCTO
                );
                const dsctoVal = pd ? parseFloat(pd.vlr_tot || 0) : 0;
                const baseGravable = pm ? parseFloat(pm.VALOR_BRUTO) - dsctoVal : 0;
                return {
                    NRO_REGISTRO: i.NRO_REGISTRO,
                    ID_LLAVE_IMPUESTO: i.ID_LLAVE_IMPUESTO,
                    TASA: i.TASA,
                    PORCENTAJE_BASE: i.PORCENTAJE_BASE,
                    VLR_UNI: i.VLR_UNI,
                    VALOR_TOTAL: i.VALOR_TOTAL,
                    BASE_GRAVABLE: String(Math.round(baseGravable))
                };
            });
            tareas.push({ consecutivo, payload, detalles: fac.items, tipo: tipoDoc, meta, conversiones });
        }
    });

    if (omitidas.length > 0) {
        console.log(`⏭️ Omitidas por idempotencia (ya procesadas OK): ${omitidas.length} -> ${omitidas.join(', ')}`);
    }

    if (tareas.length === 0) {
        console.log(`ℹ️ Paso ${pasoActual === 3 ? 'CFZ' : 'CNZ'}: no hay facturas aplicables.`);
        return [];
    }

    // Se omite respaldo local (ahora todo se persiste en Supabase via logger.js)

    // Procesar con pool de concurrencia configurable.
    const CONCURRENCIA = Math.max(1, parseInt(process.env.CONCURRENCIA || '2'));
    console.log(`\n🚀 Enviando ${tareas.length} factura(s) al paso ${pasoActual === 3 ? 'CFZ' : 'CNZ'} con concurrencia=${CONCURRENCIA}...`);

    const resultados = [];
    for (let i = 0; i < tareas.length; i += CONCURRENCIA) {
        const lote = tareas.slice(i, i + CONCURRENCIA);
        const resLote = await Promise.allSettled(
            lote.map(t => enviarFacturaASiesa(t.consecutivo, t.payload, t.detalles, t.tipo, t.meta, t.conversiones))
        );
        for (let idx = 0; idx < resLote.length; idx++) {
            const r = resLote[idx];
            if (r.status === 'fulfilled') {
                resultados.push(r.value);
                const icon = r.value.ok ? '✅' : '❌';
                console.log(`${icon} [${r.value.tipo} ${r.value.consecutivo}] ${r.value.mensaje}`);
            } else {
                const t = lote[idx];
                const fallo = { consecutivo: t.consecutivo, tipo: t.tipo, ok: false, mensaje: r.reason?.message || 'Error desconocido', co: t.meta.co, caja: t.meta.caja };
                await logger.registrarResultado(fallo, t.meta);
                resultados.push(fallo);
                console.log(`❌ [${t.tipo} ${t.consecutivo}] ${r.reason?.message || 'Error desconocido'}`);
            }
        }
    }

    return resultados;
}

// Muestreo determinista DISTRIBUIDO: sobre la lista de consecutivos del día (ya ordenada),
// toma `porcentaje`% repartidos de punta a punta (no los primeros, no al azar). Es
// REPRODUCIBLE: con los mismos consecs del día siempre elige EXACTAMENTE los mismos → un
// reintento del job no procesa de más (seguro con la idempotencia). Redondeo al entero más
// cercano, mínimo 1 si hay al menos una factura.
//   Ej.: 60 consecs, 10% → target 6 → índices 0,10,20,30,40,50.
function muestreoDistribuido(ordenados, porcentaje) {
    const total = ordenados.length;
    if (total === 0) return [];
    const target = Math.max(1, Math.round(total * (porcentaje / 100)));
    const elegidos = [];
    for (let i = 0; i < target; i++) {
        const idx = Math.min(total - 1, Math.round((i * total) / target));
        elegidos.push(ordenados[idx]);
    }
    return [...new Set(elegidos)]; // dedup defensivo si dos índices colapsan (target ≈ total)
}

// CO(s) genéricos soportados (para validar GEN_COS en el cron).
const COS_GEN_SOPORTADOS = Object.keys(CONFIG_GEN);

// Corre el flujo genérico de UN CO (opciones.co, default '011').
async function syncGen(opciones = {}) {
    const co = String(opciones.co || '011').trim();

    // --- Reproceso manual (opciones o env): fuente, documentos, tipos, fechaDocto ---
    // Sin estas entradas el comportamiento es EXACTAMENTE el del cron (muestreo 10% de la fuente viva).
    const fuente = String(opciones.fuente ?? process.env.FUENTE_GEN ?? 'vivo').trim().toLowerCase() || 'vivo';
    if (fuente !== 'vivo' && fuente !== 'acumulado') {
        throw new Error(`fuente inválida: "${fuente}". Valores permitidos: vivo | acumulado.`);
    }
    const documentosRaw = opciones.documentos ?? process.env.DOCUMENTOS_GEN ?? '';
    const { validos: documentosValidos, invalidos: documentosInvalidos } = parsearDocumentos(documentosRaw);
    documentosInvalidos.forEach(i => console.warn(`⚠️ Documento con formato inválido, se omite: "${i}" (formato esperado CO-CAJA-CONSEC, ej. 011-Z01-36298).`));
    // Se pidieron documentos pero ninguno es válido: se aborta. Sin esta guarda el flujo caería al
    // muestreo diario y enviaría facturas que nadie pidió.
    const hayDocumentosPedidos = Array.isArray(documentosRaw) ? documentosRaw.length > 0 : String(documentosRaw).trim() !== '';
    if (hayDocumentosPedidos && documentosValidos.length === 0) {
        throw new Error('Se recibieron documentos pero ninguno tiene formato válido (CO-CAJA-CONSEC). No se procesa nada.');
    }
    // Solo se procesan los documentos del CO que se está corriendo.
    const coNorm = co.padStart(3, '0');
    const documentosDelCo = documentosValidos.filter(d => d.co === coNorm);
    const modoDocumentos = documentosValidos.length > 0;
    const tiposSeleccionados = normalizarTipos(opciones.tipos ?? process.env.TIPOS_GEN ?? '');
    const fechaDoctoForzada = validarFechaDocto(opciones.fechaDocto ?? process.env.FECHA_DOCTO_GEN ?? '');
    exigirDocumentos({ tipos: tiposSeleccionados, fechaDocto: fechaDoctoForzada, hayDocumentos: modoDocumentos });
    if (fuente === 'acumulado' && !modoDocumentos) {
        throw new Error('fuente=acumulado requiere `documentos`. Se aborta la corrida sin procesar nada (evita enviar días completos de facturas).');
    }
    if (modoDocumentos && documentosDelCo.length === 0) {
        console.log(`ℹ️ Ningún documento solicitado pertenece al CO ${co}. Nada que procesar.`);
        return { total: 0, ok: 0, fail: 0, detalle: [], muestra: 0, genericasDia: 0, co };
    }

    const ctx = contextoGen(co, fuente); // lanza si el CO no está soportado
    const L = ctx.label;
    ctx.modoDocumentos = modoDocumentos;
    ctx.documentos = documentosDelCo;
    ctx.fechaDocto = fechaDoctoForzada;
    // En modo documentos la fecha solo filtra si se pidió explícitamente (opciones.fecha / MUESTRA_FECHA_011).
    ctx.fechaFiltro = modoDocumentos ? (String(opciones.fecha || process.env.MUESTRA_FECHA_011 || '').trim() || null) : null;
    ctx.cacheAcum = {}; // caché por corrida de la fuente acumulada (compartido por CNZ y CFZ)
    ctx.pasoLog = tiposSeleccionados.includes('CFZ') ? 3 : 1;

    // Resetear caché de inventario y costos al inicio de cada corrida (también entre COs del mismo
    // proceso): el CO anterior pudo inyectar ajustes de inventario en Siesa, y la caché tiene TTL de
    // solo 5 min, así que reutilizarla arriesga datos viejos. El costo es una descarga de minutos.
    _inventarioPromise = null;
    _inventarioData = null;
    _inventarioTimestamp = 0;
    _costoPromise = null;
    _costoData = null;
    _costoTimestamp = 0;

    // Día objetivo: HOY en America/Bogota (NUNCA la fecha del server SQL de Connekta, que no
    // coincide). El job corre al cierre de la jornada pero ANTES de que el POS cierre el día,
    // porque las tablas vivas solo conservan el día en curso (ver nota en las URLs de arriba).
    // Se puede forzar otra fecha con MUESTRA_FECHA_011=YYYY-MM-DD u opciones.fecha.
    const fechaObjetivo = (opciones.fecha || process.env.MUESTRA_FECHA_011
        || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' })).toString().trim();

    // Porcentaje del muestreo (default 10). Override: opciones.porcentaje o MUESTRA_PORCENTAJE_011.
    const porcRaw = opciones.porcentaje ?? process.env.MUESTRA_PORCENTAJE_011;
    const porcentaje = Number.isFinite(parseFloat(porcRaw)) && parseFloat(porcRaw) > 0
        ? parseFloat(porcRaw)
        : 10;

    console.log("==========================================");
    console.log(`🌙 FLUJO ${L} GENÉRICOS (muestreo diario)`);
    console.log(`   Fecha objetivo=${fechaObjetivo} | Muestreo=${porcentaje}% | Entorno=${ENTORNO}`);
    console.log("==========================================");

    // 1) CALCULAR LA MUESTRA una sola vez (compartida por CNZ y CFZ). Traemos el detalle
    //    (query _<co>_gen: CO / cajas / genéricos / últimos ~2 días, PAGINADO completo), nos
    //    quedamos con las facturas del día objetivo y tomamos el 10% distribuido.
    //    Las facturas se identifican por CAJA|CONSEC (no solo consec): con varias cajas el mismo
    //    consecutivo puede existir en cada una. Orden: caja asc, luego consec numérico asc.
    // Modo documentos (reproceso manual): NO hay muestreo ni lectura previa; la "muestra" son
    // exactamente los documentos pedidos de este CO y cada paso los busca en la fuente.
    const detalleRaw = modoDocumentos ? [] : await fetchPaginadoCompleto(ctx.urlDetalle, `Ventas${L}`);
    const consecsDelDia = modoDocumentos ? documentosDelCo.map(d => `${d.caja}|${d.consec}`) : [...new Set(
        (Array.isArray(detalleRaw) ? detalleRaw : [])
            .filter(d => (d.FECHA_DOCTO || '').toString().split('T')[0] === fechaObjetivo)
            .filter(d => String(d.CONSEC_DOCTO ?? '').trim())
            .map(claveMuestra)
    )].sort((a, b) => {
        const [cajaA, consecA] = a.split('|');
        const [cajaB, consecB] = b.split('|');
        if (cajaA !== cajaB) return cajaA < cajaB ? -1 : 1;
        return (parseInt(consecA, 10) || 0) - (parseInt(consecB, 10) || 0);
    });

    const muestra = modoDocumentos ? consecsDelDia : muestreoDistribuido(consecsDelDia, porcentaje);
    const muestraClaves = new Set(muestra);
    const muestraEtiquetas = muestra.map(etiquetaMuestra);

    if (modoDocumentos) {
        console.log(`📌 Reproceso manual de ${L}: fuente=${fuente} | tipos=${tiposSeleccionados.join('+')} | fecha de inserción=${fechaDoctoForzada || '(original)'}${ctx.fechaFiltro ? ` | fecha=${ctx.fechaFiltro}` : ''}`);
        console.log(`🎯 Documentos solicitados (sin muestreo): ${muestra.length} → [${muestraEtiquetas.join(', ')}]`);
    } else {
        console.log(`📊 Genéricas del día ${fechaObjetivo}: ${consecsDelDia.length} factura(s)`);
        console.log(`🎯 Muestra (${porcentaje}% distribuido, mín 1): ${muestra.length} → [${muestraEtiquetas.join(', ')}]`);
    }

    if (muestra.length === 0) {
        // Diagnóstico: si la query trajo datos pero NINGUNO del día objetivo, mostramos qué días
        // sí vinieron. Así se distingue "la tienda no vendió" de "estamos mirando el día equivocado
        // / la fuente no tiene ese día todavía".
        const fechasDisponibles = [...new Set(
            (Array.isArray(detalleRaw) ? detalleRaw : [])
                .map(d => (d.FECHA_DOCTO || '').toString().split('T')[0])
                .filter(Boolean)
        )].sort();
        console.log(`ℹ️ No hay facturas genéricas para el día objetivo ${fechaObjetivo}. Nada que procesar.`);
        if (fechasDisponibles.length > 0) {
            console.warn(`⚠️ La query SÍ devolvió datos, pero de otros días: ${fechasDisponibles.join(', ')}. Revisá el día objetivo.`);
        } else {
            console.warn('⚠️ La query no devolvió NINGÚN registro.');
            console.warn('   Causa más probable: el POS YA CERRÓ EL DÍA y vació las tablas vivas (t9820/t9830),');
            console.warn('   que son las que lee este flujo. Los documentos ya están en los acumulados (t9920/t9930).');
            console.warn('   👉 Hay que correr el job MÁS TEMPRANO (antes del cierre de la tienda).');
        }
        return { total: 0, ok: 0, fail: 0, detalle: [], muestra: 0, genericasDia: consecsDelDia.length, co };
    }

    // DRY-RUN: solo muestra qué consecutivos se procesarían y sale SIN enviar nada a Siesa.
    // Pensado para el primer test seguro (MUESTRA_DRY_RUN=true o opciones.dryRun=true).
    if (opciones.dryRun === true || (process.env.MUESTRA_DRY_RUN || 'false').toLowerCase() === 'true') {
        console.log("🧪 DRY-RUN activado — NO se envía nada a Siesa. Muestra calculada arriba. Fin.");
        return {
            total: 0, ok: 0, fail: 0, detalle: [], dryRun: true,
            muestra: muestra.length, genericasDia: consecsDelDia.length, consecs: muestraEtiquetas, co,
        };
    }

    // 2) EJECUTAR el flujo CNZ→CFZ SOLO sobre la muestra (misma mecánica que el flujo normal).
    //    Ambos pasos reciben el MISMO muestraClaves → procesan exactamente las mismas facturas.
    //    MUESTRA_SOLO_CNZ=true corta en CNZ (para pruebas).
    console.log("   Ejecutando primero Notas Crédito (CNZ) y luego Facturas (CFZ)...");
    const soloCNZ = (process.env.MUESTRA_SOLO_CNZ || 'false').toLowerCase() === 'true';
    // `tipos` (reproceso manual) puede omitir CNZ o CFZ; por default ambos (comportamiento del cron).
    const resCNZ = tiposSeleccionados.includes('CNZ') ? ((await ejecutarPaso(1, muestraClaves, ctx)) || []) : [];
    let resCFZ = [];
    if (!tiposSeleccionados.includes('CFZ')) {
        console.log("ℹ️ Tipos seleccionados sin CFZ — se omite el paso CFZ.");
    } else if (!soloCNZ) {
        resCFZ = (await ejecutarPaso(3, muestraClaves, ctx)) || [];
    } else {
        console.log("🧪 Modo SOLO CNZ activado — se omite el paso CFZ.");
    }

    const todos = [...resCNZ, ...resCFZ];
    const okCount = todos.filter(r => r.ok).length;
    const failCount = todos.length - okCount;

    console.log("\n==========================================");
    console.log(`📊 RESUMEN FINAL (${L} GENÉRICOS)`);
    console.log("==========================================");
    console.log(`Muestra=${muestra.length}/${consecsDelDia.length} facturas | Total docs=${todos.length}  |  ✅ OK: ${okCount}  |  ❌ Fallidas: ${failCount}`);
    todos.forEach(r => {
        const icon = r.ok ? '✅' : '❌';
        const msg = r.mensaje && r.mensaje.length > 150 ? r.mensaje.slice(0, 150) + '...' : r.mensaje;
        console.log(`  ${icon} [${r.tipo} ${r.consecutivo}] ${msg}`);
    });
    console.log("==========================================\n");

    // Snapshot de la corrida + maestras faltantes (mismas tablas que el flujo normal).
    // NOTA: NO se llama guardarEstadisticasDiarias — las estadísticas POS las mantiene el
    // flujo normal; este flujo solo ENVÍA documentos genéricos del CO, no toca stats.
    try {
        const idCorrida = await logger.guardarCorrida({
            total: todos.length,
            ok: okCount,
            fail: failCount,
            detalle: todos
        });
        await logger.generarReporteMaestras();
        console.log(`📝 Logs actualizados en Supabase (corrida ${idCorrida}).`);
    } catch (e) {
        console.warn(`⚠️ Error guardando logs: ${e.message}`);
    }

    return {
        total: todos.length, ok: okCount, fail: failCount, detalle: todos,
        muestra: muestra.length, genericasDia: consecsDelDia.length, co,
    };
}

module.exports = {
    syncGen,
    // Alias retrocompatible: sync011Gen({}) sigue corriendo el CO 011 por default.
    sync011Gen: syncGen,
    COS_GEN_SOPORTADOS,
    contextoGen,
};

