// Pruebas puras del planificador de salidas de componentes de kits (sin red, sin Supabase, sin Siesa).
const test = require('node:test');
const assert = require('node:assert');
const {
    normalizarKits, clasificarKitsEntrada, calcularLineasSalida, construirFilaSalida,
    planificarSalidasKits, planificarReanudacionKits, unidadesComponente, notaSalida
} = require('../costos-acumulacion/kitsPlan');

const FECHA = '2026-12-22';

const kitFila = (id, codigo, extra = {}) => ({ id, codigo_item: codigo, descripcion: `KIT ${codigo}`, activo: true, costo_inicial: null, ...extra });
const comp = (kitId, codigo, um, base, requerida, orden = 1, extra = {}) => ({
    kit_id: kitId, codigo_item: codigo, descripcion: `COMP ${codigo}`, unidad_medida: um,
    cantidad_base: base, cantidad_requerida: requerida, orden, ...extra
});

// Picada navideña: chorizo con base 2 UND y requerida 1 -> 2 UND por combo.
function mapaPicada(extraKit = {}) {
    return normalizarKits(
        [kitFila(1, '18044', extraKit)],
        [comp(1, '0100001', 'UND', 2, 1, 1), comp(1, '200002', 'KL', 1, 0.35, 2)]
    );
}

const ajusteKit = (extra = {}) => ({
    item: '0018044', bodega: '00301', co: '003', esKit: true, cantidad: 5,
    unidadNegocio: '003', descripcion: 'COMBO PICADA', ...extra
});
const sinCostoPropio = () => null;

test('formula: Q x cantidad_base x cantidad_requerida (chorizo base 2 -> 2 UND por combo)', () => {
    assert.equal(unidadesComponente(5, 2, 1) / 10000, 10);
    const kit = mapaPicada().get('18044');
    const lineas = calcularLineasSalida([ajusteKit({ cantidad: 5, kit })]);
    const chorizo = lineas.find(l => l.item === '100001');
    const otro = lineas.find(l => l.item === '200002');
    assert.equal(chorizo.cantidad, 10);
    assert.equal(chorizo.um, 'UND');
    assert.equal(otro.cantidad, 1.75);   // 5 x 1 x 0.35
    assert.equal(otro.um, 'KL');
});

test('formula: redondea a 4 decimales y no acumula deriva binaria', () => {
    // 3 x 1 x 0.333333 = 0.999999 -> 1.0000 (4 decimales, half-up)
    assert.equal(unidadesComponente(3, 1, 0.333333), 10000);
    // 0.1 x 3 x 1 no debe dar 0.30000000000000004
    assert.equal(unidadesComponente(0.1, 3, 1), 3000);
});

test('normalizarKits: ignora inactivos, quita ceros y ordena componentes por orden', () => {
    const mapa = normalizarKits(
        [kitFila(1, '0018045', { costo_inicial: '70000' }), kitFila(2, '18046', { activo: false })],
        [comp(1, '5', 'KL', 1, 1, 2), comp(1, '6', 'UND', 1, 1, 1), comp(2, '7', 'UND', 1, 1)]
    );
    assert.deepEqual([...mapa.keys()], ['18045']);
    const kit = mapa.get('18045');
    assert.equal(kit.costoInicial, 70000);
    assert.deepEqual(kit.componentes.map(c => c.item), ['6', '5']);
    assert.deepEqual(kit.problemas, []);
});

test('normalizarKits: unidad de medida o cantidades invalidas dejan el kit con problemas', () => {
    const mapa = normalizarKits(
        [kitFila(1, '18044'), kitFila(2, '18045'), kitFila(3, '18046')],
        [comp(1, '1', 'LT', 1, 1), comp(2, '2', 'UND', 0, 1), comp(3, '3', 'UND', 1, 1)]
    );
    assert.equal(mapa.get('18044').problemas.length, 1);
    assert.equal(mapa.get('18045').problemas.length, 1);
    assert.equal(mapa.get('18046').problemas.length, 0);
});

test('costo del kit: propio > costo inicial > omitido (nunca fallback ni otras sedes)', () => {
    const kits = normalizarKits(
        [kitFila(1, '18044', { costo_inicial: 70000 }), kitFila(2, '18045')],
        [comp(1, '1', 'UND', 1, 1), comp(2, '2', 'UND', 1, 1)]
    );
    const propio = clasificarKitsEntrada(
        [ajusteKit({ item: '18044' })], kits, () => ({ costo: 65500, origen: 'su propio centro (instalación 003)' })
    );
    assert.equal(propio.definidos.length, 1);
    assert.equal(propio.definidos[0].costo, 65500);

    const inicial = clasificarKitsEntrada([ajusteKit({ item: '18044' })], kits, sinCostoPropio);
    assert.equal(inicial.definidos[0].costo, 70000);
    assert.match(inicial.definidos[0].origenCosto, /costo inicial/);

    const ninguno = clasificarKitsEntrada([ajusteKit({ item: '18045' })], kits, sinCostoPropio);
    assert.equal(ninguno.definidos.length, 0);
    assert.equal(ninguno.omitidos.length, 1);
    assert.match(ninguno.omitidos[0].razon, /sin costo promedio propio ni costo inicial/);
});

test('kit definido con definicion invalida se omite y se reporta', () => {
    const kits = normalizarKits([kitFila(1, '18044', { costo_inicial: 1000 })], [comp(1, '1', 'LT', 1, 1)]);
    const r = clasificarKitsEntrada([ajusteKit({ item: '18044' })], kits, sinCostoPropio);
    assert.equal(r.definidos.length, 0);
    assert.match(r.omitidos[0].razon, /definición del kit inválida/);
});

test('kits no definidos y no-kits pasan sin cambios (comportamiento anterior)', () => {
    const kits = mapaPicada();
    const noDefinido = ajusteKit({ item: '999' });
    const normal = { item: '77', bodega: '00301', co: '003', esKit: false, cantidad: 1 };
    const r = clasificarKitsEntrada([noDefinido, normal], kits, sinCostoPropio);
    assert.equal(r.definidos.length, 0);
    assert.equal(r.omitidos.length, 0);
    assert.deepEqual(r.resto, [noDefinido, normal]);
    assert.deepEqual(r.sinDefinir, [noDefinido]);
    assert.equal(noDefinido.costo, undefined);
});

test('un solo CSA por (CO, bodega): payload con la forma del conector de transformaciones', () => {
    const kit = mapaPicada().get('18044');
    const { filas } = planificarSalidasKits({
        ajustesKit: [ajusteKit({ kit, cantidad: 5 })], fecha: FECHA, entorno: 'PROD', costoComponente: () => 0
    });
    assert.equal(filas.length, 1);
    const f = filas[0];
    assert.equal(f.tipo_dto, 'CSA');
    assert.equal(f.status, 'PLANNED');
    assert.equal(f.entrada_ok, false);
    assert.equal(f.ronda, 1);
    assert.equal(f.co, '003');
    const doc = f.payload.Documentos[0];
    assert.equal(doc.TIPO_DTO, 'CSA');
    assert.equal(doc.CLASE_DTO, '62');
    assert.equal(doc.CONCEPTO, '602');
    assert.equal(doc['FECHA_DOCUMENTO=8 (AAAAMMDD)'], '20261222');
    assert.equal(doc.NOTA, 'Salida componentes kit 2026-12-22 BOD 00301');
    const movs = f.payload.Movimientos;
    assert.equal(movs.length, 2);
    assert.deepEqual(movs.map(m => m.NRO_REGISTRO), ['1', '2']);
    movs.forEach(m => {
        assert.equal(m.MOTIVO, '10');
        assert.equal(m.CONCEPTO, '602');
        assert.equal(m.BODEGA, '00301');
        assert.equal(m.CENTRO_OPERA_MOVIMIENTO, '003');
        assert.equal(m.UNIDAD_NEGOCIO, '003');
    });
    assert.equal(movs[0].ITEM, '0100001');
    assert.equal(movs[0].UNIDAD_MEDIDA, 'UND');
    assert.equal(movs[0].CANTIDAD, '000000000000010.0000');
    assert.equal(movs[1].UNIDAD_MEDIDA, 'KL');
    assert.equal(movs[1].CANTIDAD, '000000000000001.7500');
});

test('varios kits de la misma bodega comparten componente: una sola linea sumada', () => {
    const kits = normalizarKits(
        [kitFila(1, '18044'), kitFila(2, '18045')],
        [comp(1, '100', 'UND', 2, 1), comp(2, '100', 'UND', 1, 3)]
    );
    const { filas } = planificarSalidasKits({
        ajustesKit: [ajusteKit({ item: '18044', kit: kits.get('18044'), cantidad: 4 }), ajusteKit({ item: '18045', kit: kits.get('18045'), cantidad: 2 })],
        fecha: FECHA, entorno: 'PROD'
    });
    assert.equal(filas.length, 1);
    assert.equal(filas[0].lineas.length, 1);
    assert.equal(filas[0].lineas[0].cantidad, 14);   // 4x2x1 + 2x1x3
    assert.equal(filas[0].lineas[0].kits.length, 2);
});

test('cada componente lleva la unidad de negocio de su kit', () => {
    const kits = normalizarKits(
        [kitFila(1, '18044'), kitFila(2, '18045')],
        [comp(1, '100', 'UND', 1, 1), comp(2, '200', 'KL', 1, 1)]
    );
    const { filas } = planificarSalidasKits({
        ajustesKit: [ajusteKit({ item: '18044', kit: kits.get('18044'), unidadNegocio: '003' }), ajusteKit({ item: '18045', kit: kits.get('18045'), unidadNegocio: '002' })],
        fecha: FECHA, entorno: 'PROD'
    });
    assert.deepEqual(filas[0].payload.Movimientos.map(m => m.UNIDAD_NEGOCIO), ['003', '002']);
});

test('costo de la linea: el costo del componente; 0 cuando no hay', () => {
    const kit = mapaPicada().get('18044');
    const fila = construirFilaSalida({
        entorno: 'PROD', fecha: FECHA, co: '3', bodega: '00301', ajustesKit: [ajusteKit({ kit })],
        costoComponente: (item) => (item === '100001' ? 8200.5 : 0)
    });
    assert.equal(fila.co, '003');
    assert.equal(fila.payload.Movimientos[0].COSTO_PROMEDIO_UNITARIO, '000000000008200.5000');
    assert.equal(fila.payload.Movimientos[1].COSTO_PROMEDIO_UNITARIO, '000000000000000.0000');
});

test('ronda: la segunda salida del mismo dia/CO/bodega usa ronda + 1 y la nota la marca', () => {
    const kit = mapaPicada().get('18044');
    const previos = [{ fecha: FECHA, co: '003', bodega: '00301', ronda: 1, status: 'OK' }, { fecha: '2026-12-21', co: '003', bodega: '00301', ronda: 5 }];
    const { filas } = planificarSalidasKits({ ajustesKit: [ajusteKit({ kit })], fecha: FECHA, entorno: 'PROD', previos });
    assert.equal(filas[0].ronda, 2);
    assert.match(filas[0].payload.Documentos[0].NOTA, / \(2\)$/);
    assert.ok(notaSalida(FECHA, 'B'.repeat(200), 1).length <= 100);
});

test('kit sin componentes: no genera fila (solo entrada)', () => {
    const kits = normalizarKits([kitFila(1, '18044')], []);
    const r = planificarSalidasKits({ ajustesKit: [ajusteKit({ kit: kits.get('18044') })], fecha: FECHA, entorno: 'PROD' });
    assert.equal(r.filas.length, 0);
    assert.equal(r.sinLineas.length, 1);
});

// ── Reanudacion ─────────────────────────────────────────────────────────────
const doc = (extra) => ({ fecha: FECHA, ronda: 1, co: '003', bodega: '00301', tipo_dto: 'CSA', status: 'PLANNED', entrada_ok: true, intentos: 0, ...extra });

test('reanudacion: PLANNED/ERROR con entrada confirmada del dia son enviables (no se replanifican)', () => {
    const r = planificarReanudacionKits({ docs: [doc({ status: 'ERROR' }), doc({ ronda: 2, status: 'PLANNED' }), doc({ ronda: 3, status: 'OK' })], fecha: FECHA });
    assert.deepEqual(r.enviables.map(d => d.ronda), [1, 2]);
    assert.equal(r.cambios.length, 0);
});

test('reanudacion: SENDING huerfano pasa a AMBIGUO y no es enviable', () => {
    const r = planificarReanudacionKits({ docs: [doc({ status: 'SENDING' })], fecha: FECHA });
    assert.equal(r.docs[0].status, 'AMBIGUO');
    assert.equal(r.enviables.length, 0);
    assert.equal(r.ambiguos.length, 1);
    assert.equal(r.cambios.length, 1);
});

test('reanudacion: PLANNED sin entrada confirmada pasa a AMBIGUO (no se asume nada)', () => {
    const r = planificarReanudacionKits({ docs: [doc({ entrada_ok: false })], fecha: FECHA });
    assert.equal(r.docs[0].status, 'AMBIGUO');
    assert.match(r.docs[0].error, /sin entrada del kit confirmada/);
    assert.equal(r.enviables.length, 0);
});

test('reanudacion: AMBIGUO nunca es enviable y se reporta en cada corrida, sea de hoy, de un dia previo o viejo', () => {
    const r = planificarReanudacionKits({
        docs: [
            doc({ status: 'AMBIGUO', error: 'AMBIGUO: x' }),
            doc({ fecha: '2026-12-21', status: 'AMBIGUO', error: 'AMBIGUO: y' }),
            doc({ fecha: '2026-12-01', status: 'AMBIGUO', error: 'AMBIGUO: z' })
        ], fecha: FECHA, desde: '2026-12-19'
    });
    assert.equal(r.enviables.length, 0);
    assert.deepEqual(r.ambiguos.map(a => a.fecha).sort(), ['2026-12-01', '2026-12-21', FECHA]);
});

test('reanudacion: ERROR confirmado de un dia previo dentro de la ventana se reintenta; fuera de la ventana queda vencido', () => {
    const r = planificarReanudacionKits({
        docs: [doc({ fecha: '2026-12-21', status: 'ERROR' }), doc({ fecha: '2026-12-10', status: 'ERROR' })],
        fecha: FECHA, desde: '2026-12-19'
    });
    assert.deepEqual(r.enviables.map(d => d.fecha), ['2026-12-21']);
    assert.equal(r.vencidas.length, 1);
    assert.equal(r.vencidas[0].fecha, '2026-12-10');
});

// ── Tope por stock ────────────────────────────────────────────────────────────

test('calcularLineasSalida: topa por stock, reparte el stock entre lineas del mismo item y calcula pendiente', () => {
    const { calcularLineasSalida, repartirPendiente } = require('../costos-acumulacion/kitsPlan');
    const comp = { item: '100', um: 'UND', cantidadBase: 1, cantidadRequerida: 1 };
    const kit = (id, q, un) => ({ co: '003', bodega: 'B', item: id, cantidad: q, unidadNegocio: un, kit: { componentes: [comp] } });
    const lineas = calcularLineasSalida([kit('1', 5, '01'), kit('2', 3, '02')], () => 0, () => 6);
    assert.deepEqual(lineas.map((l) => [l.requerida, l.enviada, l.pendiente, l.estado]), [[5, 5, 0, 'ACTIVA'], [3, 1, 2, 'ACTIVA']]);
    const sin = calcularLineasSalida([kit('1', 5, '01')], () => 0, () => -2);
    assert.deepEqual([sin[0].enviada, sin[0].pendiente, sin[0].estado], [0, 5, 'SIN_STOCK']);
    // Sin funcion de stock: sin tope (compatibilidad)
    assert.equal(calcularLineasSalida([kit('1', 5, '01')])[0].enviada, 5);
    // Reparto del pendiente proporcional con resto en el ultimo kit
    const rep = repartirPendiente({ pendiente: 1, kits: [{ kit: 'A', aporte: 1 }, { kit: 'B', aporte: 1 }, { kit: 'C', aporte: 1 }] });
    assert.equal(rep.reduce((a, x) => a + x.pendiente, 0), 1);
});

test('construirFilaSalida: sin ninguna linea con stock el payload es null', () => {
    const { construirFilaSalida } = require('../costos-acumulacion/kitsPlan');
    const comp = { item: '100', um: 'UND', cantidadBase: 1, cantidadRequerida: 1 };
    const fila = construirFilaSalida({
        entorno: 'QA', fecha: '2026-12-22', co: '003', bodega: 'B', costoComponente: () => 0, disponibleComponente: () => 0,
        ajustesKit: [{ co: '003', bodega: 'B', item: '1', cantidad: 2, unidadNegocio: '01', kit: { componentes: [comp] } }]
    });
    assert.equal(fila.payload, null);
    assert.equal(fila.pendiente_total, 2);
    assert.equal(fila.lineas_activas, 0);
});

test('reducirPorFaltantes: items con ceros, extension y prefijo mas largo', () => {
    const { reducirPorFaltantes } = require('../costos-acumulacion/kitsPlan');
    const mov = (item, cant) => ({ ITEM: item, CANTIDAD: String(cant).padStart(20, '0'), NRO_REGISTRO: '1' });
    const det = (itemTexto, f, bodega = 'B1') => [{ f_detalle: `Item sin cantidad disponible. Faltante Inv.: ${f}`, f_valor: `Item:${itemTexto}Bodega:${bodega}` }];
    // Con ceros a la izquierda
    let p = { Movimientos: [mov('0001705', 5)] };
    assert.equal(reducirPorFaltantes(p, det('0001705', 2), [], 'B1')[0].nueva, 3);
    // Extension "0001705A-0001705": prefijo
    p = { Movimientos: [mov('0001705', 5)] };
    assert.equal(reducirPorFaltantes(p, det('0001705A-0001705', 1), [], 'B1').length, 1);
    // Prefijo mas largo gana (17 vs 1705)
    p = { Movimientos: [mov('17', 9), mov('1705', 5)] };
    const c = reducirPorFaltantes(p, det('0001705A-0001705', 1), [], 'B1');
    assert.equal(c[0].item, '1705');
    assert.deepEqual(p.Movimientos.map((m) => Number(m.CANTIDAD)), [9, 4]);
    // Exacto gana sobre prefijo
    p = { Movimientos: [mov('17', 9), mov('1705', 5)] };
    assert.equal(reducirPorFaltantes(p, det('17', 1), [], 'B1')[0].item, '17');
    // ITEM repetido: se reduce el de mayor cantidad
    p = { Movimientos: [mov('1705', 2), mov('1705', 8)] };
    reducirPorFaltantes(p, det('1705', 1), [], 'B1');
    assert.deepEqual(p.Movimientos.map((m) => Number(m.CANTIDAD)), [2, 7]);
    // Otra bodega se ignora; sin coincidencia no cambia nada
    p = { Movimientos: [mov('1705', 2)] };
    assert.equal(reducirPorFaltantes(p, det('1705', 1, 'B2'), [], 'B1').length, 0);
    assert.equal(reducirPorFaltantes(p, det('999', 1), [], 'B1').length, 0);
    // Quitar a 0 renumera
    p = { Movimientos: [mov('1', 2), mov('2', 3)] };
    reducirPorFaltantes(p, det('1', 2), [], 'B1');
    assert.deepEqual(p.Movimientos.map((m) => [m.ITEM, m.NRO_REGISTRO]), [['2', '1']]);
});

test('calcularLineasSalida: stock desconocido (null) no topa y se marca', () => {
    const { calcularLineasSalida } = require('../costos-acumulacion/kitsPlan');
    const comp = { item: '100', um: 'UND', cantidadBase: 1, cantidadRequerida: 1 };
    const a = { co: '003', bodega: 'B', item: '1', cantidad: 5, unidadNegocio: '01', kit: { componentes: [comp] } };
    const l = calcularLineasSalida([a], () => 0, () => null)[0];
    assert.deepEqual([l.enviada, l.pendiente, l.estado, l.stockDesconocido], [5, 0, 'ACTIVA', true]);
});

test('planificarSalidasKits: dos CO en la misma bodega comparten el tope de stock', () => {
    const { planificarSalidasKits } = require('../costos-acumulacion/kitsPlan');
    const comp = { item: '100', um: 'UND', cantidadBase: 1, cantidadRequerida: 1 };
    const aj = (co) => ({ co, bodega: 'B', item: '1', cantidad: 4, unidadNegocio: '01', kit: { componentes: [comp] } });
    const { filas } = planificarSalidasKits({ ajustesKit: [aj('003'), aj('004')], fecha: '2026-12-22', entorno: 'QA', disponibleComponente: () => 6 });
    assert.deepEqual(filas.map((f) => f.lineas[0].enviada), [4, 2]);
    assert.deepEqual(filas.map((f) => f.lineas[0].pendiente), [0, 2]);
});

test('planificarReanudacionKits: SIN_STOCK nunca es enviable ni vencida', () => {
    const { planificarReanudacionKits } = require('../costos-acumulacion/kitsPlan');
    const r = planificarReanudacionKits({
        docs: [{ fecha: '2026-12-20', co: '003', bodega: 'B', ronda: 1, status: 'SIN_STOCK', entrada_ok: true }],
        fecha: '2026-12-22', desde: '2026-12-19', ahora: new Date()
    });
    assert.equal(r.enviables.length, 0);
    assert.equal(r.vencidas.length, 0);
    assert.equal(r.ambiguos.length, 0);
});
