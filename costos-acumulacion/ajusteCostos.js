/**
 * ajusteCostos.js — Ajuste diario de costos / acumulación
 * ============================================================================
 * Job diario (9:50pm Bogotá) que procesa el día en curso. Es independiente de syncVentas.js /
 * sync011Gen.js: no comparte código con ellos. Para las salidas de componentes de los kits SÍ
 * reutiliza los constructores y la máquina de estados del flujo de transformaciones (CSA del
 * conector 259946) y el cliente Supabase del repo (ver kitsPlan.js y kitsSalidas.js).
 *
 * Qué hace, una vez al día:
 *   1. Lee `merkahorro_consultas_diarias_costo` → ítems vendidos hoy que necesitan ajuste:
 *        · TipoItem = "Kit"   → se consulta su CantidadDisponible en la bodega
 *          (`merkahorro_consulta_inventario`). SOLO si está en NEGATIVO se ajusta esa
 *          cantidad negativa (queda en 0). Si está en 0 o positivo, no se toca.
 *        · CostoPromInst = 0  → se ajusta 1 UNIDAD para fijarle el costo. Si Siesa rechaza
 *          por "Item sin cantidad disponible", se reintenta con el FALTANTE que él reporta.
 *   2. Lee `merkahorro_costo_promedio_dev` → busca el costo del ítem en otra instalación.
 *      Si no tiene costo en ninguna, usa COSTO_FALLBACK ($1).
 *      Kits DEFINIDOS en Supabase (`carnes_kits`): costo promedio propio del kit en su CO; si no
 *      tiene, su `costo_inicial`; si tampoco, el kit se omite y se reporta (nunca $1 ni otra sede).
 *   3. Envía el ajuste a Siesa con el conector 253797 (AJUSTE_INVENTARIO_DEV_ACUMULACION),
 *      agrupando UN DOCUMENTO POR BODEGA.
 *   4. Kits definidos: cuando la entrada de la bodega queda OK, emite UNA salida (CSA, conector
 *      259946) con los componentes: Q × cantidad_base × cantidad_requerida de cada uno. Se persiste
 *      en `sps_kits_salidas` (migración 012) para reintentar sin duplicar.
 *
 * Idempotencia:
 *   · Ítems con costo 0 → NATURAL: al quedar con costo > 0 dejan de aparecer en la query.
 *   · Kits → NATURAL: tras el ajuste el disponible queda en 0, así que una segunda corrida
 *     ya no lo ve en negativo y no ajusta nada.
 *   · Salidas de componentes → `sps_kits_salidas`: una salida PLANNED/ERROR con entrada confirmada
 *     se reintenta (no se replanifica); una AMBIGUO nunca se reenvía sola.
 * ============================================================================
 */
const axios = require('axios');
const {
    normalizarKits, clasificarKitsEntrada, planificarSalidasKits, construirFilaSalida,
    planificarReanudacionKits, claveItem, normalizarCo, pendientesDeFila, resumenSalida
} = require('./kitsPlan');
const { crearIOKits, enviarSalida, esTablaFaltante, clasificarErrorSiesa, TABLA_SALIDAS } = require('./kitsSalidas');
const { guardarConReintento } = require('../transformacionNegativosEnvio');
require('dotenv').config();

// ── Configuración ───────────────────────────────────────────────────────────
const CIA = process.env.CIA || '7375';
const ENTORNO = (process.env.COSTOS_ENTORNO || 'PROD').toUpperCase();
const SIESA_DOMAIN = ENTORNO === 'QA' ? 'serviciosqa.siesacloud.com' : 'servicios.siesacloud.com';
const CONNEKTA_DOMAIN = 'servicios.siesacloud.com'; // la lectura del POS siempre es PROD

const URL_ITEMS = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_consultas_diarias_costo`;
const URL_COSTOS = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_costo_promedio_dev`;
const URL_INVENTARIO = `https://${CONNEKTA_DOMAIN}/api/connekta/v3/ejecutarconsulta?idCompania=${CIA}&descripcion=merkahorro_consulta_inventario`;
const URL_SIESA = `https://${SIESA_DOMAIN}/api/siesa/v3.1/conectoresimportar?idCompania=${CIA}&idSistema=1&idDocumento=253797&nombreDocumento=AJUSTE_INVENTARIO_DEV_ACUMULACION`;

// Salida de componentes de kits: mismo conector 259946 (TRANSFORMACIONES_CARNES_DEV) del chicharrón,
// pero SIEMPRE en el entorno de escritura de este job, para que entrada y salida vayan al mismo Siesa.
const CSA_ID_DOCUMENTO = process.env.TRANSF_ID_DOCUMENTO || '259946';
const CSA_NOMBRE_DOCUMENTO = process.env.TRANSF_NOMBRE_DOCUMENTO || 'TRANSFORMACIONES_CARNES_DEV';
const URL_SIESA_CSA = `https://${SIESA_DOMAIN}/api/siesa/v3.1/conectoresimportar?idCompania=${CIA}&idSistema=1&idDocumento=${CSA_ID_DOCUMENTO}&nombreDocumento=${CSA_NOMBRE_DOCUMENTO}`;
const DIAS_REANUDAR_SALIDAS = 3;  // ventana para detectar salidas pendientes de días previos

const COSTO_FALLBACK = 1;   // ítem sin costo en ninguna instalación
const UN_FALLBACK = '001';  // unidad de negocio cuando el tipo_inv_serv no está mapeado
const LARGO_MAX_ITEM = 7;   // f470_id_item admite 7 caracteres
const TAM_PAGINA = 1000;
const MAX_RONDAS_FALTANTE = 3;  // reintentos cuando Siesa pide cubrir un faltante de inventario

// Orden de prioridad para tomar el costo de otra instalación (definido por negocio).
// El código del POS (P0x) equivale al centro/instalación del mismo número:
//   001 Copacabana Plaza · 002 Villahermosa · 003 Girardota
//   007 Barbosa          · 004 Girardota Llano · 008 Copacabana San Juan
// Nota: 006 (Copacabana Vegas) queda fuera a propósito — merkahorro_costo_promedio_dev
// la excluye (NOT IN ('006','010')), así que nunca podría aportar un costo.
const PRIORIDAD_INSTALACIONES = ['001', '002', '003', '007', '004', '008'];

const headers = () => ({
    ConniKey: process.env.CONNI_KEY,
    ConniToken: process.env.CONNI_TOKEN,
    'Content-Type': 'application/json',
});

// ── Utilidades ──────────────────────────────────────────────────────────────
const hoyBogota = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const soloFecha = (v) => String(v || '').split('T')[0];
const txt = (v) => (v == null ? '' : String(v).trim());
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Formato decimal que exige Siesa: 15 enteros + punto + 4 decimales (20 caracteres).
const decimalSiesa = (valor) => num(valor).toFixed(4).padStart(20, '0');

// Extrae las filas de una respuesta de Connekta.
function filasDe(respuesta) {
    const d = (respuesta && respuesta.detalle) || {};
    return d.Datos || d.Table || respuesta.Table || [];
}

async function consultar(url, etiqueta) {
    const r = await axios.get(url, { headers: headers(), timeout: 180000 });
    const filas = filasDe(r.data);
    console.log(`   📦 ${etiqueta}: ${filas.length} fila(s).`);
    return filas;
}

// Descarga completa de un query paginado. Reintenta ante 429 (Connekta limita el ritmo).
async function consultarPaginado(baseUrl, etiqueta) {
    const todas = [];
    for (let pagina = 1; pagina <= 500; pagina++) {
        let filas = null;
        for (let intento = 1; intento <= 4 && filas === null; intento++) {
            try {
                const url = `${baseUrl}&paginacion=numPag=${pagina}|tamPag=${TAM_PAGINA}`;
                const r = await axios.get(url, { headers: headers(), timeout: 120000 });
                filas = filasDe(r.data);
            } catch (error) {
                const status = error.response && error.response.status;
                if (intento === 4) {
                    throw new Error(`${etiqueta}: falló la página ${pagina} (${status || error.message}).`);
                }
                console.warn(`   ⚠️ ${etiqueta} pág ${pagina} (intento ${intento}/4): ${status || error.message}`);
                await esperar(1200 * intento);
            }
        }
        if (filas.length === 0) break;
        todas.push(...filas);
        if (filas.length < TAM_PAGINA) break;
    }
    console.log(`   📦 ${etiqueta}: ${todas.length} fila(s) en total.`);
    return todas;
}

// ── Paso 1: clasificar los ítems que necesitan ajuste ───────────────────────
// Devuelve { ajustes, descartes }. Un ajuste = un par (ítem + bodega).
function clasificar(filas, fechaObjetivo) {
    const porClave = new Map();
    const descartes = [];

    filas.forEach((f) => {
        if (soloFecha(f.FECHA_DOCTO) !== fechaObjetivo) return;

        const item = txt(f.id_item);
        const bodega = txt(f.BODEGA);
        const esKit = txt(f.TipoItem).toLowerCase() === 'kit';
        const costoActual = num(f.CostoPromInst);

        // El query ya filtra, pero nos aseguramos de no ajustar algo que no corresponde.
        if (!esKit && costoActual !== 0) return;

        const clave = `${item}|${bodega}`;
        if (!porClave.has(clave)) {
            porClave.set(clave, {
                item,
                bodega,
                esKit,
                co: txt(f.CoDoc),
                unidadMedida: txt(f.UNIDAD_MEDIDA),
                unidadNegocio: txt(f.unidad_de_negocio),
                tipoInvServ: txt(f.TipoInventarioServicio),
                descripcion: txt(f.DescItem),
                costoActual,
                cantidadVendida: 0,
                lineas: 0,
            });
        }
        const a = porClave.get(clave);
        a.cantidadVendida += num(f.CANTIDAD);
        a.lineas += 1;
        // Si alguna línea lo marca como Kit, manda la regla del Kit.
        if (esKit) a.esKit = true;
    });

    const ajustes = [];
    porClave.forEach((a) => {
        // Kit → la cantidad la define el inventario (ver aplicarInventarioKits).
        // Resto → 1 unidad para fijarle el costo.
        a.cantidad = a.esKit ? null : 1;
        a.motivo = a.esKit ? 'KIT (pendiente de inventario)' : 'COSTO 0 (1 unidad)';

        // Sin unidad de negocio (tipo_inv_serv no mapeado en el CASE de la query) se usa la
        // 001 por defecto. Igual se marca para que quede visible en el log: conviene agregar
        // ese tipo_inv_serv al CASE para que tome la UN que le corresponde.
        if (!a.unidadNegocio) {
            a.unidadNegocio = UN_FALLBACK;
            a.unPorDefecto = true;
        }
        if (a.item.length > LARGO_MAX_ITEM) {
            descartes.push({ ...a, razon: `id_item de ${a.item.length} caracteres (el campo admite ${LARGO_MAX_ITEM})` });
            return;
        }
        if (!a.esKit && a.cantidad <= 0) {
            descartes.push({ ...a, razon: `cantidad a ajustar = ${a.cantidad} (devoluciones que anulan la venta)` });
            return;
        }
        ajustes.push(a);
    });

    return { ajustes, descartes };
}

// ── Paso 1b: Kits → solo se ajustan si su disponible está en NEGATIVO ─────────
// El ítem se compara sin ceros a la izquierda (el inventario y la venta no siempre lo
// formatean igual) y la bodega tal cual (trim).
const claveInventario = (item, bodega) => `${txt(item).replace(/^0+/, '')}|${txt(bodega)}`;

// item|bodega -> lista de CantidadDisponible (una por fila). NO se suman: si el query
// repitiera filas (por lote o por un join) la suma duplicaría el negativo y se ajustaría de más.
function mapaDeInventario(filas) {
    const mapa = new Map();
    filas.forEach((f) => {
        const item = f.iditem || f.IdItem || f.id_item;
        const bodega = f.idbodega || f.IdBodega;
        if (!txt(item) || !txt(bodega)) return;
        const disponible = f.CantidadDisponible !== undefined ? f.CantidadDisponible : f.Cantidad;
        const clave = claveInventario(item, bodega);
        if (!mapa.has(clave)) mapa.set(clave, []);
        // Redondeo a 4 decimales (precisión de Siesa) para no ajustar residuos tipo -0.00001.
        mapa.get(clave).push(Math.round(num(disponible) * 10000) / 10000);
    });
    return mapa;
}

// Reparte los Kits según su disponible:
//   · negativo      → se ajusta |disponible| (lo deja en 0)
//   · 0 o positivo  → no se ajusta (sinNegativo)
//   · sin registro  → descarte (no se adivina la cantidad)
//   · varias filas con valores distintos → descarte (ambiguo, no se adivina)
// Los ítems que no son Kit pasan sin cambios.
function aplicarInventarioKits(ajustes, inventario) {
    const resultado = { ajustes: [], sinNegativo: [], descartes: [] };
    ajustes.forEach((a) => {
        if (!a.esKit) {
            resultado.ajustes.push(a);
            return;
        }
        const valores = inventario.get(claveInventario(a.item, a.bodega));
        if (!valores) {
            resultado.descartes.push({ ...a, razon: 'Kit sin registro de inventario en esa bodega (merkahorro_consulta_inventario)' });
            return;
        }
        const distintos = [...new Set(valores)];
        if (distintos.length > 1) {
            resultado.descartes.push({ ...a, razon: `Kit con ${valores.length} filas de inventario y disponibles distintos (${distintos.join(', ')}): ambiguo, no se ajusta` });
            return;
        }
        const disponible = distintos[0];
        a.disponible = disponible;
        if (disponible >= 0) {
            resultado.sinNegativo.push(a);
            return;
        }
        a.cantidad = Math.abs(disponible);
        a.motivo = `KIT (disponible ${disponible} → 0)`;
        resultado.ajustes.push(a);
    });
    return resultado;
}

// ── Paso 2: costo del ítem tomado de otra instalación ───────────────────────
function mapaDeCostos(filas) {
    const mapa = new Map(); // item -> { instalacion: costo }
    filas.forEach((f) => {
        const item = txt(f.IdItem);
        const inst = txt(f.IdInstalacion);
        if (!item || !inst) return;
        if (!mapa.has(item)) mapa.set(item, {});
        mapa.get(item)[inst] = num(f.CostoPromInst);
    });
    return mapa;
}

// La instalación se identifica con el mismo número que el centro de operación, pero en los
// datos aparece con y sin ceros a la izquierda (ej. el CO 011 figura como "11"). Se prueban
// todas las variantes para no perder el costo propio por un tema de formato.
function variantesInstalacion(co) {
    const base = txt(co);
    if (!base) return [];
    return [...new Set([base, base.padStart(3, '0'), base.replace(/^0+/, '')])].filter(Boolean);
}

// Busca el costo del ítem en este orden:
//   1. Su PROPIO centro de operación.
//   2. La lista de prioridad de sedes (001 › 002 › 003 › 007 › 004 › 008).
//   3. Cualquier otra instalación con costo (mejor un costo real que uno inventado).
//   4. COSTO_FALLBACK ($1).
// Costo promedio del ítem en su PROPIO centro de operación (sin mirar otras instalaciones).
// Devuelve { costo, origen } o null si no tiene costo > 0 ahí.
function costoPropio(item, mapa, co) {
    const porInst = mapa.get(item) || {};
    const propia = variantesInstalacion(co).find((inst) => porInst[inst] > 0);
    return propia ? { costo: porInst[propia], origen: `su propio centro (instalación ${propia})` } : null;
}

// Igual que costoPropio, pero el ítem puede venir con o sin ceros a la izquierda (componentes de kits).
function costoPropioFlexible(item, mapa, co) {
    const base = claveItem(item);
    const candidatos = [txt(item), base, base.padStart(LARGO_MAX_ITEM, '0')];
    for (const c of candidatos) {
        const r = costoPropio(c, mapa, co);
        if (r) return r;
    }
    return null;
}

function resolverCosto(item, mapa, co) {
    const porInst = mapa.get(item) || {};
    const tieneCosto = (inst) => porInst[inst] > 0;

    const propia = costoPropio(item, mapa, co);
    if (propia) return propia;

    const prioritaria = PRIORIDAD_INSTALACIONES.find(tieneCosto);
    if (prioritaria) {
        return { costo: porInst[prioritaria], origen: `instalación ${prioritaria} (prioridad)` };
    }

    const otra = Object.keys(porInst).sort().find(tieneCosto);
    if (otra) {
        return { costo: porInst[otra], origen: `instalación ${otra} (fuera de la lista de prioridad)` };
    }

    return { costo: COSTO_FALLBACK, origen: `sin costo en ninguna instalación → fallback $${COSTO_FALLBACK}` };
}

// ── Paso 3: payload del conector 253797 (un documento por bodega) ───────────
function armarPayloads(ajustes, fechaDocto) {
    const porBodega = new Map();
    ajustes.forEach((a) => {
        if (!porBodega.has(a.bodega)) porBodega.set(a.bodega, []);
        porBodega.get(a.bodega).push(a);
    });

    return [...porBodega.entries()].map(([bodega, lista]) => ({
        bodega,
        ajustes: lista,
        payload: {
            Documentos: [{
                // f350_consec_docto es obligatorio para Siesa pero el conector no le asignó
                // campo variable ni fijo, así que se manda con su nombre crudo. Va en 0
                // porque F_CONSEC_AUTO_REG = 1 (fijo): el consecutivo lo asigna Siesa.
                // OJO: es Entero — debe ir como número, no como string ("0" lo rechaza).
                f350_consec_docto: 0,
                FECHA_DOCTO: fechaDocto,
                BODEGA: bodega,
            }],
            Movimientos: lista.map((a, i) => ({
                CONSECUTIVO_DOCTO: 0,                // Entero. Siesa lo asigna (F_CONSEC_AUTO_REG = 1)
                NRO_REGISTRO: i + 1,
                BODEGA: a.bodega,
                'C.O MOVIMIENTO': a.co,
                UNIDAD_MEDIDA: a.unidadMedida,
                '1': decimalSiesa(a.cantidad),       // f470_cant_base
                COSTO_PROMEDIO: decimalSiesa(a.costo),
                ITEM: a.item.padStart(LARGO_MAX_ITEM, '0'),
                UNIDAD_NEGOCIO: a.unidadNegocio,
            })),
        },
    }));
}

// Ubica el movimiento del payload al que se refiere un error de Siesa.
// Siesa devuelve el ítem en f_valor con formato "Item:0189243Bodega:00201" y a veces lo
// concatena con su extensión ("Item:0001705A-0001705Bodega:PV001"), así que se compara sin
// ceros a la izquierda y aceptando que el texto del error empiece por nuestro código.
function movimientoDelError(payload, itemDelError) {
    const buscado = txt(itemDelError).replace(/^0+/, '');
    const movimientos = payload.Movimientos;
    const normal = (m) => String(m.ITEM).replace(/^0+/, '');
    return movimientos.find((m) => normal(m) === buscado)
        || movimientos.find((m) => buscado.startsWith(normal(m)));
}

// Lee los "Item sin cantidad disponible" que reporta Siesa y SUMA el faltante a la cantidad
// que se está enviando. Devuelve el detalle de lo que cambió.
//
// OJO: el "Faltante Inv." es lo que TODAVÍA falta con la cantidad que mandamos, no el total.
// Verificado en producción con el ítem 189243 (necesitaba 3):
//     enviamos 1 → reporta faltante 2   (1 + 2 = 3)
//     enviamos 2 → reporta faltante 1   (2 + 1 = 3)
// Por eso se acumula (anterior + faltante) en vez de reemplazar.
function aplicarFaltantes(payload, detalle) {
    const cambios = [];
    detalle.forEach((e) => {
        const texto = String(e.f_detalle || '');
        if (!texto.includes('Item sin cantidad disponible')) return;

        const mFaltante = texto.match(/Faltante Inv\.:\s*(-?[\d.]+)/);
        const mItem = String(e.f_valor || '').match(/Item:(.+?)Bodega:/);
        if (!mFaltante || !mItem) return;

        const faltante = Math.abs(parseFloat(mFaltante[1]));
        const mov = movimientoDelError(payload, mItem[1]);
        if (!mov || !(faltante > 0)) return;

        const anterior = num(mov['1']);
        const nueva = anterior + faltante;
        mov['1'] = decimalSiesa(nueva);
        cambios.push({ item: mov.ITEM, anterior, faltante, nueva });
    });
    return cambios;
}

// Envía un documento. Si Siesa rechaza por faltante de inventario, sube la cantidad al
// faltante que él mismo reporta y reintenta (hasta MAX_RONDAS_FALTANTE veces).
async function enviarDocumento(doc) {
    const { payload, bodega } = doc;

    for (let ronda = 0; ronda <= MAX_RONDAS_FALTANTE; ronda++) {
        try {
            const r = await axios.post(URL_SIESA, payload, { headers: headers(), timeout: 180000 });
            const mensaje = (r.data && r.data.mensaje) || 'OK';
            return { ok: true, mensaje: ronda > 0 ? `${mensaje} (tras ajustar el faltante)` : mensaje };
        } catch (error) {
            const data = error.response && error.response.data;
            const detalle = data && Array.isArray(data.detalle) ? data.detalle : null;
            const resumen = data ? JSON.stringify(data) : error.message;

            if (!detalle || ronda === MAX_RONDAS_FALTANTE) {
                return { ok: false, ambiguo: esAmbiguo(error), mensaje: resumen };
            }

            const cambios = aplicarFaltantes(payload, detalle);
            if (cambios.length === 0) {
                return { ok: false, ambiguo: esAmbiguo(error), mensaje: resumen };   // no es un faltante corregible
            }
            cambios.forEach((c) => {
                console.log(`   🔁 [Bodega ${bodega}] Item ${c.item}: faltan ${c.faltante} → cantidad ${c.anterior} → ${c.nueva}. Reintentando...`);
            });
        }
    }
    return { ok: false, ambiguo: false, mensaje: `Se agotaron los ${MAX_RONDAS_FALTANTE} reintentos por faltante de inventario.` };
}

// ¿No sabemos si Siesa creó el documento? (sin respuesta, timeout, 5xx sin detalle). Importa para los
// kits: si la entrada es ambigua NO se puede asumir que falló ni que pasó, y su salida no se envía.
function esAmbiguo(error) {
    try {
        return clasificarErrorSiesa(error).ambiguo === true;
    } catch (_) {
        return true;   // ante la duda, ambiguo (nunca se reenvía sola)
    }
}

function listarDescartes(descartes) {
    console.log(`\n⚠️ DESCARTADOS (${descartes.length}) — no se pueden ajustar:`);
    descartes.forEach((d) => {
        console.log(`   · Item ${d.item} | Bodega ${d.bodega} | ${d.descripcion}`);
        console.log(`     motivo: ${d.razon}`);
    });
}

// ── Flujo principal ─────────────────────────────────────────────────────────
function restarDias(fecha, dias) {
    const d = new Date(`${fecha}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - dias);
    return d.toISOString().slice(0, 10);
}

const fechaCorta = (f) => String(f).slice(0, 10);
const idSalida = (d) => ({ fecha: fechaCorta(d.fecha), ronda: d.ronda, co: d.co, bodega: d.bodega });
// Reporte de componentes que no salieron por falta de stock (solo informativo: no pone el job en rojo ni se reintenta).
function imprimirPendientes(pendientes) {
    if (!pendientes || pendientes.length === 0) return;
    console.log(`\n📋 PENDIENTE DE SALIDA por falta de stock (${pendientes.length} componente(s); solo reporte, no se reintenta):`);
    pendientes.forEach((p) => console.log(`   Bodega ${p.bodega} | kit ${p.kit} | componente ${p.item} ${p.um}: pendiente ${p.pendiente} (línea: requerido ${p.requerida}, enviado ${p.enviada})`));
}
const etiquetaSalida = (d) => `CSA CO ${d.co} bodega ${d.bodega} (ronda ${d.ronda})`;
const claveAjuste = (a) => `${a.item}|${a.bodega}`;

// Cantidad que realmente quedó en el payload enviado de la entrada del kit (si Siesa pidió cubrir un
// faltante, la cantidad pudo subir). La salida de componentes se calcula con ESA cantidad.
function cantidadFinalEnviada(doc, a) {
    const itemSiesa = a.item.padStart(LARGO_MAX_ITEM, '0');
    const mov = doc.payload.Movimientos.find((m) => String(m.ITEM) === itemSiesa && String(m.BODEGA) === a.bodega);
    return mov ? num(mov['1']) : a.cantidad;
}

// deps (opcional, para pruebas): { consultar, consultarPaginado, enviarDocumento, kits: { cargarKits, cargarSalidas,
//   guardarSalida, insertarPlan, enviarCsa, esperar } }. Por defecto usa Connekta, Siesa y Supabase reales.
async function ajustarCostos(opciones = {}, depsIn = {}) {
    const d = {
        consultar, consultarPaginado, enviarDocumento,
        ...depsIn,
        kits: { ...crearIOKits({ urlSiesa: URL_SIESA_CSA, headers }), ...(depsIn.kits || {}) }
    };
    const io = d.kits;

    const fechaObjetivo = txt(opciones.fecha || process.env.COSTOS_FECHA || hoyBogota());
    const fechaDocto = fechaObjetivo.replace(/-/g, '');
    const dryRun = opciones.dryRun === true || String(process.env.COSTOS_DRY_RUN || '').toLowerCase() === 'true';

    console.log('==========================================');
    console.log('💰 AJUSTE DE COSTOS / ACUMULACIÓN');
    console.log(`   Fecha=${fechaObjetivo} | Entorno escritura=${ENTORNO} | Conector=253797`);
    if (dryRun) console.log('   🧪 DRY-RUN: no se envía nada a Siesa ni se escribe en Supabase.');
    console.log('==========================================');

    // Resultado de la parte de kits (salidas de componentes).
    const kitsRes = {
        definidos: 0, sinDefinir: 0,
        omitidos: [],            // kits definidos sin costo o con definición inválida (no se ajustan)
        errores: [],             // lecturas/guardados que bloquearon kits (texto)
        ambiguos: [],            // CSA con resultado desconocido (nunca se reenvían)
        erroresGuardado: [],     // fallos al persistir en sps_kits_salidas
        pendientesVencidas: [],  // CSA pendientes más viejas que la ventana de reintento (acción manual)
        erroresSiesa: [],        // CSA rechazadas por Siesa
        sinFilaInventario: [],   // componentes sin fila de inventario (stock desconocido, no se topan)
        pendientes: [],          // componentes que NO salieron por falta de stock (solo reporte; no pone el job en rojo)
        salidas: { ok: 0, error: 0, ambiguo: 0, sinStock: 0 }
    };

    // 1. Ítems del día que necesitan ajuste.
    const filasItems = await d.consultar(URL_ITEMS, 'Items del día');
    if (filasItems.length === 0) {
        console.warn('⚠️ La query no devolvió NINGÚN registro.');
        console.warn('   Ojo: lee las tablas vivas del POS (t9820/t9830), que solo conservan el día en curso.');
        console.warn('   Si el POS ya cerró el día, hay que correr el job más temprano (está programado a las 9:50pm).');
    }

    const clasificados = clasificar(filasItems, fechaObjetivo);
    let ajustes = clasificados.ajustes;
    const descartes = clasificados.descartes;

    // 1b. Kits: solo se ajustan si el disponible de la bodega está en negativo.
    // Si el inventario no se puede leer, los Kits se descartan (no se adivina) y el job
    // termina en rojo, pero los ítems con costo 0 se ajustan igual: las tablas vivas del
    // POS se vacían al cierre y mañana ya no se podrían recuperar.
    let errorInventario = null;
    let inventario = null;   // también se usa para topar la salida de componentes con el stock disponible
    if (ajustes.some((a) => a.esKit)) {
        console.log('\n📦 Consultando inventario disponible de los Kits...');
        try {
            inventario = mapaDeInventario(await d.consultarPaginado(URL_INVENTARIO, 'Inventario'));
        } catch (error) {
            errorInventario = error.message;
            console.error(`❌ No se pudo leer el inventario: ${errorInventario}. Los Kits NO se ajustan hoy.`);
        }
        if (inventario) {
            const totalKits = ajustes.filter((a) => a.esKit).length;
            const kits = aplicarInventarioKits(ajustes, inventario);
            const sinRegistro = kits.descartes.filter((x) => x.razon.startsWith('Kit sin registro')).length;
            if (sinRegistro > 0 && sinRegistro === totalKits) {
                console.warn(`⚠️ NINGUNO de los ${totalKits} Kit(s) apareció en el inventario. Probable diferencia de formato`);
                console.warn('   de ítem/bodega entre merkahorro_consultas_diarias_costo y merkahorro_consulta_inventario.');
            }
            ajustes = kits.ajustes;
            descartes.push(...kits.descartes);
            if (kits.sinNegativo.length > 0) {
                console.log(`ℹ️ ${kits.sinNegativo.length} Kit(s) sin negativo, no se ajustan:`);
                kits.sinNegativo.forEach((k) => console.log(`   · Item ${k.item} | Bodega ${k.bodega} | disponible=${k.disponible}`));
            }
        } else {
            ajustes.filter((a) => a.esKit).forEach((a) => {
                descartes.push({ ...a, razon: 'no se pudo leer el inventario para validar el negativo' });
            });
            ajustes = ajustes.filter((a) => !a.esKit);
        }
    }

    // 1c. Salidas de componentes ya guardadas: se leen SIEMPRE para reanudar las pendientes del día
    // (aunque hoy no haya kits) y para calcular la ronda de las nuevas.
    const desde = restarDias(fechaObjetivo, DIAS_REANUDAR_SALIDAS);
    let reanudacion = { docs: [], cambios: [], enviables: [], vencidas: [], ambiguos: [] };
    let errorSalidas = null;
    try {
        const guardadas = await io.cargarSalidas({ entorno: ENTORNO, desde, hasta: fechaObjetivo });
        reanudacion = planificarReanudacionKits({
            docs: guardadas.filter((x) => fechaCorta(x.fecha) <= fechaObjetivo), fecha: fechaObjetivo, desde, ahora: new Date()
        });
        if (!dryRun) {
            for (const fila of reanudacion.cambios) await guardarConReintento(fila, io.guardarSalida, io.esperar);
        }
    } catch (error) {
        const faltante = esTablaFaltante(error);
        errorSalidas = faltante ? `la tabla ${TABLA_SALIDAS} no existe: aplicar la migración 012` : error.message;
        reanudacion = { docs: [], cambios: [], enviables: [], vencidas: [], ambiguos: [] };
    }
    kitsRes.ambiguos.push(...reanudacion.ambiguos);
    kitsRes.pendientesVencidas.push(...reanudacion.vencidas);
    reanudacion.ambiguos.forEach((a) => console.error(`🚨 ${etiquetaSalida(a)} está AMBIGUO: no se reenvía. Verificar en Siesa si el documento existe.`));
    reanudacion.vencidas.forEach((p) => console.error(`🚨 ${etiquetaSalida(p)} del ${p.fecha} sigue ${p.estado} y ya salió de la ventana de ${DIAS_REANUDAR_SALIDAS} día(s): no se reenvía solo, requiere acción manual.`));

    // 1d. Definiciones de kits (Supabase). Sin poder leerlas o guardar el estado de las salidas NO se
    // ajusta ningún kit: la entrada sin su salida de componentes dejaría el inventario descuadrado.
    const bloquearKits = (razon) => {
        console.error(`❌ ${razon}. Los Kits NO se ajustan hoy.`);
        ajustes.filter((a) => a.esKit).forEach((a) => descartes.push({ ...a, razon }));
        ajustes = ajustes.filter((a) => !a.esKit);
        kitsRes.errores.push(razon);
    };
    let kitsMapa = new Map();
    if (ajustes.some((a) => a.esKit)) {
        if (errorSalidas) {
            bloquearKits(`no se pudo leer el estado de las salidas de kits: ${errorSalidas}`);
        } else {
            try {
                const definiciones = await io.cargarKits();
                kitsMapa = normalizarKits(definiciones.kits, definiciones.componentes);
                console.log(`🧩 Kits definidos y activos en Supabase: ${kitsMapa.size}.`);
            } catch (error) {
                bloquearKits(`no se pudo leer la definición de kits: ${error.message}`);
            }
        }
    } else if (errorSalidas) {
        console.warn(`⚠️ No se pudo leer el estado de las salidas de kits (${errorSalidas}); hoy no hay kits que ajustar.`);
    }

    // 2. Costos por instalación.
    let costos = new Map();
    if (ajustes.length > 0) {
        console.log('\n🔍 Consultando costos promedio por instalación...');
        costos = mapaDeCostos(await d.consultarPaginado(URL_COSTOS, 'Costos'));
    }

    // 2b. Kits definidos: costo propio o costo inicial; sin ninguno se omite (no se usa $1 ni otra sede).
    const clasifKits = clasificarKitsEntrada(ajustes, kitsMapa, (item, co) => costoPropioFlexible(item, costos, co));
    if (clasifKits.omitidos.length > 0) {
        const fuera = new Set(clasifKits.omitidos.map(claveAjuste));
        ajustes = ajustes.filter((a) => !fuera.has(claveAjuste(a)));
        descartes.push(...clasifKits.omitidos);
        kitsRes.omitidos = clasifKits.omitidos;
    }
    kitsRes.definidos = clasifKits.definidos.length;
    kitsRes.sinDefinir = clasifKits.sinDefinir.length;
    if (clasifKits.sinDefinir.length > 0) {
        console.warn(`⚠️ ${clasifKits.sinDefinir.length} Kit(s) NO están definidos en carnes_kits: se ajustan solo con entrada, sin salida de componentes:`);
        clasifKits.sinDefinir.forEach((k) => console.warn(`   · Item ${k.item} | Bodega ${k.bodega} | ${k.descripcion}`));
    }
    ajustes.forEach((a) => {
        if (a.kit) return;   // ya tiene el costo del kit definido
        const { costo, origen } = resolverCosto(a.item, costos, a.co);
        a.costo = costo;
        a.origenCosto = origen;
    });

    // 2c. Plan de salidas de componentes (una fila por CO + bodega). Se guarda ANTES de enviar la entrada;
    // si no se puede guardar, esos kits no se ajustan (entrada y salida van juntas o no van).
    const costoComponente = (item, co) => {
        const r = costoPropioFlexible(item, costos, co);
        return r ? r.costo : 0;   // sin costo propio: 0, como el CSA del chicharrón (Siesa valoriza con su promedio)
    };
    // Stock disponible del componente en la bodega (SIESA no permite dejarlo en negativo):
    // sin fila de inventario -> 0; varias filas con valores distintos -> el mínimo (se avisa una vez).
    const avisadosStock = new Set();
    const disponibleComponente = (item, bodega) => {
        const valores = inventario ? inventario.get(claveInventario(item, bodega)) : null;
        if (!valores || valores.length === 0) {
            // Sin fila de inventario (p. ej. página faltante de la consulta): stock DESCONOCIDO, no 0. No se topa; se envía
            // lo requerido y la red de seguridad (Faltante Inv.) lo reduce si Siesa lo rechaza. Se reporta aparte.
            const clave = claveInventario(item, bodega);
            if (!avisadosStock.has(clave)) {
                avisadosStock.add(clave);
                kitsRes.sinFilaInventario.push({ bodega, item: claveItem(item) });
                console.warn(`   ⚠️ Componente ${item} bodega ${bodega}: sin fila en el inventario (stock desconocido). Se envía lo requerido y Siesa lo reducirá si falta.`);
            }
            return null;
        }
        const min = Math.min(...valores);
        const clave = claveInventario(item, bodega);
        if (new Set(valores).size > 1 && !avisadosStock.has(clave)) {
            avisadosStock.add(clave);
            console.warn(`   ⚠️ Componente ${item} bodega ${bodega}: ${valores.length} filas de inventario con disponibles distintos (${[...new Set(valores)].join(', ')}). Se usa el mínimo: ${min}.`);
        }
        return Math.max(0, min);
    };
    let filasNuevas = [];
    const ajustesKit = ajustes.filter((a) => a.kit);
    if (ajustesKit.length > 0) {
        const plan = planificarSalidasKits({
            ajustesKit, fecha: fechaObjetivo, entorno: ENTORNO, previos: reanudacion.docs, costoComponente, disponibleComponente
        });
        filasNuevas = plan.filas;
        plan.sinLineas.forEach((g) => console.warn(`   ℹ️ Kit(s) de CO ${g.co} bodega ${g.bodega} sin componentes por descontar: solo entrada.`));
        if (!dryRun && filasNuevas.length > 0) {
            try {
                await io.insertarPlan(filasNuevas);
            } catch (error) {
                const clavesPlan = new Set(filasNuevas.map((f) => `${f.co}|${f.bodega}`));
                const sinPlan = ajustesKit.filter((a) => clavesPlan.has(`${normalizarCo(a.co)}|${a.bodega}`));
                const razon = `no se pudo guardar el plan de salidas: ${error.message}`;
                console.error(`❌ ${razon}. Esos Kits NO se ajustan hoy.`);
                kitsRes.errores.push(razon);
                const fuera = new Set(sinPlan.map(claveAjuste));
                sinPlan.forEach((a) => descartes.push({ ...a, razon }));
                ajustes = ajustes.filter((a) => !fuera.has(claveAjuste(a)));
                filasNuevas = [];
            }
        }
    }

    // 3. Listado de lo que se va a ajustar.
    console.log('\n==========================================');
    console.log(`📋 AJUSTES A APLICAR (${ajustes.length})`);
    console.log('==========================================');
    ajustes.forEach((a, i) => {
        console.log(`  ${i + 1}. Item ${a.item} | Bodega ${a.bodega} | CO ${a.co} | ${a.motivo}`);
        const notaUN = a.unPorDefecto ? ` ⚠️ (por defecto: "${a.tipoInvServ || 'sin tipo'}" no está en el CASE de la query)` : '';
        console.log(`     cant=${a.cantidad} · costo=$${a.costo} (${a.origenCosto}) · UM=${a.unidadMedida} · UN=${a.unidadNegocio}${notaUN}`);
        console.log(`     ${a.descripcion} — ${a.lineas} línea(s) de venta en el día`);
    });
    const conUnDefecto = ajustes.filter((a) => a.unPorDefecto).length;
    if (conUnDefecto > 0) {
        console.log(`\n⚠️ ${conUnDefecto} ítem(s) salieron con UNIDAD_NEGOCIO ${UN_FALLBACK} por defecto.`);
        console.log('   Conviene agregar su tipo_inv_serv al CASE de merkahorro_consultas_diarias_costo.');
    }
    if (descartes.length > 0) listarDescartes(descartes);
    if (ajustes.length === 0) console.log(`ℹ️ No hay ajustes para ${fechaObjetivo}.`);
    if (filasNuevas.length > 0) {
        console.log(`\n🧩 SALIDAS DE COMPONENTES PLANIFICADAS (${filasNuevas.length}) — se envían tras el OK de la entrada de su bodega:`);
        filasNuevas.forEach((f) => {
            console.log(`  · ${etiquetaSalida(f)}: ${f.lineas.map((l) => `${l.item} ${l.cantidad} ${l.um}`).join(', ')}`);
        });
    }

    const documentos = armarPayloads(ajustes, fechaDocto);
    if (documentos.length > 0) console.log(`\n🚚 ${documentos.length} documento(s) a enviar (uno por bodega).`);

    const reintentos = reanudacion.enviables;
    if (reintentos.length > 0) {
        console.log(`\n🔁 ${reintentos.length} salida(s) de componentes pendiente(s) para reintentar (entrada ya confirmada; ventana de ${DIAS_REANUDAR_SALIDAS} día(s)).`);
    }

    const resultadoBase = () => ({
        ajustes: ajustes.length,
        descartes: descartes.length,
        errorInventario,
        kits: kitsRes
    });
    const calcularFallosKits = () => kitsRes.ambiguos.length + kitsRes.erroresGuardado.length + kitsRes.pendientesVencidas.length
        + kitsRes.salidas.error + kitsRes.errores.length + kitsRes.omitidos.length;

    if (dryRun) {
        if (documentos.length > 0) {
            console.log('\n🧪 DRY-RUN — payload del primer documento:');
            console.log(JSON.stringify(documentos[0].payload, null, 2));
        }
        [...filasNuevas, ...reintentos].forEach((f) => {
            console.log(`\n🧪 DRY-RUN — payload de ${etiquetaSalida(f)}:`);
            console.log(f.payload ? JSON.stringify(f.payload, null, 2) : '   (sin stock de componentes: no se enviaría CSA)');
        });
        return { total: 0, ok: 0, fail: 0, ...resultadoBase(), dryRun: true, fallosKits: calcularFallosKits() };
    }

    // 4. Envío a Siesa: primero la entrada de la bodega; solo si queda OK sale su CSA de componentes.
    let ok = 0;
    let fail = 0;
    const errores = [];
    let abortadaSalidas = false;

    // Envía una salida (PLANNED|ERROR) con la máquina de estados compartida y registra el resultado.
    // Registra el pendiente (requerido - enviado) de una fila cerrada (OK o SIN_STOCK). Solo reporte.
    const registrarPendientes = (doc) => {
        pendientesDeFila(doc).forEach((p) => kitsRes.pendientes.push(p));
    };
    const enviarFilaSalida = async (fila) => {
        const r = await enviarSalida(fila, io, (m) => console.log(`   ${m}`));
        const doc = r.doc;
        // Los fallos de guardado y la corrida abortada se procesan SIEMPRE, también cuando la fila queda SIN_STOCK.
        r.erroresGuardado.forEach((e) => kitsRes.erroresGuardado.push({ ...idSalida(doc), ...e }));
        if (r.abortada) abortadaSalidas = true;
        if (r.status === 'SIN_STOCK') {
            kitsRes.salidas.sinStock++;
            registrarPendientes(doc);
            console.warn(`⚠️ ${etiquetaSalida(doc)}: sin stock de componentes (Siesa rechazó todas las líneas). Todo queda pendiente.`);
            return;
        }
        if (r.status === 'OK') {
            kitsRes.salidas.ok++;
            registrarPendientes(doc);
            console.log(`✅ ${etiquetaSalida(doc)}: ${doc.lineas.filter((l) => l.estado === 'ACTIVA').length} componente(s) enviados.`);
        } else if (r.status === 'AMBIGUO') {
            kitsRes.salidas.ambiguo++;
            const motivo = doc.error || 'Siesa pudo aceptar el POST pero no se pudo guardar el resultado';
            kitsRes.ambiguos.push({ ...idSalida(doc), error: motivo, previo: false });
            console.error(`🚨 ${etiquetaSalida(doc)} resultado AMBIGUO: ${motivo}. NO se reenvía: verificar en Siesa si existe.`);
        } else if (r.status === 'ERROR') {
            kitsRes.salidas.error++;
            kitsRes.erroresSiesa.push({ ...idSalida(doc), error: doc.error });
            console.error(`❌ ${etiquetaSalida(doc)} rechazado por Siesa: ${doc.error}. Se reintenta en las próximas corridas (ventana de ${DIAS_REANUDAR_SALIDAS} día(s)); pasada la ventana queda reportado para acción manual.`);
        }
    };

    // Después de enviar el ajuste de una bodega: confirma la entrada y envía su salida, o cierra el plan.
    const resolverSalidasDeBodega = async (doc, resultado, filas) => {
        const iso = new Date().toISOString();
        if (!resultado.ok) {
            const estado = resultado.ambiguo ? 'AMBIGUO' : 'CANCELADO';
            const error = resultado.ambiguo
                ? `AMBIGUO: resultado desconocido del ajuste del kit; verificar en Siesa si la entrada existe antes de enviar la salida. Detalle: ${String(resultado.mensaje).slice(0, 150)}`
                : 'CANCELADO: Siesa rechazó el ajuste del kit; no hay entrada, no se descuentan componentes.';
            for (const f of filas) {
                try {
                    await guardarConReintento({ ...f, status: estado, error, updated_at: iso }, io.guardarSalida, io.esperar);
                } catch (e) {
                    kitsRes.erroresGuardado.push({ ...idSalida(f), fase: estado, error: e.message });
                }
                if (resultado.ambiguo) {
                    kitsRes.salidas.ambiguo++;
                    kitsRes.ambiguos.push({ ...idSalida(f), error, previo: false });
                    console.error(`🚨 [Bodega ${doc.bodega}] entrada del kit AMBIGUA: la salida de componentes NO se envía.`);
                } else {
                    console.warn(`   ⏭️ [Bodega ${doc.bodega}] entrada rechazada: la salida de componentes se cancela.`);
                }
            }
            return;
        }

        const ajKit = doc.ajustes.filter((a) => a.kit);
        const restanteBodega = new Map();   // los grupos de CO de una misma bodega comparten el tope de stock
        for (const f of filas) {
            const delGrupo = ajKit
                .filter((a) => normalizarCo(a.co) === f.co)
                .map((a) => ({ ...a, cantidad: cantidadFinalEnviada(doc, a) }));
            const reconstruida = construirFilaSalida({
                entorno: ENTORNO, fecha: fechaObjetivo, ronda: f.ronda, co: f.co, bodega: f.bodega, ajustesKit: delGrupo, costoComponente,
                disponibleComponente: (item) => disponibleComponente(item, f.bodega), restante: restanteBodega
            });
            if (reconstruida && !reconstruida.payload) {
                // Ningún componente tiene stock: no se envía CSA. Todo queda pendiente (solo reporte).
                const sinStock = { ...reconstruida, status: 'SIN_STOCK', entrada_ok: true, intentos: f.intentos || 0, updated_at: iso };
                try {
                    await guardarConReintento(sinStock, io.guardarSalida, io.esperar);
                } catch (e) {
                    kitsRes.erroresGuardado.push({ ...idSalida(f), fase: 'SIN_STOCK', error: e.message });
                    continue;
                }
                kitsRes.salidas.sinStock++;
                registrarPendientes(sinStock);
                console.warn(`⚠️ ${etiquetaSalida(f)}: ningún componente tiene stock disponible; no se envía CSA. Todo queda pendiente.`);
                continue;
            }
            if (!reconstruida) {
                try {
                    await guardarConReintento({ ...f, status: 'CANCELADO', error: 'CANCELADO: sin componentes por descontar.', updated_at: iso }, io.guardarSalida, io.esperar);
                } catch (e) {
                    kitsRes.erroresGuardado.push({ ...idSalida(f), fase: 'CANCELADO', error: e.message });
                }
                continue;
            }
            const fila = { ...reconstruida, status: 'PLANNED', entrada_ok: true, intentos: f.intentos || 0, updated_at: iso };
            try {
                await guardarConReintento(fila, io.guardarSalida, io.esperar);
            } catch (e) {
                // Sin entrada_ok guardada la salida no se envía; la próxima corrida la marcará AMBIGUO.
                kitsRes.erroresGuardado.push({ ...idSalida(f), fase: 'ENTRADA_OK', error: e.message });
                console.error(`🚨 ${etiquetaSalida(f)}: no se pudo confirmar la entrada en ${TABLA_SALIDAS} (${e.message}). La salida NO se envía.`);
                continue;
            }
            if (abortadaSalidas) {
                console.warn(`   ⏭️ ${etiquetaSalida(f)}: corrida de salidas abortada, se reintenta en la próxima.`);
                continue;
            }
            await enviarFilaSalida(fila);
        }
    };

    for (const doc of documentos) {
        const resultado = await d.enviarDocumento(doc);
        if (resultado.ok) {
            ok++;
            console.log(`✅ [Bodega ${doc.bodega}] ${doc.ajustes.length} ítem(s): ${resultado.mensaje}`);
        } else {
            fail++;
            errores.push({ bodega: doc.bodega, detalle: resultado.mensaje });
            console.error(`❌ [Bodega ${doc.bodega}] ${resultado.mensaje}`);
        }
        const filasBodega = filasNuevas.filter((f) => f.bodega === doc.bodega);
        if (filasBodega.length > 0) await resolverSalidasDeBodega(doc, resultado, filasBodega);
    }

    // 4b. Reintento de salidas pendientes dentro de la ventana, también de días previos (entrada confirmada en una corrida anterior).
    for (const fila of reintentos) {
        if (abortadaSalidas) {
            console.warn(`   ⏭️ ${etiquetaSalida(fila)}: corrida de salidas abortada, queda pendiente.`);
            continue;
        }
        console.log(`🔁 Reintentando ${etiquetaSalida(fila)} (estado ${fila.status}).`);
        await enviarFilaSalida(fila);
    }
    if (abortadaSalidas) kitsRes.errores.push('corrida de salidas abortada por un fallo al guardar en Supabase');

    const fallosKits = calcularFallosKits();
    console.log('\n==========================================');
    console.log('📊 RESUMEN');
    console.log('==========================================');
    console.log(`Ajustes=${ajustes.length} | Documentos=${documentos.length} | ✅ OK=${ok} | ❌ Fallidos=${fail} | Descartados=${descartes.length}`);
    console.log(`Kits: definidos=${kitsRes.definidos} | sin definir=${kitsRes.sinDefinir} | omitidos=${kitsRes.omitidos.length} | salidas ✅ OK=${kitsRes.salidas.ok} ⚠️ SIN_STOCK=${kitsRes.salidas.sinStock} ❌ ERROR=${kitsRes.salidas.error} 🚨 AMBIGUO=${kitsRes.salidas.ambiguo} | pendientes vencidas=${kitsRes.pendientesVencidas.length}`);
    kitsRes.omitidos.forEach((k) => console.log(`   ⚠️ Kit omitido: Item ${k.item} | Bodega ${k.bodega} — ${k.razon}`));
    imprimirPendientes(kitsRes.pendientes);
    if (kitsRes.sinFilaInventario.length > 0) {
        console.log(`ℹ️ Componentes SIN fila de inventario (stock desconocido, sin tope): ${kitsRes.sinFilaInventario.map((x) => `${x.item}@${x.bodega}`).join(', ')}`);
    }
    console.log('==========================================\n');

    return { total: documentos.length, ok, fail, ...resultadoBase(), errores, fallosKits };
}

module.exports = {
    ajustarCostos, mapaDeInventario, aplicarInventarioKits,
    // Exportadas para pruebas
    clasificar, mapaDeCostos, costoPropio, costoPropioFlexible, resolverCosto, armarPayloads, cantidadFinalEnviada
};
