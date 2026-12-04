const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_KEY
);

function categorizarError(detalleSiesa) {
    if (!Array.isArray(detalleSiesa) || detalleSiesa.length === 0) {
        return { categoria: 'OTRO', resumen: 'Error sin detalle' };
    }

    const txt = detalleSiesa.map(d => (d.f_detalle || '') + ' ' + (d.f_valor || '')).join(' | ').toLowerCase();

    if (txt.includes('cliente no existe') || txt.includes('sucursal del cliente') || txt.includes('la sucursal de la remisión')) {
        return { categoria: 'CLIENTE_FALTANTE', resumen: 'Cliente o sucursal no existe en Siesa' };
    }
    if (txt.includes('item sin cantidad') || txt.includes('cantidad disponible')) {
        return { categoria: 'INVENTARIO_INSUFICIENTE', resumen: 'Inventario insuficiente' };
    }
    if (txt.includes('el item') && txt.includes('no existe')) {
        return { categoria: 'ITEM_INEXISTENTE', resumen: 'Item no existe en la maestra de Siesa' };
    }
    if (txt.includes('unidad de medida') && txt.includes('no existe')) {
        return { categoria: 'UM_INEXISTENTE', resumen: 'Unidad de medida no existe en Siesa' };
    }
    if (txt.includes('no existe equivalencia')) {
        return { categoria: 'EQUIVALENCIA_FALTA', resumen: 'Falta equivalencia de inventario/ventas' };
    }
    if (txt.includes('punto de envio')) {
        return { categoria: 'PUNTO_ENVIO_FALTA', resumen: 'Punto de envio no existe' };
    }
    if (txt.includes('valor unitario')) {
        return { categoria: 'DATO_INVALIDO', resumen: 'Valor unitario invalido en linea' };
    }
    if (txt.includes('tama') && txt.includes('permitido')) {
        return { categoria: 'CAMPO_LARGO', resumen: 'Campo excede tamano permitido' };
    }
    if (txt.includes('la fecha del documento debe estar abierta') || txt.includes('periodo cerrado')) {
        return { categoria: 'PERIODO_CERRADO', resumen: 'La fecha del documento corresponde a un periodo cerrado en Siesa' };
    }
    if (txt.includes('la base de datos no existe')) {
        return { categoria: 'ERROR_CONEXION_SIESA', resumen: 'Siesa PROD caido o DB no existe' };
    }
    if (txt.includes('valor cartera') && txt.includes('valor cxc')) {
        return { categoria: 'CARTERA_CXC', resumen: 'Diferencia cartera vs CxC por redondeo' };
    }
    return { categoria: 'OTRO', resumen: detalleSiesa[0]?.f_detalle?.slice(0, 120) || 'Error desconocido' };
}

function parsearError(mensajeRaw) {
    if (!mensajeRaw) return { detalle: [], categoria: 'OTRO', resumen: 'Sin mensaje' };
    try {
        // El mensaje puede venir con prefijos antes del JSON de Siesa, como
        // "Reintento falló: {...}", "Sin más automatización posible: {...}" o
        // "Agotadas N ronda(s) de automatización: {...}". Tomamos desde el primer '{'
        // para extraer el JSON real (si no hay '{', se intenta parsear tal cual y cae al catch).
        const idx = mensajeRaw.indexOf('{');
        const limpio = idx >= 0 ? mensajeRaw.slice(idx) : mensajeRaw;
        const obj = JSON.parse(limpio);
        const detalle = obj.detalle || [];
        const cat = categorizarError(detalle);
        return { detalle, ...cat, mensaje_siesa: obj.mensaje || 'Error' };
    } catch (e) {
        // En caso de que sea un string de conexión de Siesa y no JSON (ej. "La base de datos...")
        const isDbError = mensajeRaw.toLowerCase().includes('base de datos no existe');
        const cat = isDbError ? 'ERROR_CONEXION_SIESA' : 'OTRO';
        return { detalle: [], categoria: cat, resumen: mensajeRaw.slice(0, 200), mensaje_siesa: null };
    }
}

/**
 * Devuelve el set de claves `{tipo}:{co}:{caja}:{consec}` de los documentos que YA existen en
 * Siesa. Es la ÚNICA barrera contra documentos duplicados, así que tiene dos reglas críticas:
 *
 * 1. PAGINAR. PostgREST corta la respuesta en 5000 filas. Sin paginar, todo lo que exceda ese
 *    tope queda fuera del set y se reenvía. El 2026-09-02 la tabla alcanzó 5004 filas en OK,
 *    es decir que el techo ya se había cruzado.
 *
 * 2. FALLAR CERRADO. Ante un error de lectura se lanza excepción en vez de devolver un set
 *    vacío. Un set vacío significa "no hay nada procesado" y hace que el flujo reenvíe TODO:
 *    así se duplicaron 53 notas crédito el 2026-08-29, cuando un fallo transitorio de Supabase
 *    hizo que esta función devolviera el set vacío. Sin idempotencia confiable es preferible
 *    abortar la corrida antes que duplicar documentos en Siesa.
 *
 * @throws {Error} si Supabase falla en cualquier página; el llamador debe abortar la corrida.
 */
async function obtenerConsecsExitosos() {
    const TAM_PAGINA = 1000;
    const claves = new Set();

    for (let desde = 0; ; desde += TAM_PAGINA) {
        const { data, error } = await supabase
            .from('sps_facturas')
            .select('tipo, consec, co, caja')
            .in('estado', ['OK'])
            .range(desde, desde + TAM_PAGINA - 1);

        if (error) {
            throw new Error(
                `No se pudo leer la idempotencia desde Supabase (página ${desde / TAM_PAGINA + 1}): ${error.message}. ` +
                'Se aborta la corrida: sin esa lista no se sabe qué documentos ya existen en Siesa y se duplicarían.'
            );
        }

        const pagina = data || [];
        pagina.forEach(r => claves.add(`${r.tipo}:${(r.co || '').trim()}:${(r.caja || '').trim()}:${r.consec}`));
        if (pagina.length < TAM_PAGINA) break;
    }

    return claves;
}

async function registrarResultado(resultado, meta = {}) {
    const co = meta?.co || '';
    const caja = meta?.caja || '';
    const id = `${resultado.tipo}:${co.trim()}:${caja.trim()}:${resultado.consecutivo}`;
    const errorInfo = resultado.ok ? null : parsearError(resultado.mensaje);
    // Motivo real calculado por el flujo (ej. por qué no se pudo crear el cliente). Reemplaza el
    // resumen genérico de la categoría, que es lo que muestra el dashboard.
    if (errorInfo && resultado.motivo) {
        errorInfo.resumen = resultado.motivo;
    }
    
    // Primero, obtener el registro actual (para incrementar intentos y acumular cpe_items).
    // maybeSingle: "no existe" llega como data=null SIN error, así que todo error es real.
    // Antes se ignoraba: un fallo transitorio se leía como "factura nueva" y el upsert
    // reemplazaba cpe_items con solo lo nuevo, borrando el historial de inyecciones.
    let existente = null;
    let lecturaFallida = null;
    for (let intento = 1; intento <= 3; intento++) {
        const { data, error: errLectura } = await supabase
            .from('sps_facturas')
            .select('intentos, automatizaciones_aplicadas, cpe_items')
            .eq('id', id)
            .maybeSingle();
        if (!errLectura) {
            existente = data;
            lecturaFallida = null;
            break;
        }
        lecturaFallida = errLectura.message;
        if (intento < 3) await new Promise((r) => setTimeout(r, 500 * intento));
    }

    const esSinRecaudo = resultado.mensaje && resultado.mensaje.includes('SIN RECAUDO');
    const estadoCalculado = resultado.estadoOverride || (resultado.ok ? (esSinRecaudo ? 'SIN_RECAUDO' : 'OK') : 'FALLO');
    const payload = {
        id,
        consec: String(resultado.consecutivo),
        tipo: resultado.tipo,
        estado: estadoCalculado,
        intentos: existente ? (existente.intentos || 1) + 1 : 1,
        ultima_corrida: new Date().toISOString(),
        categoria_error: errorInfo ? errorInfo.categoria : null,
        error: errorInfo
    };

    if (meta.fecha_factura) payload.fecha_factura = meta.fecha_factura;
    if (meta.cliente_nit) payload.cliente_nit = meta.cliente_nit;
    if (meta.items) payload.items = meta.items;
    if (meta.neto !== undefined) payload.neto = meta.neto;
    if (meta.co) payload.co = meta.co;
    if (meta.caja) payload.caja = meta.caja;
    
    if (meta.automatizaciones && meta.automatizaciones.length > 0) {
        const prevAuto = existente ? (existente.automatizaciones_aplicadas || []) : [];
        payload.automatizaciones_aplicadas = [...new Set([...prevAuto, ...meta.automatizaciones])];
    }

    // Se ACUMULA, no se reemplaza. Cada inyección de CPE es stock real que ya entró a Siesa,
    // así que si una factura se reintenta en varias corridas e inyecta en cada una, todas tienen
    // que quedar registradas. Reemplazar dejaba invisible todo lo inyectado antes del intento
    // final: el 18-ago el CNZ 18508 inyectó 21.395 del ítem 15197, falló, y al pasar a OK en otra
    // corrida ese registro se perdió. Siesa tenía el movimiento y el tablero no lo mostraba.
    //
    // No se deduplica a propósito: dos inyecciones iguales del mismo ítem son dos movimientos
    // reales en Siesa, no un duplicado del registro.
    //
    // Cada ítem nuevo lleva `inyectado_en`: el consolidado diario (cpeConsolidado.js) lo usa
    // para asignar la inyección a su jornada. Sin esa marca, una factura vieja reprocesada
    // volvería a listar en el correo de hoy ajustes de días anteriores.
    if (meta.cpeItems && meta.cpeItems.length > 0) {
        const prevCpe = existente ? (existente.cpe_items || []) : [];
        const nuevos = meta.cpeItems.map((i) => ({ ...i, inyectado_en: i.inyectado_en || payload.ultima_corrida }));
        payload.cpe_items = [...prevCpe, ...nuevos];
    }

    if (meta.impuestos && meta.impuestos.length > 0) {
        payload.impuestos = meta.impuestos;
    }

    if (lecturaFallida) {
        // No se sabe qué había: se guarda igual el ESTADO (es la barrera contra duplicados en
        // Siesa), pero no se tocan las columnas acumulativas para no borrar su historial.
        console.error(`❌ No se pudo leer la factura ${id} en Supabase (${lecturaFallida}). Se guarda el estado sin tocar el historial acumulado.`);
        if (payload.cpe_items) {
            console.error(`❌ CPE de ${id} NO registrado (no saldrá en el consolidado): ${JSON.stringify(meta.cpeItems)}`);
        }
        delete payload.cpe_items;
        delete payload.automatizaciones_aplicadas;
        delete payload.intentos;
    } else if (!existente) {
        payload.primera_corrida = payload.ultima_corrida;
        if (!payload.automatizaciones_aplicadas) payload.automatizaciones_aplicadas = [];
    }

    let errorGuardado = null;
    for (let intento = 1; intento <= 3; intento++) {
        const { error } = await supabase
            .from('sps_facturas')
            .upsert(payload, { onConflict: 'id' });
        errorGuardado = error;
        if (!error) break;
        if (intento < 3) await new Promise((r) => setTimeout(r, 500 * intento));
    }

    if (errorGuardado) {
        console.error(`⚠️ Error guardando factura ${id} en Supabase:`, errorGuardado.message);
        if (payload.cpe_items) {
            console.error(`❌ CPE de ${id} NO registrado (no saldrá en el consolidado): ${JSON.stringify(meta.cpeItems)}`);
        }
    }
}

/**
 * Facturas con ajustes de inventario (cpe_items) cuya última corrida es >= `desde` (ISO).
 * Toda inyección actualiza ultima_corrida, así que este filtro no pierde ninguna de la ventana;
 * el corte exacto por `inyectado_en` lo hace cpeConsolidado.extraerAjustes.
 * Pagina (PostgREST corta en 5000 filas) y FALLA CERRADO: un error lanza excepción para que
 * el job quede en rojo en vez de mandar un consolidado incompleto.
 */
async function obtenerFacturasConCpe(desde) {
    const TAM_PAGINA = 1000;
    const facturas = [];

    for (let inicio = 0; ; inicio += TAM_PAGINA) {
        const { data, error } = await supabase
            .from('sps_facturas')
            .select('id, tipo, consec, co, caja, fecha_factura, estado, cpe_items')
            .gte('ultima_corrida', desde)
            .not('cpe_items', 'is', null)
            .order('id', { ascending: true })
            .range(inicio, inicio + TAM_PAGINA - 1);

        if (error) {
            throw new Error(`No se pudieron leer los ajustes de inventario desde Supabase (página ${inicio / TAM_PAGINA + 1}): ${error.message}`);
        }
        const pagina = data || [];
        facturas.push(...pagina);
        if (pagina.length < TAM_PAGINA) break;
    }

    return facturas;
}

async function guardarCorrida(resumen) {
    const payload = {
        total: resumen.total || 0,
        ok: resumen.ok || 0,
        fail: resumen.fail || 0,
        resultados: resumen.detalle || []
    };
    
    const { data, error } = await supabase
        .from('sps_corridas')
        .insert(payload)
        .select('id')
        .single();
        
    if (error) {
        console.error('⚠️ Error guardando corrida en Supabase:', error.message);
    }
    
    return data ? data.id : null;
}

async function generarReporteMaestras() {
    // Buscar facturas fallidas que tengan error jsonb
    const { data: fallidas, error } = await supabase
        .from('sps_facturas')
        .select('consec, tipo, error')
        .eq('estado', 'FALLO')
        .not('error', 'is', null);

    if (error) return;

    const mensajesNuevos = new Set();
    const mapeo = [];

    for (const f of fallidas) {
        if (!f.error || !f.error.detalle) continue;
        for (const d of f.error.detalle) {
            const txt = (d.f_detalle || '').toLowerCase();
            const val = (d.f_valor || '').trim();
            if (!val) continue;
            
            let msg = '';
            if (txt.includes('el item') && txt.includes('no existe')) msg = `ITEM MAESTRA FALTANTE: ${val}`;
            else if (txt.includes('unidad de medida')) msg = `UM INEXISTENTE: ${val}`;
            else if (txt.includes('no existe equivalencia')) msg = `EQUIVALENCIA FALTANTE: ${val}`;
            else if (txt.includes('punto de envio')) msg = `PUNTO ENVIO FALTANTE: ${val}`;
            else if (txt.includes('sucursal')) msg = `SUCURSAL FALTANTE: ${val}`;
            else continue; // Solo nos interesan maestras puras

            mensajesNuevos.add(msg);
            mapeo.push({ consec: `${f.tipo} ${f.consec}`, msg });
        }
    }

    if (mensajesNuevos.size === 0) return;

    // Obtener los actuales
    const { data: actuales } = await supabase.from('sps_errores_maestras').select('mensaje');
    const setActuales = new Set((actuales || []).map(a => a.mensaje));

    const inserts = [];
    for (const msg of mensajesNuevos) {
        if (!setActuales.has(msg)) {
            const m = mapeo.find(x => x.msg === msg);
            inserts.push({ mensaje: msg, consec: m ? m.consec : null });
        }
    }

    if (inserts.length > 0) {
        await supabase.from('sps_errores_maestras').insert(inserts);
    }
}

module.exports = {
    supabase,
    obtenerConsecsExitosos,
    registrarResultado,
    obtenerFacturasConCpe,
    guardarCorrida,
    generarReporteMaestras,
    categorizarError,
    parsearError
};