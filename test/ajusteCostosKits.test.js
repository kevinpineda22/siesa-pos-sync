// Pruebas de flujo de ajuste-costos con kits: todo el I/O (Connekta, Siesa, Supabase) va inyectado con fakes.
// No toca la red, ni Supabase, ni Siesa.
const test = require('node:test');
const assert = require('node:assert');
const { ajustarCostos, cantidadFinalEnviada } = require('../costos-acumulacion/ajusteCostos');

const FECHA = '2026-12-22';
const BODEGA = '00301';
const clonar = (x) => JSON.parse(JSON.stringify(x));

const filaItem = (item, extra = {}) => ({
    FECHA_DOCTO: FECHA, id_item: item, BODEGA, CoDoc: '003', TipoItem: 'Kit', CostoPromInst: 0,
    UNIDAD_MEDIDA: 'UND', unidad_de_negocio: '003', TipoInventarioServicio: 'X', DescItem: `ITEM ${item}`, CANTIDAD: 1, ...extra
});
const filaInv = (item, disponible, bodega = BODEGA) => ({ iditem: item, idbodega: bodega, CantidadDisponible: disponible });
const filaCosto = (item, inst, costo) => ({ IdItem: item, IdInstalacion: inst, CostoPromInst: costo });

const kitFila = (id, codigo, extra = {}) => ({ id, codigo_item: codigo, descripcion: `KIT ${codigo}`, activo: true, costo_inicial: null, ...extra });
const comp = (kitId, codigo, um, base, requerida, orden = 1) => ({
    kit_id: kitId, codigo_item: codigo, descripcion: `COMP ${codigo}`, unidad_medida: um, cantidad_base: base, cantidad_requerida: requerida, orden
});
// Picada (18044): chorizo base 2 UND x 1 + carne 1 x 0.5 KL.
const DEFINICIONES = {
    kits: [kitFila(1, '18044', { costo_inicial: 70000 }), kitFila(2, '18046')],
    componentes: [comp(1, '0100001', 'UND', 2, 1, 1), comp(1, '200002', 'KL', 1, 0.5, 2), comp(2, '300003', 'KL', 1, 2, 1)]
};

const OK = { ok: true, ambiguo: false, respuesta: {}, mensaje: 'OK' };

// Entorno de prueba. `escenario` se puede mutar entre corridas (misma "base de datos").
// Por defecto los componentes tienen stock de sobra en la bodega (SIESA no permite dejarlos en negativo);
// `stockComponentes` permite fijar otro stock: { '0100001': 3, ... } (los no listados no tienen fila de inventario).
const STOCK_AMPLIO = { '0100001': 1000, '0200002': 1000, '0300003': 1000 };

function crearEntorno({ items = [], inventario = [], costos = [], definiciones = DEFINICIONES, db = [], stockComponentes = STOCK_AMPLIO } = {}) {
    inventario = [...inventario, ...Object.entries(stockComponentes).flatMap(([item, d]) => ['00301', '00401'].map((b) => filaInv(item, d, b)))];
    const e = {
        items, inventario, costos, definiciones,
        eventos: [],            // orden global: 'AJUSTE:<bodega>' | 'CSA'
        ajustes: [],            // documentos de ajuste (entrada) recibidos
        csas: [],               // payloads CSA recibidos
        respuestasAjuste: [],   // cola de respuestas del ajuste
        respuestasCsa: [],      // cola de respuestas del CSA
        fallaCargaKits: null, fallaCargaSalidas: null, fallaPlan: null, fallaGuardado: null,
        tabla: new Map(db.map((r, i) => [`${r.fecha}|${r.co}|${r.bodega}|${r.ronda}`, { id: i + 1, ...r }]))
    };
    const k = (r) => `${String(r.fecha).slice(0, 10)}|${r.co}|${r.bodega}|${r.ronda}`;
    e.filas = () => [...e.tabla.values()];
    e.deps = () => ({
        consultar: async () => clonar(e.items),
        consultarPaginado: async (url) => clonar(/consulta_inventario/.test(url) ? e.inventario : e.costos),
        enviarDocumento: async (doc) => {
            e.eventos.push(`AJUSTE:${doc.bodega}`);
            e.ajustes.push(clonar(doc));
            return e.respuestasAjuste.shift() || { ok: true, mensaje: 'OK' };
        },
        kits: {
            cargarKits: async () => { if (e.fallaCargaKits) throw new Error(e.fallaCargaKits); return clonar(e.definiciones); },
            cargarSalidas: async () => { if (e.fallaCargaSalidas) throw e.fallaCargaSalidas; return e.filas().map(clonar); },
            guardarSalida: async (fila) => {
                if (e.fallaGuardado && e.fallaGuardado(fila)) throw new Error('supabase caido');
                e.tabla.set(k(fila), { ...(e.tabla.get(k(fila)) || {}), ...clonar(fila) });
            },
            insertarPlan: async (filas) => {
                if (e.fallaPlan) throw new Error(e.fallaPlan);
                for (const f of filas) {
                    if (e.tabla.has(k(f))) throw new Error('llave duplicada');
                    e.tabla.set(k(f), { id: e.tabla.size + 1, ...clonar(f) });
                }
            },
            enviarCsa: async (payload) => {
                e.eventos.push('CSA');
                e.csas.push(clonar(payload));
                return e.respuestasCsa.shift() || OK;
            },
            esperar: async () => {}
        }
    });
    e.correr = (opciones = {}) => ajustarCostos({ fecha: FECHA, ...opciones }, e.deps());
    return e;
}

const silencio = () => { for (const m of ['log', 'warn', 'error']) test.mock.method(console, m, () => {}); };

// Entorno base: un combo de picada negativo (-5) en la bodega 00301.
const escenarioPicada = (extra = {}) => crearEntorno({
    items: [filaItem('18044')],
    inventario: [filaInv('18044', -5)],
    costos: [filaCosto('18044', '003', 65000)],
    ...extra
});

const cantidades = (payload) => Object.fromEntries(payload.Movimientos.map(m => [m.ITEM, Number(m.CANTIDAD)]));
const rechazoDefinitivo = { ok: false, ambiguo: false, respuesta: { detalle: [{ f_detalle: 'x' }] }, mensaje: 'rechazado por Siesa' };
const resultadoAmbiguo = { ok: false, ambiguo: true, respuesta: null, mensaje: 'timeout' };

test.beforeEach(silencio);
test.afterEach(() => test.mock.restoreAll());

test('formula: salida de componentes = Q x base x requerida (chorizo base 2 -> 2 por combo)', async () => {
    const e = escenarioPicada();
    const r = await e.correr();
    assert.equal(r.ok, 1);
    assert.equal(r.fallosKits, 0);
    assert.equal(e.csas.length, 1);
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 10, '0200002': 2.5 });
    assert.equal(e.csas[0].Documentos[0].CLASE_DTO, '62');
    assert.equal(e.csas[0].Documentos[0].CONCEPTO, '602');
    assert.match(e.csas[0].Documentos[0].NOTA, /^Salida componentes kit 2026-12-22 BOD 00301/);
    // La entrada del kit se envio con Q = |disponible|
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0]['1']), 5);
    const fila = e.filas()[0];
    assert.equal(fila.status, 'OK');
    assert.equal(fila.entrada_ok, true);
});

test('la CSA solo sale despues de que el ajuste de su bodega quedo OK', async () => {
    const e = escenarioPicada();
    await e.correr();
    assert.deepEqual(e.eventos, [`AJUSTE:${BODEGA}`, 'CSA']);
});

test('ajuste rechazado por Siesa: no hay CSA y el plan queda CANCELADO', async () => {
    const e = escenarioPicada();
    e.respuestasAjuste.push({ ok: false, ambiguo: false, mensaje: 'rechazado' });
    const r = await e.correr();
    assert.equal(r.fail, 1);
    assert.equal(e.csas.length, 0);
    assert.equal(e.filas()[0].status, 'CANCELADO');
    assert.equal(e.filas()[0].entrada_ok, false);
});

test('ajuste con resultado ambiguo: no hay CSA, el plan queda AMBIGUO y el job queda en rojo', async () => {
    const e = escenarioPicada();
    e.respuestasAjuste.push({ ok: false, ambiguo: true, mensaje: 'timeout' });
    const r = await e.correr();
    assert.equal(e.csas.length, 0);
    assert.equal(e.filas()[0].status, 'AMBIGUO');
    assert.ok(r.fallosKits > 0);
});

test('costo de la entrada: propio > costo inicial > omitido; nunca otras sedes ni $1', async () => {
    // Propio
    let e = escenarioPicada();
    await e.correr();
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0].COSTO_PROMEDIO), 65000);

    // Sin costo propio (otra sede si tiene) -> costo inicial 70000, no el de la otra sede
    e = escenarioPicada({ costos: [filaCosto('18044', '001', 51000)] });
    await e.correr();
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0].COSTO_PROMEDIO), 70000);

    // Sin costo propio ni inicial (kit 18046): se omite, no se ajusta y no hay CSA
    e = crearEntorno({
        items: [filaItem('18046')], inventario: [filaInv('18046', -3)], costos: [filaCosto('18046', '001', 9000)]
    });
    const r = await e.correr();
    assert.equal(e.ajustes.length, 0);
    assert.equal(e.csas.length, 0);
    assert.equal(e.filas().length, 0);
    assert.equal(r.kits.omitidos.length, 1);
    assert.match(r.kits.omitidos[0].razon, /sin costo promedio propio ni costo inicial/);
    assert.ok(r.fallosKits > 0);
});

test('kit "Kit" no definido en carnes_kits: solo entrada con la regla anterior, sin CSA ni filas', async () => {
    const e = crearEntorno({
        items: [filaItem('99999')], inventario: [filaInv('99999', -2)], costos: [filaCosto('99999', '001', 4000)]
    });
    const r = await e.correr();
    assert.equal(r.ok, 1);
    assert.equal(r.fallosKits, 0);
    assert.equal(e.csas.length, 0);
    assert.equal(e.filas().length, 0);
    // Regla anterior: costo de otra instalacion por prioridad
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0].COSTO_PROMEDIO), 4000);
    assert.equal(r.kits.sinDefinir, 1);
});

test('kit inactivo en carnes_kits se comporta como no definido', async () => {
    const e = escenarioPicada({
        definiciones: { kits: [kitFila(1, '18044', { activo: false })], componentes: DEFINICIONES.componentes }
    });
    e.definiciones = { kits: [], componentes: [] };   // el query real solo trae activos
    await e.correr();
    assert.equal(e.csas.length, 0);
    assert.equal(e.ajustes.length, 1);
});

test('los items de costo 0 no kit siguen su regla y no generan salidas', async () => {
    const e = crearEntorno({ items: [filaItem('555', { TipoItem: 'Normal' })] });
    const r = await e.correr();
    assert.equal(r.ok, 1);
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0]['1']), 1);
    assert.equal(Number(e.ajustes[0].payload.Movimientos[0].COSTO_PROMEDIO), 1);   // fallback $1 para no kits
    assert.equal(e.csas.length, 0);
});

test('rerun idempotente: CSA en ERROR se reintenta (no se replanifica) y luego no se repite nada', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(rechazoDefinitivo);
    const r1 = await e.correr();
    assert.equal(e.filas()[0].status, 'ERROR');
    assert.equal(r1.kits.salidas.error, 1);
    assert.ok(r1.fallosKits > 0);

    // Segunda corrida del mismo dia: el kit ya quedo en 0 -> sin entrada nueva; solo reintenta la CSA.
    e.inventario = [filaInv('18044', 0)];
    const r2 = await e.correr();
    assert.equal(e.ajustes.length, 1);          // ninguna entrada nueva
    assert.equal(e.csas.length, 2);             // 1 intento fallido + 1 reintento
    assert.equal(e.filas().length, 1);          // misma fila: no se replanifico
    assert.equal(e.filas()[0].status, 'OK');
    assert.equal(r2.fallosKits, 0);
    assert.deepEqual(cantidades(e.csas[1]), cantidades(e.csas[0]));

    // Tercera corrida: nada pendiente, nada se envia.
    await e.correr();
    assert.equal(e.csas.length, 2);
});

test('reintento de una CSA pendiente aunque hoy no haya ventas de kits', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(rechazoDefinitivo);
    await e.correr();
    e.items = [];
    e.inventario = [];
    const r = await e.correr();
    assert.equal(e.csas.length, 2);
    assert.equal(e.filas()[0].status, 'OK');
    assert.equal(r.fallosKits, 0);
});

test('AMBIGUO nunca se reenvia: ni en la misma corrida ni en las siguientes', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(resultadoAmbiguo);
    const r1 = await e.correr();
    assert.equal(e.filas()[0].status, 'AMBIGUO');
    assert.equal(r1.kits.salidas.ambiguo, 1);
    assert.ok(r1.fallosKits > 0);

    e.inventario = [filaInv('18044', 0)];
    const r2 = await e.correr();
    assert.equal(e.csas.length, 1);             // no hubo reenvio
    assert.equal(e.filas()[0].status, 'AMBIGUO');
    assert.ok(r2.fallosKits > 0);               // sigue visible en rojo
});

test('SENDING huerfano de una corrida caida pasa a AMBIGUO y no se reenvia', async () => {
    const e = escenarioPicada();
    await e.correr();
    const fila = e.filas()[0];
    e.tabla.set(`${fila.fecha}|${fila.co}|${fila.bodega}|${fila.ronda}`, { ...fila, status: 'SENDING' });
    e.items = [];
    e.inventario = [];
    const r = await e.correr();
    assert.equal(e.csas.length, 1);
    assert.equal(e.filas()[0].status, 'AMBIGUO');
    assert.ok(r.fallosKits > 0);
});

test('plan guardado pero entrada nunca confirmada (caida): se marca AMBIGUO, no se envia sola', async () => {
    const e = escenarioPicada();
    await e.correr();
    const fila = e.filas()[0];
    e.tabla.set(`${fila.fecha}|${fila.co}|${fila.bodega}|${fila.ronda}`, { ...fila, status: 'PLANNED', entrada_ok: false });
    e.items = [];
    e.inventario = [];
    const r = await e.correr();
    assert.equal(e.csas.length, 1);
    assert.equal(e.filas()[0].status, 'AMBIGUO');
    assert.ok(r.fallosKits > 0);
});

test('si el kit vuelve a quedar negativo el mismo dia, la segunda salida usa ronda 2', async () => {
    const e = escenarioPicada();
    await e.correr();
    e.inventario = e.inventario.map((f) => (f.iditem === '18044' ? filaInv('18044', -2) : f));
    await e.correr();
    assert.equal(e.ajustes.length, 2);
    assert.equal(e.csas.length, 2);
    assert.deepEqual(e.filas().map(f => f.ronda), [1, 2]);
    assert.deepEqual(cantidades(e.csas[1]), { '0100001': 4, '0200002': 1 });
});

test('si no se puede guardar el plan, la entrada del kit NO se envia', async () => {
    const e = escenarioPicada();
    e.fallaPlan = 'supabase caido';
    const r = await e.correr();
    assert.equal(e.ajustes.length, 0);
    assert.equal(e.csas.length, 0);
    assert.ok(r.fallosKits > 0);
});

test('sin poder leer la definicion de kits no se ajusta ningun kit, pero los items de costo 0 si', async () => {
    const e = crearEntorno({
        items: [filaItem('18044'), filaItem('555', { TipoItem: 'Normal' })],
        inventario: [filaInv('18044', -5)], costos: [filaCosto('18044', '003', 65000)]
    });
    e.fallaCargaKits = 'sin conexion';
    const r = await e.correr();
    assert.equal(e.ajustes.length, 1);
    assert.deepEqual(e.ajustes[0].payload.Movimientos.map(m => m.ITEM), ['0000555']);
    assert.equal(e.csas.length, 0);
    assert.ok(r.fallosKits > 0);
});

test('tabla sps_kits_salidas inexistente (migracion 012 sin aplicar): kits bloqueados y job en rojo', async () => {
    const e = escenarioPicada();
    e.fallaCargaSalidas = Object.assign(new Error('relation "sps_kits_salidas" does not exist'), { code: '42P01' });
    const r = await e.correr();
    assert.equal(e.ajustes.length, 0);
    assert.ok(r.kits.errores.some(t => /migración 012/.test(t)));
    assert.ok(r.fallosKits > 0);
});

test('tabla inexistente pero hoy no hay kits: solo advertencia, no rojo', async () => {
    const e = crearEntorno({ items: [filaItem('555', { TipoItem: 'Normal' })] });
    e.fallaCargaSalidas = Object.assign(new Error('x'), { code: '42P01' });
    const r = await e.correr();
    assert.equal(r.ok, 1);
    assert.equal(r.fallosKits, 0);
});

test('si no se puede confirmar entrada_ok la CSA no se envia y queda registrado', async () => {
    const e = escenarioPicada();
    e.fallaGuardado = (fila) => fila.entrada_ok === true;
    const r = await e.correr();
    assert.equal(e.ajustes.length, 1);
    assert.equal(e.csas.length, 0);
    assert.ok(r.kits.erroresGuardado.length > 0);
    assert.ok(r.fallosKits > 0);
});

test('la CSA usa la cantidad realmente enviada en la entrada (si Siesa pidio cubrir un faltante)', async () => {
    const e = escenarioPicada();
    const deps = e.deps();
    const original = deps.enviarDocumento;
    deps.enviarDocumento = async (doc) => {
        doc.payload.Movimientos[0]['1'] = '000000000000006.0000';   // el faltante subio 5 -> 6
        return original(doc);
    };
    await ajustarCostos({ fecha: FECHA }, deps);
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 12, '0200002': 3 });
});

test('cantidadFinalEnviada lee el movimiento del payload', () => {
    const doc = { payload: { Movimientos: [{ ITEM: '0018044', BODEGA, '1': '000000000000007.0000' }] } };
    assert.equal(cantidadFinalEnviada(doc, { item: '18044', bodega: BODEGA, cantidad: 5 }), 7);
    assert.equal(cantidadFinalEnviada(doc, { item: '99', bodega: BODEGA, cantidad: 5 }), 5);
});

test('dry-run: no envia ni guarda nada, pero muestra el plan', async () => {
    const e = escenarioPicada();
    const r = await e.correr({ dryRun: true });
    assert.equal(r.dryRun, true);
    assert.equal(e.ajustes.length, 0);
    assert.equal(e.csas.length, 0);
    assert.equal(e.filas().length, 0);
});

test('CSA en ERROR de un dia previo dentro de la ventana se reintenta en la corrida de hoy', async () => {
    const e = escenarioPicada();
    await e.correr();
    const fila = e.filas()[0];
    e.tabla.set('2026-12-21|003|00301|1', { ...fila, fecha: '2026-12-21', status: 'ERROR' });
    e.items = [];
    e.inventario = [];
    const r = await e.correr();
    assert.equal(e.csas.length, 2);
    assert.equal(e.tabla.get('2026-12-21|003|00301|1').status, 'OK');
    assert.equal(r.fallosKits, 0);
});

test('CSA pendiente fuera de la ventana no se reenvia pero se reporta (rojo) en cada corrida', async () => {
    const e = escenarioPicada();
    await e.correr();
    const fila = e.filas()[0];
    e.tabla.set('2026-12-10|003|00301|1', { ...fila, fecha: '2026-12-10', status: 'ERROR' });
    e.items = [];
    e.inventario = [];
    for (let i = 0; i < 2; i++) {
        const r = await e.correr();
        assert.equal(e.csas.length, 1);
        assert.equal(r.kits.pendientesVencidas.length, 1);
        assert.ok(r.fallosKits > 0);
    }
    assert.equal(e.tabla.get('2026-12-10|003|00301|1').status, 'ERROR');
});

test('AMBIGUO de un dia previo (y uno fuera de la ventana) siguen en rojo en cada corrida hasta resolverse a mano', async () => {
    const e = escenarioPicada();
    await e.correr();
    const fila = e.filas()[0];
    e.tabla.set('2026-12-21|003|00301|1', { ...fila, fecha: '2026-12-21', status: 'AMBIGUO', error: 'AMBIGUO: x' });
    e.tabla.set('2026-12-01|003|00301|1', { ...fila, fecha: '2026-12-01', status: 'AMBIGUO', error: 'AMBIGUO: y' });
    e.items = [];
    e.inventario = [];
    for (let i = 0; i < 2; i++) {
        const r = await e.correr();
        assert.equal(r.kits.ambiguos.length, 2);
        assert.ok(r.fallosKits >= 2);
    }
    assert.equal(e.csas.length, 1);
    // Resuelto a mano: deja de reportarse.
    e.tabla.get('2026-12-21|003|00301|1').status = 'CANCELADO';
    e.tabla.get('2026-12-01|003|00301|1').status = 'CANCELADO';
    const r = await e.correr();
    assert.equal(r.fallosKits, 0);
});

test('dos bodegas: una CSA por bodega y cada una despues de su propio ajuste', async () => {
    const e = crearEntorno({
        items: [filaItem('18044'), filaItem('18044', { BODEGA: '00401', CoDoc: '004' })],
        inventario: [filaInv('18044', -2), filaInv('18044', -3, '00401')],
        costos: [filaCosto('18044', '003', 65000), filaCosto('18044', '004', 66000)]
    });
    await e.correr();
    assert.deepEqual(e.eventos, ['AJUSTE:00301', 'CSA', 'AJUSTE:00401', 'CSA']);
    assert.equal(e.filas().length, 2);
    assert.equal(cantidades(e.csas[0])['0100001'], 4);
    assert.equal(cantidades(e.csas[1])['0100001'], 6);
});

test('clasificarErrorSiesa (copia local): timeout y 5xx sin detalle son ambiguos; 4xx o detalle estructurado son definitivos', () => {
    const { clasificarErrorSiesa } = require('../costos-acumulacion/kitsSalidas');
    assert.equal(clasificarErrorSiesa({ message: 'timeout' }).ambiguo, true);
    assert.equal(clasificarErrorSiesa({ message: 'x', response: { status: 502, data: 'bad gateway' } }).ambiguo, true);
    assert.equal(clasificarErrorSiesa({ message: 'x', response: { status: 400, data: { detalle: [{ f_detalle: 'a', f_valor: 'b' }] } } }).ambiguo, false);
    assert.equal(clasificarErrorSiesa({ message: 'x', response: { status: 500, data: { detalle: [{ f_detalle: 'a' }] } } }).ambiguo, false);
    assert.equal(clasificarErrorSiesa({ message: 'x', response: { status: 422, data: {} } }).ambiguo, false);
});

// ── Tope por stock disponible (SIESA no permite componentes en negativo) ───────────────

const faltante = (item, cantidad) => ({
    ok: false, ambiguo: false, mensaje: 'rechazado por Siesa',
    respuesta: { detalle: [{ f_detalle: `Item sin cantidad disponible. Faltante Inv.: ${cantidad}`, f_valor: `Item:${item}Bodega:${BODEGA}` }] }
});

test('tope por stock: la CSA solo saca lo disponible y el resto queda pendiente en la fila', async () => {
    // Requerido: 0100001 -> 10, 0200002 -> 2.5. Stock: 4 y 100.
    const e = escenarioPicada({ stockComponentes: { '0100001': 4, '0200002': 100 } });
    const r = await e.correr();
    assert.equal(e.csas.length, 1);
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 4, '0200002': 2.5 });
    const fila = e.filas()[0];
    assert.equal(fila.status, 'OK');
    const l1 = fila.lineas.find((l) => l.item === '100001');
    assert.deepEqual([l1.requerida, l1.enviada, l1.pendiente], [10, 4, 6]);
    assert.equal(fila.pendiente_total, 6);
    assert.deepEqual(r.kits.pendientes.map((p) => [p.item, p.kit, p.pendiente]), [['100001', '18044', 6]]);
});

test('el pendiente por stock NO pone el job en rojo', async () => {
    const e = escenarioPicada({ stockComponentes: { '0100001': 4, '0200002': 100 } });
    const r = await e.correr();
    assert.equal(r.fallosKits, 0);
    assert.equal(r.fail, 0);
    assert.equal(r.kits.pendientes.length, 1);
});

test('componente SIN fila de inventario es stock desconocido: no se topa y se reporta aparte', async () => {
    const e = escenarioPicada({ stockComponentes: { '0200002': 100 } });
    const r = await e.correr();
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 10, '0200002': 2.5 });
    assert.equal(e.filas()[0].status, 'OK');
    assert.equal(r.fallosKits, 0);
    assert.equal(r.kits.pendientes.length, 0);
    assert.deepEqual(r.kits.sinFilaInventario.map((x) => x.item), ['0100001'.replace(/^0+/, '')]);
    assert.equal(e.filas()[0].lineas.find((l) => l.item === '100001').stockDesconocido, true);
});

test('stock desconocido (pagina faltante): Siesa rechaza por faltante y la red de seguridad reduce, sin SIN_STOCK final', async () => {
    const e = escenarioPicada({ stockComponentes: { '0200002': 100 } });
    e.respuestasCsa.push(faltante('0100001', 7));
    const r = await e.correr();
    assert.deepEqual(cantidades(e.csas[1]), { '0100001': 3, '0200002': 2.5 });
    assert.equal(e.filas()[0].status, 'OK');
    assert.deepEqual(r.kits.pendientes.map((p) => [p.item, p.pendiente]), [['100001', 7]]);
    assert.equal(r.fallosKits, 0);
});

test('todos los componentes en 0 o negativo: no se envia CSA, la fila queda SIN_STOCK y no hay rojo', async () => {
    const e = escenarioPicada({ stockComponentes: { '0100001': 0, '0200002': -3 } });
    const r = await e.correr();
    assert.equal(e.ajustes.length, 1);   // la entrada del kit si sale
    assert.equal(e.csas.length, 0);
    const fila = e.filas()[0];
    assert.equal(fila.status, 'SIN_STOCK');
    assert.equal(fila.entrada_ok, true);
    assert.equal(fila.pendiente_total, 12.5);
    assert.equal(r.fallosKits, 0);
    assert.equal(r.kits.salidas.sinStock, 1);
    assert.equal(r.kits.pendientes.length, 2);
    // Una segunda corrida no reintenta ni reporta como pendiente vencido
    const r2 = await e.correr();
    assert.equal(e.csas.length, 0);
    assert.equal(r2.fallosKits, 0);
});

test('varias filas de inventario con disponibles distintos: se usa el minimo', async () => {
    const e = escenarioPicada({ stockComponentes: { '0200002': 100 }, inventario: [filaInv('18044', -5)] });
    e.inventario.push(filaInv('0100001', 7), filaInv('0100001', 3));
    await e.correr();
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 3, '0200002': 2.5 });
});

test('safety net: si Siesa rechaza por faltante se resta y se reintenta; el extra queda pendiente', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 4));
    const r = await e.correr();
    assert.equal(e.csas.length, 2);
    assert.deepEqual(cantidades(e.csas[0]), { '0100001': 10, '0200002': 2.5 });
    assert.deepEqual(cantidades(e.csas[1]), { '0100001': 6, '0200002': 2.5 });
    const fila = e.filas()[0];
    assert.equal(fila.status, 'OK');
    const l1 = fila.lineas.find((l) => l.item === '100001');
    assert.deepEqual([l1.requerida, l1.enviada, l1.pendiente], [10, 6, 4]);
    assert.equal(fila.pendiente_total, 4);
    assert.deepEqual(fila.payload.Movimientos.map((m) => Number(m.CANTIDAD)), [6, 2.5]);
    assert.equal(r.fallosKits, 0);
    assert.deepEqual(r.kits.pendientes.map((p) => [p.item, p.pendiente]), [['100001', 4]]);
});

test('safety net: una linea que llega a 0 se quita y las demas se reenvian', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 10));
    const r = await e.correr();
    assert.equal(e.csas.length, 2);
    assert.deepEqual(cantidades(e.csas[1]), { '0200002': 2.5 });
    assert.equal(e.csas[1].Movimientos[0].NRO_REGISTRO, '1');
    assert.equal(r.fallosKits, 0);
    assert.equal(e.filas()[0].pendiente_total, 10);
});

test('safety net: si todas las lineas quedan en 0 la fila pasa a SIN_STOCK (sin rojo)', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 10), faltante('0200002', 2.5));
    const r = await e.correr();
    assert.equal(e.csas.length, 2);
    assert.equal(e.filas()[0].status, 'SIN_STOCK');
    assert.equal(r.kits.salidas.sinStock, 1);
    assert.equal(r.kits.salidas.error, 0);
    assert.equal(r.fallosKits, 0);
    assert.equal(r.kits.pendientes.length, 2);
});

test('un rechazo que no es faltante de inventario sigue siendo ERROR (rojo)', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(rechazoDefinitivo);
    const r = await e.correr();
    assert.equal(e.csas.length, 1);
    assert.equal(e.filas()[0].status, 'ERROR');
    assert.ok(r.fallosKits > 0);
});

test('W3: antes de cada reintento se guarda el payload reducido y el AMBIGUO final conserva lo realmente enviado', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 4), resultadoAmbiguo);
    const guardadas = [];
    const deps = e.deps();
    const guardar = deps.kits.guardarSalida;
    deps.kits.guardarSalida = async (f) => { guardadas.push(clonar(f)); return guardar(f); };
    const r = await ajustarCostos({ fecha: FECHA }, deps);
    const sendingReducido = guardadas.filter((f) => f.status === 'SENDING' && f.tipo_dto === 'CSA' && f.entrada_ok)
        .map((f) => f.payload.Movimientos.map((m) => Number(m.CANTIDAD)));
    assert.deepEqual(sendingReducido, [[10, 2.5], [6, 2.5]]);   // el 2.o SENDING se guarda ANTES del reintento
    const fila = e.filas()[0];
    assert.equal(fila.status, 'AMBIGUO');
    assert.deepEqual(fila.payload.Movimientos.map((m) => Number(m.CANTIDAD)), [6, 2.5]);
    assert.equal(fila.lineas.find((l) => l.item === '100001').enviada, 6);
    assert.ok(r.fallosKits > 0);
});

test('W3: si no se puede guardar el payload reducido NO se reintenta el POST', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 4));
    let n = 0;
    e.fallaGuardado = (f) => f.tipo_dto === 'CSA' && f.status === 'SENDING' && ++n >= 2;
    const r = await e.correr();
    assert.equal(e.csas.length, 1);
    assert.ok(r.fallosKits > 0);
});

test('W4: SIN_STOCK por faltante con fallo al guardar igual reporta el error de guardado (rojo) y aborta', async () => {
    const e = escenarioPicada();
    e.respuestasCsa.push(faltante('0100001', 10), faltante('0200002', 2.5));
    e.fallaGuardado = (f) => f.status === 'SIN_STOCK';
    const r = await e.correr();
    assert.ok(r.kits.erroresGuardado.length > 0);
    assert.ok(r.fallosKits > 0);
});

test('una fila SIN_STOCK nunca se reintenta, ni al dia siguiente', async () => {
    const e = escenarioPicada({ stockComponentes: { '0100001': 0, '0200002': 0 } });
    await e.correr();
    assert.equal(e.filas()[0].status, 'SIN_STOCK');
    const r2 = await e.correr({ fecha: '2026-12-23' });
    assert.equal(e.csas.length, 0);
    assert.equal(r2.fallosKits, 0);
    assert.equal(e.filas()[0].status, 'SIN_STOCK');
});
