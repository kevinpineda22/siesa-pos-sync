const axios = require('axios');
const { syncPOS } = require('./syncPOS');
const { normalizarDocumento, compararIdNitCliente } = require('./documento');
const { fechaParaReintento } = require('./fechaSistema');
const { gruposDeCOs } = require('./ordenCOs');
const logger = require('./logger');
const notifier = require('./notifier');
const { TIPOS_DOCUMENTO, normalizarTipos, validarFechaDocto, exigirDocumentos } = require('./opcionesReproceso');
require('dotenv').config();

const CIA = process.env.CIA || '7375';

// ──────────────────────────────────────────────────────────
// ENTORNO: PROD (default) vs QA
//   PROD → servicios.siesacloud.com
//   QA   → serviciosqa.siesacloud.com
//
// Connekta (lectura de datos POS) SIEMPRE apunta a PRODUCCIÓN
// porque los datos reales de ventas están ahí. Solo las URLs
// de escritura a Siesa se switchean según el entorno.
// ──────────────────────────────────────────────────────────
const ENTORNO = (process.env.ENTORNO_SIESA || 'PROD').toUpperCase();
const SIESA_DOMAIN = ENTORNO === 'QA' ? 'serviciosqa.siesacloud.com' : 'servicios.siesacloud.com';
const CONNEKTA_DOMAIN = 'servicios.siesacloud.com'; // siempre PROD para lectura POS

console.log(`🌍 ENTORNO_SIESA=${ENTORNO} | Connekta=${CONNEKTA_DOMAIN} | Siesa=${SIESA_DOMAIN}`);

// URLs de Connekta (lectura — siempre PROD)
const URL_VENTAS_DETALLE = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_venta_pos_dev`;
const URL_VENTAS_PAGOS = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_pagos_pos_dev`;
const URL_VENTAS_IMPUESTOS = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_imptos_pos_dev`;
// Queries sobre las tablas ACUMULADAS (últimos 7 días, cajas Z01/Z02). Mismas columnas y alias que
// las queries "_dev" (tablas vivas, que se vacían en el cierre diario del POS). Solo se usan en el
// reproceso manual (fuente='acumulado'); se leen paginadas porque superan el tamaño de una página.
const URL_VENTAS_DETALLE_ACUM = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_venta_pos_acum`;
const URL_VENTAS_PAGOS_ACUM = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_pagos_pos_acum`;
const URL_VENTAS_IMPUESTOS_ACUM = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_imptos_pos_acum`;
const URL_CONSULTA_INVENTARIO_BASE = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_consulta_inventario`;
// OJO: el costo promedio se lee de PRODUCCIÓN (servicios, no serviciosqa) a propósito: solo se
// CONSULTA (GET, no escribe nada) para tener el costo real.
const URL_COSTO_PROMEDIO_BASE = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_costo_promedio_dev`;
const INVENTARIO_TAM_PAGINA = parseInt(process.env.INVENTARIO_TAM_PAGINA || '1000');
const INVENTARIO_MAX_PAGINAS = parseInt(process.env.INVENTARIO_MAX_PAGINAS || '100');

const URL_VENTAS_STATS = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=${process.env.QUERY_STATS || 'merkahorro_venta_pos_stats_dev'}`;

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
    for (let intento = 1; intento <= MAX_REINTENTOS; intento++) {
        try {
            return await fetchPagina(baseUrl, pagina);
        } catch (error) {
            console.warn(`⚠️ ${etiqueta} pág ${pagina} (intento ${intento}/${MAX_REINTENTOS}): ${error.message}`);
            if (intento === MAX_REINTENTOS) {
                console.error(`❌ ${etiqueta} pág ${pagina} falló ${MAX_REINTENTOS} veces. Se omite esa página.`);
                return { registros: [], totalPaginas: null, fallida: true };
            }
            await new Promise(r => setTimeout(r, 1000 * intento)); // backoff incremental
        }
    }
    return { registros: [], totalPaginas: null };
}

// Descarga TODO un query paginado de Connekta.
// Estrategia: 1) página 1 secuencial para conocer el total; 2) páginas 2..N en
// POOL de concurrencia acotada (configurable con PAGINACION_CONCURRENCIA, default 4).
// El orden de los registros no importa (luego se indexan por item/bodega), así que
// el paralelismo es seguro para la correctitud. El reintento+backoff por página
// garantiza que ninguna página se pierda aunque Connekta dé ECONNRESET puntual.
// opciones.estricto: si una página falla tras los reintentos, LANZA en vez de omitirla. Se usa
// para las queries de facturas (fuente acumulada): una página perdida enviaría a Siesa facturas
// con líneas o impuestos incompletos. Inventario y costos siguen tolerando la pérdida.
async function fetchPaginadoCompleto(baseUrl, etiqueta, opciones = {}) {
    const CONC = Math.max(1, parseInt(process.env.PAGINACION_CONCURRENCIA || '4'));
    const TOPE_PAGINAS = 2000; // tope duro de seguridad
    const verificar = (r, pagina) => {
        if (opciones.estricto && r.fallida) {
            throw new Error(`${etiqueta}: la página ${pagina} no se pudo descargar. Se aborta para no enviar facturas incompletas.`);
        }
    };

    // 1) Página 1 (secuencial) -> nos dice el total de páginas.
    const primera = await fetchPaginaConReintento(baseUrl, 1, etiqueta);
    verificar(primera, 1);
    const todas = [...primera.registros];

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
        resultados.forEach((r, i) => verificar(r, lote[i]));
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

async function ajustarInventario(errores, itemsFactura, consecDocto, fechaDoctoForzada = null) {
    // El CPE va con la fecha de la factura que lo necesita: el sync corre de noche (10pm COT =
    // día siguiente en UTC) y con la fecha de la corrida el ajuste quedaba un día después.
    // Si el reproceso fuerza una fecha de inserción, el CPE usa esa misma fecha: el inventario
    // se valida contra el día en que quedará el documento, no contra el día original del POS.
    const fechaBase = fechaDoctoForzada || itemsFactura[0]?.FECHA_DOCTO;
    const fecha = formatDate(fechaBase)
        || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }).replace(/-/g, '');
    // El CPE va en el mismo CO que la factura que lo necesita (ver coDocumento).
    const coDocCPE = coDocumento(itemsFactura[0]?.CoDoc, fechaBase);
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

// Traduce el resultado de syncPOS a un motivo legible para el dashboard. Solo se usa si la
// factura termina fallando por cliente: sin esto el error mostraba un CLIENTE_FALTANTE genérico
// y la causa real (rechazo de Siesa, cliente ausente en el POS) quedaba solo en el log de Actions.
function describirResultadoSyncPOS(res, nits) {
    if (!res) return 'La sincronización del cliente no devolvió resultado';
    if (!res.success) {
        let detalle = res.error || '(sin detalle)';
        try {
            const obj = typeof detalle === 'string' ? JSON.parse(detalle) : detalle;
            if (Array.isArray(obj?.detalle)) {
                detalle = obj.detalle.map(d => d.f_detalle).filter(Boolean).join(' | ') || detalle;
            }
        } catch (_) { /* no es JSON: se usa el texto tal cual */ }
        return `No se pudo crear el cliente en Siesa: ${String(typeof detalle === 'string' ? detalle : JSON.stringify(detalle)).slice(0, 300)}`;
    }
    if (!res.creados) {
        const docs = [...new Set((nits || []).map(n => String(n).replace(/-\d+$/, '')))];
        return `El cliente ${docs.join(', ') || '(sin documento)'} no existe en la maestra POS: revisar el documento en el POS`;
    }
    return 'El cliente se creó en Siesa, pero la factura sigue sin encontrarlo: revisar que el documento de la factura coincida con el del cliente';
}

function formatDate(isoString) {
    if (!isoString) return "";
    return isoString.split('T')[0].replace(/-/g, '');
}

// CO con el que se crea el documento en Siesa (encabezado, movimientos, impuestos, descuentos,
// caja e id_caja). Desde CO_DOCUMENTO_DESDE Siesa tiene tipos de documento, consecutivos y caja
// contable configurados por CO (código de caja: ver cajaSiesa), así que el documento va en
// el CO de la venta. Los documentos con fecha anterior siguen en 001 para no mover a otro CO
// los reintentos de ventas viejas (ej. el cierre de mes de octubre 2026).
// Se decide por la FECHA DEL DOCUMENTO, no por la fecha de la corrida.
const CO_DOCUMENTO_DESDE = (process.env.CO_DOCUMENTO_DESDE || '2026-11-01').trim();

function coDocumento(coVenta, fechaDocto) {
    const fecha = (fechaDocto || '').toString().split('T')[0];
    const co = (coVenta ?? '').toString().trim();
    if (!fecha || !co || fecha < CO_DOCUMENTO_DESDE) return '001';
    return co.padStart(3, '0');
}

// Código de la caja contable en Siesa para el CO del documento. Casi todas las cajas usan el
// mismo código del CO (001, 007, 011), pero la del CO 003 está creada como "03" y no se puede
// crear una "003" (confirmado por la administradora de Siesa, nov-2026). Sin esta excepción
// Siesa rechaza con "La caja 003-003-COP no tiene configurada un auxiliar".
const CAJA_SIESA_POR_CO = { '003': '03' };

// Líneas con valor bruto 0 (obsequios del POS): Siesa rechaza el plano completo con "Movto
// Inventario: el valor bruto debe ser mayor a 0", aun cambiando el motivo. Por indicación de
// Siesa (nov-2026) se omiten del CNZ y del CFZ, y se avisa a inventarios para el ajuste manual.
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

// Normaliza la lista de documentos del reproceso manual. Acepta un array de strings o un string
// separado por comas, espacios o saltos de línea. Formato por ítem: CO-CAJA-CONSEC
// (ej. "001-Z02-36298", "3-Z01-00011694"). Devuelve { validos: [{co, caja, consec, clave}], invalidos: [] }.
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

// Llave normalizada de un registro de venta: CO (3 dígitos) | caja (mayúsculas) | consec (entero sin ceros a la izquierda).
function claveDocumento(d) {
    const co = (d.CoDoc ?? '').toString().trim().padStart(3, '0');
    const caja = (d.ID_TIPO_DOCTO ?? '').toString().trim().toUpperCase();
    const n = parseInt(d.CONSEC_DOCTO, 10);
    const consec = Number.isFinite(n) ? String(n) : String(d.CONSEC_DOCTO ?? '').trim();
    return `${co}|${caja}|${consec}`;
}

// Lee las 3 queries ACUMULADAS (paginadas) UNA sola vez por corrida y reutiliza el resultado en
// los pasos CNZ y CFZ. `cache` es un objeto creado por syncVentas (no hay estado global entre corridas).
function leerAcumuladoUnaVez(cache) {
    if (!cache.promesa) {
        cache.promesa = (async () => {
            console.log('📥 Fuente ACUMULADO: descargando las 3 queries _acum (una sola vez por corrida)...');
            const detalles = await fetchPaginadoCompleto(URL_VENTAS_DETALLE_ACUM, 'Ventas acum', { estricto: true });
            const pagos = await fetchPaginadoCompleto(URL_VENTAS_PAGOS_ACUM, 'Pagos acum', { estricto: true });
            const impuestos = await fetchPaginadoCompleto(URL_VENTAS_IMPUESTOS_ACUM, 'Imptos acum', { estricto: true });
            return { detalles, pagos, impuestos };
        })();
    }
    return cache.promesa;
}

async function ejecutarPaso(pasoActual, consecsOverride = null, filtros = {}) {
    console.log("==========================================");
    console.log("🚀 Iniciando Sincronización de Ventas POS");
    console.log("==========================================");

    const esAcumulado = filtros.fuente === 'acumulado';
    const docsFiltro = Array.isArray(filtros.documentos) && filtros.documentos.length > 0 ? filtros.documentos : null;
    const fechaFiltro = filtros.fecha || null;
    // Fecha de inserción forzada (YYYY-MM-DD) del reproceso manual; null = fecha original del POS.
    const fechaDoctoForzada = filtros.fechaDocto || null;
    // Los avisos de la corrida (documentos no encontrados, listado) se imprimen una sola vez,
    // en el primer paso que se ejecute (CFZ por defecto; CNZ si solo se corre CNZ).
    const esPasoLog = pasoActual === (filtros.pasoLog ?? 3);

    let detallesRaw, pagosRaw, impuestosRaw;
    if (esAcumulado) {
        const acum = await leerAcumuladoUnaVez(filtros.cacheAcum || (filtros.cacheAcum = {}));
        detallesRaw = acum.detalles;
        pagosRaw = acum.pagos;
        impuestosRaw = acum.impuestos;
    } else {
        detallesRaw = await fetchFromConnekta(URL_VENTAS_DETALLE);
    }
    // El NIT del cliente viaja a Siesa (ID_TERCERO / TERCERO_REM) y debe coincidir con el
    // tercero que crea syncPOS: ambos se normalizan sin espacios.
    // IdTercero (código del cliente en el POS) se normaliza igual solo para compararlo con el NIT.
    detallesRaw.forEach(d => {
        d.NitTercero = normalizarDocumento(d.NitTercero);
        d.IdTercero = normalizarDocumento(d.IdTercero);
    });
    if (!esAcumulado) {
        pagosRaw = await fetchFromConnekta(URL_VENTAS_PAGOS);
        impuestosRaw = await fetchFromConnekta(URL_VENTAS_IMPUESTOS);
    }

    // --- FILTROS DINÁMICOS CO / CAJA / HOY ---
    // Si la corrida es por CONSECS específicos, NO se aplican filtros CO/Caja/hoy: el consec debe
    // encontrarse en SU PROPIO CO/Caja, sin que un filtro lo excluya. (El usuario puede dejar el
    // filtro puesto en el panel y aun así el consec se busca donde realmente está.)
    const consecsEnvActivos = (process.env.CONSEC_ESPECIFICOS || '').trim();
    // `documentos` (CO-CAJA-CONSEC) tiene prioridad sobre `consecs`: si vienen ambos, se usa solo `documentos`.
    const hayConsecsEspecificos = !docsFiltro && ((Array.isArray(consecsOverride) && consecsOverride.length > 0) || consecsEnvActivos.length > 0);

    let detalles = detallesRaw;
    if (docsFiltro) {
        // Reproceso por documento: se compara la llave COMPLETA (CO + caja + consec), no solo el consec.
        const clavesPedidas = new Set(docsFiltro.map(d => d.clave));
        detalles = detallesRaw.filter(d => clavesPedidas.has(claveDocumento(d)));
        console.log(`🎯 Modo documentos (CO-CAJA-CONSEC): se IGNORAN los filtros CO/Caja/hoy → ${detalles.length} registros de ${docsFiltro.length} documento(s) solicitado(s)`);
        if (esPasoLog) {
            const encontrados = new Set(detalles.map(claveDocumento));
            const noEncontrados = docsFiltro.filter(d => !encontrados.has(d.clave));
            if (noEncontrados.length > 0) {
                console.warn(`⚠️ Documentos solicitados que NO están en la fuente (¿fuera de la ventana de 7 días?): ${noEncontrados.map(d => `${d.co}-${d.caja}-${d.consec}`).join(', ')}`);
            }
        }
    } else if (hayConsecsEspecificos) {
        console.log('🎯 Modo consec específico: se IGNORAN los filtros CO/Caja/hoy (el consec se busca en su propio CO/Caja).');
    } else {
        // CO: normalizamos AMBOS lados a 3 dígitos (ej. "1" → "001") para evitar fallos por padding.
        const coList = parseFilterParam(filtros.co, 'CO_FILTER', '001').map(c => c.padStart(3, '0'));
        // Caja: normalizamos a MAYÚSCULAS en ambos lados (ej. "p05" → "P05").
        const cajaList = parseFilterParam(filtros.caja, 'CAJA_FILTER', 'Z01,Z02').map(c => c.toUpperCase());
        if (coList.length > 0) {
            detalles = detalles.filter(d => coList.includes((d.CoDoc ?? '').toString().trim().padStart(3, '0')));
            console.log(`🔍 Filtrando por CO: ${coList.join(', ')} → ${detalles.length} registros de facturas`);
        }
        if (cajaList.length > 0) {
            detalles = detalles.filter(d => cajaList.includes((d.ID_TIPO_DOCTO ?? '').toString().trim().toUpperCase()));
            console.log(`🔍 Filtrando por Caja: ${cajaList.join(', ')} → ${detalles.length} registros de facturas`);
        }
        // Filtro "solo hoy": facturas cuya FECHA_DOCTO sea hoy en America/Bogota.
        // 'en-CA' da formato YYYY-MM-DD para comparar directo contra FECHA_DOCTO ("2026-06-03T00:00:00" → "2026-06-03").
        if (fechaFiltro) {
            // Reproceso por fecha: tiene prioridad sobre soloHoy.
            detalles = detalles.filter(d => (d.FECHA_DOCTO || '').toString().split('T')[0] === fechaFiltro);
            console.log(`🔍 Filtrando por fecha = ${fechaFiltro} → ${detalles.length} registros de facturas`);
        } else if (filtros.soloHoy) {
            const hoyBogota = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
            detalles = detalles.filter(d => (d.FECHA_DOCTO || '').toString().split('T')[0] === hoyBogota);
            console.log(`🔍 Filtrando por fecha = hoy (${hoyBogota}, America/Bogota) → ${detalles.length} registros de facturas`);
        }
    }
    if (detalles.length === 0) {
        console.log("⚠️ No hay facturas para sincronizar. (Filtros CO/Caja sin resultados)");
        return;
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

    // APLICAR FILTRO POR CONSECS ESPECÍFICOS.
    // Prioridad: 1) parámetro `consecsOverride` (vía HTTP), 2) variable de entorno CONSEC_ESPECIFICOS.
    // Útil para reprocesar facturas puntuales sin depender del rango de fechas.
    const consecsEnv = (process.env.CONSEC_ESPECIFICOS || '').trim();
    const consecsActivos = Array.isArray(consecsOverride) && consecsOverride.length > 0
        ? consecsOverride.map(c => String(c).trim()).filter(Boolean).join(',')
        : consecsEnv;
    let facturasFiltradas = todasLasFacturas;
    let modoEspecificos = false;
    if (consecsActivos.length > 0) {
        const lista = consecsActivos.split(',').map(c => c.trim()).filter(Boolean);
        const setConsecs = new Set(lista);
        facturasFiltradas = todasLasFacturas.filter(key => setConsecs.has(parseKey(key).consec));
        modoEspecificos = true;

        // Avisar si alguno solicitado no se encontró en el pool de Connekta.
        const encontradosConsecs = new Set(facturasFiltradas.map(k => parseKey(k).consec));
        const faltantes = lista.filter(c => !encontradosConsecs.has(c));
        if (esPasoLog && faltantes.length > 0) {
            console.warn(`⚠️ Consecs solicitados que NO están en el rango de Connekta: ${faltantes.join(', ')}`);
        }
    }

    // APLICAR LÍMITE de facturas a procesar.
    // - modo específicos (consecs puntuales): respetamos la lista exacta.
    // - filtros.todas (job automático): procesamos TODAS las filtradas (idempotencia evita repetir OK).
    // - modo normal: tope LIMITE_FACTURAS (las más recientes).
    const LIMITE = parseInt(process.env.LIMITE_FACTURAS || '1');
    // `documentos` y `fecha` (reproceso manual) también procesan todo lo filtrado, sin tope.
    const sinTope = modoEspecificos || filtros.todas === true || !!docsFiltro || !!fechaFiltro;
    const facturasOrdenadas = sinTope ? facturasFiltradas : facturasFiltradas.slice(0, LIMITE);

    // MOSTRAR LISTADO DE FACTURAS DETECTADAS (solo en el primer paso para no duplicar log)
    if (esPasoLog) {
        const modoLabel = modoEspecificos
            ? `modo CONSEC_ESPECIFICOS: ${facturasOrdenadas.length} grupos`
            : `procesando ${facturasOrdenadas.length} de ${todasLasFacturas.length} disponibles`;
        console.log("\n==========================================");
        console.log(`📋 FACTURAS DETECTADAS (${modoLabel})`);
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
    // fechaSistema: date used when Siesa demands the system date (see fechaSistema.js); it takes
    // precedence over the manual reprocess date for this one document.
    const generarPayloadDocumento = (fac, enc, tipoDocumentoSimulado, co = '', caja = '', conversiones = [], fechaSistema = null) => {
        const fechaForzada = fechaSistema || fechaDoctoForzada;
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
        // Fecha contable del documento: la original del POS o la forzada por el reproceso manual.
        // Decide también el CO (ver coDocumento), porque ambos dependen de la fecha del documento.
        const fechaDocumento = fechaForzada || enc.FECHA_DOCTO;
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
            "IND_ESTADO": 1,
            "id_cond_pago": enc.id_cond_pago ? enc.id_cond_pago.toString().trim().padStart(3, '0') : "000",
            // id_caja: código de la caja contable en Siesa. Desde CO_DOCUMENTO_DESDE cada CO
            // tiene su propia caja (antes todo iba a la caja 001, auxiliar 001-001-COP). El código
            // es el del CO salvo excepciones (CO 003 → caja "03"), ver cajaSiesa().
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
        // Siesa calcula su "cartera" igual al neto del POS (verificado en los consec 21656, 884,
        // 1070 y 4184), mientras que nuestro totalSiesa puede desviarse unos pesos por el redondeo
        // de impuestos acumulado: el consec 1070, con 101 ítems, dio 755.733 contra un neto real
        // de 755.720. Medir el faltante contra totalSiesa hacía leer esos 13 pesos de desviación
        // propia como si fuera un medio de pago ausente, y se agregaba plata que sobraba.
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
            // FALTA plata en los pagos que devuelve Connekta, pero llegó UNA PARTE. Es el caso del
            // DOM (domicilio): el POS SÍ registra ese medio de pago, pero merkahorro_pagos_pos_dev
            // no lo devuelve. Ejemplo real (consec 21656, 2026-09-02): en el POS la venta de
            // $354.169 figura como EFE $300.169 + DOM $54.000, pero a nosotros solo nos llega el
            // EFE, y Siesa rechaza con "El valor de la cartera debe ser igual al valor de las CxC".
            //
            // Se completa el faltante con una línea EFE, igual que hace la rama de arriba para el
            // descuadre de redondeo.
            //
            // ⚠️ El `posCaja > 0` es OBLIGATORIO. Si no llegó NINGÚN pago, de esto ya se encarga el
            //    EFE sintético por el total (más abajo); sumar acá también duplicaría la CxC. Pasó
            //    en producción el 2026-09-02: los consec 4184 y 4177 (CO 011) salieron con la CxC
            //    al doble (20.711 -> 41.422 y 123.209 -> 246.418) y Siesa los rechazó.
            ajusteEfeExtra = faltantePagos;
            conversiones.push(`pago_faltante_a_EFE:${faltantePagos}`);
            console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Pagos incompletos desde Connekta (probable DOM): neto POS ${netoPOS} vs Caja ${posCaja}. Se agrega línea EFE por $${faltantePagos.toLocaleString('es-CO')}.`);
        } else if (dif > 5 && posCaja > 0) {
            // Los pagos SÍ están completos (netoPOS == posCaja), pero nuestro totalSiesa quedó por
            // encima: es desviación NUESTRA por el redondeo de impuestos, no un pago ausente. No se
            // toca la caja; si Siesa reclama, lo resuelve la convergencia cartera/CxC.
            console.warn(`⚠️ Descuadre de ${dif} pesos en ${tipoDoctoSiesa} consec ${consecDoc} pero los pagos cuadran con el neto POS (${netoPOS}). Es redondeo propio: no se ajusta la caja.`);
        } else if (dif > 5) {
            // posCaja === 0: no llegó ningún pago. Lo cubre íntegro el EFE sintético de más abajo,
            // así que acá NO se agrega nada (ver la advertencia de la rama anterior).
            console.log(`💰 [${tipoDoctoSiesa} ${consecDoc}] Sin pagos desde Connekta: el total ($${totalSiesa.toLocaleString('es-CO')}) lo cubre el EFE sintético.`);
        } else if (dif < -5) {
            // La caja reporta MÁS de lo que vale la factura. Eso no es un pago ausente, así que no
            // se ajusta automáticamente: hay que revisar la venta en el POS.
            console.warn(`⚠️ Descuadre negativo (${dif} pesos) en ${tipoDoctoSiesa} consec ${consecDoc}: la caja reporta más que el total. Total Siesa ${totalSiesa} vs Caja ${posCaja}. No se aplica ajuste automático.`);
        } else {
            console.log(`✅ Cuadre exacto [${tipoDoctoSiesa}] consec ${consecDoc}: Total ${totalSiesa} = Caja ${posCaja}.`);
        }

        // Si el documento tiene total > 0 pero no hay pagos positivos (DOM/domicilio no genera
        // entrada en la tabla de pagos de Connekta), creamos una línea EFE sintética para que
        // Siesa no rechace con "cartera != CxC".
        //
        // TODO medio de pago se envía a Siesa como EFE. Antes se convertían solo DOM y TR y el
        // resto pasaba con su código original; desde septiembre 2026 las cajas admiten otros
        // medios, y cualquiera que Siesa no tenga configurado rechazaría el documento. El medio
        // original queda registrado en automatizaciones_aplicadas como `pago_<medio>_a_EFE`.
        const pagosPositivos = Object.values(cajaConsolidada).filter(p => esSimulacionCNZ ? Math.abs(p.neto) > 0 : p.neto > 0);
        if (pagosPositivos.length === 0 && totalSiesa > 0) {
            // Por el neto del POS, no por totalSiesa: es el valor con el que Siesa arma su cartera.
            // Nuestro totalSiesa puede desviarse unos pesos por el redondeo de impuestos acumulado
            // (ver el consec 1070), y si esa desviación supera los 10 pesos la convergencia ya no
            // la alcanza y el documento queda en FALLO. Solo se usa totalSiesa si el POS no trajo
            // neto, para no enviar una línea en cero.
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
                "FECHA_VCTO": fechaForzada ? formatDate(fechaForzada) : (enc.FECHA ? formatDate(enc.FECHA) : formatDate(new Date().toISOString()))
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
                "FECHA_VCTO": fechaForzada ? formatDate(fechaForzada) : formatDate(pago.FECHA_VCTO)
            });
        });

        // Línea EFE independiente que cubre lo que falta para que la caja iguale a la factura.
        // Cubre dos casos, ambos con dif > 0 (Siesa espera más que la caja del POS):
        //   - descuadre de redondeo de impuestos (<= 5 pesos)
        //   - medio de pago que Connekta no devuelve, típicamente DOM (> 5 pesos)
        // CRÍTICO: debe replicar EXACTAMENTE el formato de la línea EFE original (FECHA_VCTO, etc.)
        // para que Siesa la consolide al medio de pago y no la deje "por aplicar".
        //
        // El `posCaja > 0` hace explícita la exclusión con el EFE sintético de arriba: cuando no
        // llegó ningún pago, aquel ya cubre el total y este ajuste lo duplicaría. Las ramas que
        // asignan ajusteEfeExtra ya lo contemplan, pero la guarda se repite acá a propósito: las
        // dos fuentes suman a la MISMA caja desde bloques distintos, y esa es justo la interacción
        // que rompió los consec 4184 y 4177 el 2026-09-02.
        if (ajusteEfeExtra !== null && ajusteEfeExtra > 0 && posCaja > 0) {
            const plantillaEfe = cajaConsolidada["EFE"];
            const fechaVcto = fechaForzada
                ? formatDate(fechaForzada)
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
    // regenerar(fecha): rebuilds this document's payload with another date (system-date retry).
    const enviarFacturaASiesa = async (consecutivo, payload, detallesFactura, tipoDoctoSiesa, meta, conversiones = [], alertaCliente = null, regenerar = null) => {
        const automatizaciones = [...conversiones];
        // Se registra aparte de `conversiones` para no disparar el correo de conversiones.
        if (fechaDoctoForzada) automatizaciones.push(`fecha_docto:${fechaDoctoForzada}`);
        const lineasOmitidas = lineasValorCero(detallesFactura);
        lineasOmitidas.forEach(l => automatizaciones.push(`linea_valor_cero_omitida:${l.item}`));
        if (alertaCliente) {
            console.warn(`⚠️ [${tipoDoctoSiesa} ${consecutivo}] CO ${meta.co} | Caja ${meta.caja} | Consec ${consecutivo}: cliente con código y NIT distintos en el POS (IdTercero=${alertaCliente.idTercero}, NitTercero=${alertaCliente.nitTercero}). Se envía a Siesa con el NIT.`);
            automatizaciones.push(`cliente_id_nit_distinto:id=${alertaCliente.idTercero},nit=${alertaCliente.nitTercero}`);
            // Un solo correo por factura y por corrida: se envía únicamente en el paso CFZ.
            if (tipoDoctoSiesa === 'CFZ') {
                notifier.sendClienteInconsistenteNotification({
                    tipo: tipoDoctoSiesa,
                    consecutivo,
                    co: meta.co,
                    caja: meta.caja,
                    fecha: meta.fecha_factura,
                    neto: meta.neto,
                    idTercero: alertaCliente.idTercero,
                    nitTercero: alertaCliente.nitTercero,
                    razonSocial: alertaCliente.razonSocial,
                }).catch(err => console.error(`⚠️ Error en notificación de cliente inconsistente: ${err.message}`));
            }
        }
        let motivoCliente = null; // motivo real si syncPOS no pudo dejar el cliente en Siesa
        const registrar = async (resultado) => {
            const esErrorCliente = !resultado.ok && /cliente no existe|sucursal del cliente/i.test(resultado.mensaje || '');
            const motivo = esErrorCliente ? motivoCliente : null;
            if (motivo) console.warn(`🧾 [${resultado.tipo} ${resultado.consecutivo}] Motivo real: ${motivo}`);
            await logger.registrarResultado({ ...resultado, motivo }, { ...meta, automatizaciones });
            // Notificar por correo si es un error final
            if (!resultado.ok) {
                notifier.sendErrorNotification({
                    tipo: resultado.tipo,
                    consecutivo: resultado.consecutivo,
                    mensaje: motivo ? `${motivo}\n\n${resultado.mensaje}` : resultado.mensaje,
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
        let fechaEfectiva = fechaDoctoForzada; // date sent to Siesa (changes on a system-date retry)
        let fechaSistemaAplicada = false;
        for (let ronda = 0; ronda <= MAX_RONDAS; ronda++) {
            try {
                const responseSiesa = await axios.post(URL_SIESA_POST, payload, {
                    headers: {
                        'ConniKey': process.env.CONNI_KEY,
                        'ConniToken': process.env.CONNI_TOKEN,
                        'Content-Type': 'application/json'
                    }
                });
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

                // The run crossed midnight: Siesa only accepts today's date. Resend once with it,
                // only for yesterday's invoices (rule in fechaSistema.js). The payload is rebuilt,
                // so any earlier in-loop payload tweak (cartera/CxC) must be allowed to run again.
                // A date chosen by the operator in a manual reprocess is never overridden.
                const fechaSistema = !fechaSistemaAplicada && regenerar && !fechaDoctoForzada
                    ? fechaParaReintento(errores, meta.fecha_factura)
                    : null;
                if (fechaSistema) {
                    console.log(`📅 [${tipoDoctoSiesa} ${consecutivo}] Siesa exige la fecha del sistema: reenviando con ${fechaSistema} (fecha POS ${meta.fecha_factura}).`);
                    payload = regenerar(fechaSistema);
                    fechaEfectiva = fechaSistema;
                    fechaSistemaAplicada = true;
                    cxcConvergido = false;
                    automatizaciones.push(`fecha_docto_sistema:${fechaSistema}`);
                    ronda--; // happens at most once; it must not eat a round of the other automations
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
                        const resSync = await syncPOS(nitsFaltantes.length > 0 ? nitsFaltantes : null);
                        motivoCliente = describirResultadoSyncPOS(resSync, nitsFaltantes);
                        clientesSincronizados = true; // no reintentar syncPOS en rondas siguientes
                        accionTomada = true;
                    } catch (syncError) {
                        console.error(`❌ [${tipoDoctoSiesa} ${consecutivo}] Error en syncPOS:`, syncError.message);
                        motivoCliente = `Error al sincronizar el cliente: ${syncError.message}`;
                    }
                }

                if (faltaInventario) {
                    console.log(`⚠️ [${tipoDoctoSiesa} ${consecutivo}] Inventario insuficiente (ronda ${ronda + 1}/${MAX_RONDAS}). Inyectando lo que reporta Siesa...`);
                    automatizaciones.push(`ajuste_inventario:${consecutivo}`);
                    try {
                        const consecAjuste = parseInt(Date.now().toString().slice(-7));
                        const itemsInyectados = await ajustarInventario(errores, detallesFactura, consecAjuste, fechaEfectiva) || [];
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

        // Alerta: el código del cliente en el POS (IdTercero) y su NIT difieren de verdad.
        // El flujo sigue enviando NitTercero sin cambios; solo se avisa para corregir el cliente.
        let alertaCliente = null;
        if (!compararIdNitCliente(enc.IdTercero, enc.NitTercero).coincide) {
            alertaCliente = {
                idTercero: enc.IdTercero,
                nitTercero: enc.NitTercero,
                razonSocial: enc.RazonSocial,
            };
        }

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
            const regenerar = (fecha) => generarPayloadDocumento(fac, enc, 'CNZ', co, caja, [], fecha);
            tareas.push({ consecutivo, payload, detalles: fac.items, tipo: tipoDocto, meta, conversiones, alertaCliente, regenerar });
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
            const regenerar = (fecha) => generarPayloadDocumento(fac, enc, 'CFZ', co, caja, [], fecha);
            tareas.push({ consecutivo, payload, detalles: fac.items, tipo: tipoDoc, meta, conversiones, alertaCliente, regenerar });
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
            lote.map(t => enviarFacturaASiesa(t.consecutivo, t.payload, t.detalles, t.tipo, t.meta, t.conversiones, t.alertaCliente, t.regenerar))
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

/**
 * Agrupa documentos de Connekta por centro de operación (CoDoc).
 * Duplicado local de computePerCoStats en server.js.
 */
function groupDocsByCo(docs) {
    const grupos = {};
    docs.forEach(d => {
        const co = (d.CoDoc || '001').toString().padStart(3, '0');
        if (!grupos[co]) grupos[co] = [];
        grupos[co].push(d);
    });
    return Object.entries(grupos).map(([co, docsCo]) => {
        const totalPos = docsCo.length;
        const netoTotal = docsCo.reduce((s, d) => s + (parseFloat(d.VrNetoDocto) || 0), 0);
        const porCaja = {};
        const porNit = {
            generico: { transacciones: 0, neto: 0 },
            sinNit: { transacciones: 0, neto: 0 },
            real: { transacciones: 0, neto: 0 },
        };
        docsCo.forEach(d => {
            const c = d.ID_TIPO_DOCTO || 'SIN_CAJA';
            if (!porCaja[c]) porCaja[c] = { transacciones: 0, neto: 0 };
            porCaja[c].transacciones++;
            porCaja[c].neto += parseFloat(d.VrNetoDocto) || 0;
            const nit = (d.NitTercero || '').trim();
            const esG = nit === '222222222222';
            const esSinNIT = !d.NitTercero;
            if (esSinNIT) {
                porNit.sinNit.transacciones++;
                porNit.sinNit.neto += parseFloat(d.VrNetoDocto) || 0;
            }
            (esG || esSinNIT ? porNit.generico : porNit.real).transacciones++;
            (esG || esSinNIT ? porNit.generico : porNit.real).neto += parseFloat(d.VrNetoDocto) || 0;
        });
        return { co, total_pos: totalPos, neto_total: netoTotal, por_caja: porCaja, por_nit: porNit };
    });
}

async function guardarEstadisticasDiarias(totalSync) {
    // Día de Bogotá de hace 4 horas (misma regla que transformacion-carnes.yml): el sync corre
    // tras las transformaciones de las 10pm y GitHub puede retrasarlo pasada la medianoche;
    // con la fecha actual ese día quedaba sin estadísticas.
    const hoy = new Date(Date.now() - 4 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
    const datos = await fetchFromConnekta(URL_VENTAS_STATS);
    const delDia = (Array.isArray(datos) ? datos : []).filter(d =>
        (d.FECHA_DOCTO || '').split('T')[0] === hoy
    );

    if (delDia.length === 0) {
        console.log(`⚠️ Estadísticas diarias: Connekta devolvió 0 registros para ${hoy}. Se omite el upsert para no sobrescribir datos previos con ceros.`);
        return;
    }

    // Per-CO: upsert individual por centro de operación
    const coStats = groupDocsByCo(delDia);
    let totalPosGlobal = 0;
    let totalGen = 0;
    for (const stat of coStats) {
        totalPosGlobal += stat.total_pos;
        totalGen += (stat.por_nit.generico?.transacciones || 0) + (stat.por_nit.sinNit?.transacciones || 0);
        await logger.supabase.from('sps_estadisticas_diarias').upsert({
            fecha: hoy,
            co: stat.co,
            total_pos: stat.total_pos,
            total_sync: totalSync,
            neto_total: stat.neto_total,
            por_caja: stat.por_caja,
            por_nit: stat.por_nit,
            actualizado_en: new Date().toISOString()
        }, { onConflict: 'fecha,co' });
    }

    console.log(`📊 Estadísticas diarias guardadas: ${totalPosGlobal} POS (${coStats.length} COs), ${totalSync} sync, ${totalGen} genéricas`);
}

module.exports = { syncVentas: async (opciones = {}) => {
    // Resetear caché de inventario y costos al inicio de cada corrida
    _inventarioPromise = null;
    _inventarioData = null;
    _inventarioTimestamp = 0;
    _costoPromise = null;
    _costoData = null;
    _costoTimestamp = 0;
    // opciones.consecs: array opcional de consecs específicos para reprocesar.
    // Si se pasa, ignora LIMITE_FACTURAS y CONSEC_ESPECIFICOS del .env.
    const consecsOverride = Array.isArray(opciones.consecs) ? opciones.consecs : null;

    // opciones.co: string "001,003" para filtrar por CO (sobrescribe CO_FILTER del .env).
    // opciones.caja: string "P05,P03" para filtrar por tipo de caja (sobrescribe CAJA_FILTER del .env).
    // opciones.todas: true -> procesa TODAS las facturas filtradas (ignora LIMITE_FACTURAS).
    //   Pensado para el job automático: la idempotencia evita reprocesar las que ya están OK.
    // opciones.soloHoy: true -> solo facturas cuya FECHA_DOCTO sea HOY (zona America/Bogota).
    // opciones.soloCNZ: true -> solo ejecuta la Nota Crédito (CNZ), salta CFZ. Para pruebas.
    const filtrosCOCaja = {};
    if (opciones.co !== undefined && opciones.co !== null) filtrosCOCaja.co = opciones.co;
    if (opciones.caja !== undefined && opciones.caja !== null) filtrosCOCaja.caja = opciones.caja;
    if (opciones.todas === true) filtrosCOCaja.todas = true;
    if (opciones.soloHoy === true) filtrosCOCaja.soloHoy = true;

    // --- Reproceso manual desde las tablas ACUMULADAS ---
    // opciones.fuente: 'vivo' (default, queries "_dev") o 'acumulado' (queries "_acum", últimos 7 días).
    //   También puede venir de la variable de entorno FUENTE_VENTAS.
    // opciones.documentos: array (o string separado por comas/espacios/saltos de línea) con llaves
    //   CO-CAJA-CONSEC, ej. "001-Z02-36298". También de la variable de entorno DOCUMENTOS.
    // opciones.fecha: 'YYYY-MM-DD'. También de la variable de entorno FECHA_REPROCESO.
    const fuente = String(opciones.fuente ?? process.env.FUENTE_VENTAS ?? 'vivo').trim().toLowerCase() || 'vivo';
    if (fuente !== 'vivo' && fuente !== 'acumulado') {
        throw new Error(`fuente inválida: "${fuente}". Valores permitidos: vivo | acumulado.`);
    }
    const documentosRaw = opciones.documentos ?? process.env.DOCUMENTOS ?? '';
    const { validos: documentosValidos, invalidos: documentosInvalidos } = parsearDocumentos(documentosRaw);
    documentosInvalidos.forEach(i => console.warn(`⚠️ Documento con formato inválido, se omite: "${i}" (formato esperado CO-CAJA-CONSEC, ej. 001-Z02-36298).`));
    const fechaRaw = String(opciones.fecha ?? process.env.FECHA_REPROCESO ?? '').trim();
    if (fechaRaw && !/^\d{4}-\d{2}-\d{2}$/.test(fechaRaw)) {
        throw new Error(`fecha inválida: "${fechaRaw}". Formato esperado YYYY-MM-DD.`);
    }
    const fechaReproceso = fechaRaw || null;
    // Con `documentos` la fecha no aplica (los documentos mandan).
    if (documentosValidos.length > 0 && fechaReproceso) {
        console.warn('⚠️ Se recibieron `documentos` y `fecha`: se usa solo `documentos` y se ignora `fecha`.');
    }
    const usarDocumentos = documentosValidos.length > 0;
    const usarFecha = !usarDocumentos && !!fechaReproceso;

    // --- Tipos de documento y fecha de inserción (solo reproceso manual por `documentos`) ---
    // opciones.tipos: subconjunto de ['CNZ','CFZ'] (default ambos). También TIPOS_REPROCESO.
    // opciones.fechaDocto: 'YYYY-MM-DD' que se envía a Siesa como fecha del documento.
    //   También FECHA_DOCTO_REPROCESO. Ambas opciones exigen una lista explícita de `documentos`:
    //   nunca aplican a la corrida nocturna ni a corridas de día completo.
    const tiposSeleccionados = normalizarTipos(opciones.tipos ?? process.env.TIPOS_REPROCESO ?? '');
    const fechaDoctoForzada = validarFechaDocto(opciones.fechaDocto ?? process.env.FECHA_DOCTO_REPROCESO ?? '');
    const tiposNoDefault = tiposSeleccionados.length !== TIPOS_DOCUMENTO.length;
    try {
        exigirDocumentos({ tipos: tiposSeleccionados, fechaDocto: fechaDoctoForzada, hayDocumentos: usarDocumentos });
    } catch (e) {
        console.error(`❌ ${e.message} Se aborta la corrida sin procesar nada.`);
        throw e;
    }
    const ejecutarCNZ = tiposSeleccionados.includes('CNZ');
    const ejecutarCFZ = tiposSeleccionados.includes('CFZ');

    // Seguridad: la fuente acumulada trae 7 días de facturas; sin documentos ni fecha no se procesa nada.
    if (fuente === 'acumulado' && !usarDocumentos && !usarFecha) {
        const msg = 'fuente=acumulado requiere `documentos` o `fecha`. Se aborta la corrida sin procesar nada (evita enviar 7 días de facturas).';
        console.error(`❌ ${msg}`);
        throw new Error(msg);
    }

    filtrosCOCaja.fuente = fuente;
    if (usarDocumentos) filtrosCOCaja.documentos = documentosValidos;
    if (usarFecha) filtrosCOCaja.fecha = fechaReproceso;
    if (fuente === 'acumulado') filtrosCOCaja.cacheAcum = {}; // caché por corrida (compartido por CNZ y CFZ)
    if (fechaDoctoForzada) filtrosCOCaja.fechaDocto = fechaDoctoForzada;
    // Los avisos de la corrida se imprimen en el primer paso que se ejecute.
    filtrosCOCaja.pasoLog = ejecutarCFZ ? 3 : 1;
    if (fechaDoctoForzada) console.log(`📅 Fecha de inserción forzada=${fechaDoctoForzada} (la fecha original del POS se conserva en sps_facturas.fecha_factura).`);
    if (tiposNoDefault) console.log(`📑 Tipos de documento a reprocesar: ${tiposSeleccionados.join(', ')}`);

    console.log(`📌 Fuente de ventas: ${fuente}${usarDocumentos ? ` | documentos=${documentosValidos.length}` : ''}${usarFecha ? ` | fecha=${fechaReproceso}` : ''}`);

    // opciones.limite: sobrescribe LIMITE_FACTURAS solo para esta corrida.
    // Útil para que el dashboard pida "procesar las próximas N facturas".
    // Se restablece al valor original al terminar (incluso si hay error).
    const limiteOverride = Number.isFinite(Number(opciones.limite)) && Number(opciones.limite) > 0
        ? String(parseInt(opciones.limite, 10))
        : null;
    const limiteOriginal = process.env.LIMITE_FACTURAS;
    if (limiteOverride) {
        process.env.LIMITE_FACTURAS = limiteOverride;
        console.log(`🎛️  Override LIMITE_FACTURAS=${limiteOverride} (solo esta corrida)`);
    }

    // Si el dashboard pidió un "limite" (modo cantidad) o no pasó consecs explícitos,
    // ignoramos CONSEC_ESPECIFICOS del .env para esta corrida. Así el .env deja de
    // "secuestrar" las corridas normales. Se restaura en el finally.
    const consecEnvOriginal = process.env.CONSEC_ESPECIFICOS;
    const ignorarConsecEnv = limiteOverride !== null || !consecsOverride;
    if (ignorarConsecEnv && consecEnvOriginal) {
        process.env.CONSEC_ESPECIFICOS = '';
        console.log(`🎛️  CONSEC_ESPECIFICOS del .env ignorado (solo esta corrida)`);
    }
    try {

    // Orden de ejecución: en AMBOS entornos se procesa primero la Nota Crédito (CNZ,
    // simulación / paso 1) y luego la Factura real (CFZ, paso 3).
    console.log(`🌍 Entorno: ${ENTORNO} (Siesa: ${SIESA_DOMAIN}, Connekta: ${CONNEKTA_DOMAIN})`);
    console.log(`   Ejecutando primero Notas Crédito (CNZ) y luego Facturas (CFZ)...`);
    let resCFZ = [];
    let resCNZ = [];
    // soloCNZ solo se activa para CO 011 (pruebas). Con cualquier otro CO se ignora.
    const coFilter = (opciones.co ?? '').toString().trim();
    const soloCNZ = opciones.soloCNZ === true && coFilter === '011';
    if (opciones.soloCNZ === true && !soloCNZ) {
        console.log(`ℹ️ soloCNZ ignorado: solo aplica para CO 011 (recibido: "${coFilter || '(vacío)'}").`);
    }
    // Machado (CO 012) first: in a full run (`todas`, the automatic job) its whole CNZ + CFZ
    // cycle runs before the other COs (see ordenCOs.js). Runs by documents or consecs ignore the
    // CO filter, and runs with a limit must keep a single cap, so those stay in one group.
    const modoPuntual = usarDocumentos
        || (Array.isArray(consecsOverride) && consecsOverride.length > 0)
        || (process.env.CONSEC_ESPECIFICOS || '').trim().length > 0;
    const grupos = (filtrosCOCaja.todas === true && !modoPuntual)
        ? gruposDeCOs(parseFilterParam(filtrosCOCaja.co, 'CO_FILTER', '001'))
        : [null];
    if (grupos.length > 1) {
        console.log(`🏁 Orden por CO: primero ${grupos[0].join(', ')} (CNZ + CFZ), luego ${grupos[1].join(', ')}.`);
    }
    for (const grupo of grupos) {
        const filtrosGrupo = grupo ? { ...filtrosCOCaja, co: grupo.join(',') } : filtrosCOCaja;
        if (grupo && grupos.length > 1) console.log(`\n🏬 CO(s) ${grupo.join(', ')}`);
        if (ejecutarCNZ) {
            resCNZ.push(...((await ejecutarPaso(1, consecsOverride, filtrosGrupo)) || [])); // CNZ - Notas crédito
        } else {
            console.log('ℹ️ Tipo CNZ no seleccionado: se omite el paso CNZ.');
        }
        if (ejecutarCFZ && !soloCNZ) {
            resCFZ.push(...((await ejecutarPaso(3, consecsOverride, filtrosGrupo)) || [])); // CFZ - Facturas de venta
        } else if (!ejecutarCFZ) {
            console.log('ℹ️ Tipo CFZ no seleccionado: se omite el paso CFZ.');
        } else {
            console.log("🧪 Modo SOLO CNZ activado — se omite el paso CFZ.");
        }
    }

    // Orden del resumen = orden de ejecución (CNZ primero, luego CFZ) en ambos entornos.
    const todos = [...resCNZ, ...resCFZ];
    const okCount = todos.filter(r => r.ok).length;
    const failCount = todos.length - okCount;

    console.log("\n==========================================");
    console.log("📊 RESUMEN FINAL");
    console.log("==========================================");
    console.log(`Total procesadas: ${todos.length}  |  ✅ OK: ${okCount}  |  ❌ Fallidas: ${failCount}`);
    todos.forEach(r => {
        const icon = r.ok ? '✅' : '❌';
        const msg = r.mensaje && r.mensaje.length > 150 ? r.mensaje.slice(0, 150) + '...' : r.mensaje;
        console.log(`  ${icon} [${r.tipo} ${r.consecutivo}] ${msg}`);
    });
    console.log("==========================================\n");

    // Snapshot de la corrida y reporte de maestras faltantes (Siesa contable/inventario).
    try {
        const idCorrida = await logger.guardarCorrida({
            total: todos.length,
            ok: okCount,
            fail: failCount,
            detalle: todos
        });
        await logger.generarReporteMaestras();
        console.log(`📝 Logs actualizados en Supabase:`);
        console.log(`   - Corrida ID: ${idCorrida}`);
        console.log(`   - Histórico de facturas actualizado`);
        console.log(`   - Maestras Siesa faltantes sincronizadas\n`);
    } catch (e) {
        console.warn(`⚠️ Error guardando logs: ${e.message}`);
    }

    // Guardar estadísticas diarias (total POS, genéricas, por caja) en Supabase.
    // Esto permite consultar días anteriores aunque Connekta purgue datos históricos.
    // En reproceso desde la fuente acumulada NO se guardan: las estadísticas pertenecen a la corrida nocturna (vivo).
    if (fuente === 'acumulado') {
        console.log('ℹ️ Fuente acumulado: se omite el guardado de estadísticas diarias.');
    } else {
        try {
            await guardarEstadisticasDiarias(todos.length);
        } catch (e) {
            console.warn(`⚠️ Error guardando estadísticas diarias: ${e.message}`);
        }
    }

    return { total: todos.length, ok: okCount, fail: failCount, detalle: todos };
    } finally {
        // Restaurar LIMITE_FACTURAS al valor original aunque haya habido error.
        if (limiteOverride) {
            if (limiteOriginal === undefined) delete process.env.LIMITE_FACTURAS;
            else process.env.LIMITE_FACTURAS = limiteOriginal;
        }
        // Restaurar CONSEC_ESPECIFICOS al valor original.
        if (ignorarConsecEnv && consecEnvOriginal) {
            process.env.CONSEC_ESPECIFICOS = consecEnvOriginal;
        }
    }
}};

// Helpers de solo lectura reutilizados por facturasOmitidas.js.
module.exports.fetchPaginadoCompleto = fetchPaginadoCompleto;
module.exports.URL_VENTAS_DETALLE_ACUM = URL_VENTAS_DETALLE_ACUM;
