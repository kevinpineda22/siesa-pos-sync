// Pure planner tests: no I/O, no env, no network.
const test = require('node:test');
const assert = require('node:assert');
const {
    ITEM_MADURO, ITEM_VERDE, normalizarItem, formatDecimal, parsearBodegasExcluidas, resolverCorrida, notaDocumento,
    DOC_ENTRADA, planificarFruver, planificarReanudacionFruver
} = require('../transformacionFruverPlan');

const FECHA = '2026-12-21';
const base = { fecha: FECHA, corrida: '1540', entorno: 'PROD' };
const fila = (co, bodega, item, disponible, costo = 5000, um = 'KL') => ({ co, bodega, item, disponible, costo, um });
const plan = (inventario, extra = {}) => planificarFruver({ ...base, inventario, ...extra });

test('normalizarItem handles numbers, strings and zero padded codes; rejects garbage', () => {
    assert.strictEqual(normalizarItem(189646), ITEM_MADURO);
    assert.strictEqual(normalizarItem('189646'), ITEM_MADURO);
    assert.strictEqual(normalizarItem('0189646'), ITEM_MADURO);
    assert.strictEqual(normalizarItem(' 0179773 '), ITEM_VERDE);
    assert.ok(Number.isNaN(normalizarItem('ABC')));
    assert.ok(Number.isNaN(normalizarItem(null)));
});

test('formatDecimal pads to 20 chars with 4 decimals', () => {
    assert.strictEqual(formatDecimal(12.5), '000000000000012.5000');
    assert.strictEqual(formatDecimal(null), '000000000000000.0000');
});

test('negative maduro -> one CEI (maduro, verde cost) and one CSA (verde) with the same quantity', () => {
    const r = plan([fila('001', 'B1', '0189646', -12.5, 9999), fila('001', 'B1', 179773, 40, 4321.5)]);
    assert.strictEqual(r.documentos.length, 2);
    const [cei, csa] = r.documentos;
    assert.strictEqual(cei.tipo_dto, 'CEI');
    assert.strictEqual(csa.tipo_dto, 'CSA');
    assert.strictEqual(cei.corrida, '1540');
    const mc = cei.payload.Movimientos[0];
    const ms = csa.payload.Movimientos[0];
    assert.strictEqual(mc.ITEM, '0189646');
    assert.strictEqual(ms.ITEM, '0179773');
    assert.strictEqual(mc.CANTIDAD, '000000000000012.5000');
    assert.strictEqual(ms.CANTIDAD, mc.CANTIDAD);
    assert.strictEqual(mc.COSTO_PROMEDIO_UNITARIO, '000000000004321.5000'); // verde cost, not maduro cost
    assert.strictEqual(ms.COSTO_PROMEDIO_UNITARIO, '000000000004321.5000');
    assert.strictEqual(mc.UNIDAD_MEDIDA, 'KL');
    assert.strictEqual(mc.UNIDAD_NEGOCIO, '002');
    assert.strictEqual(mc.BODEGA, 'B1');
    assert.strictEqual(mc.CENTRO_OPERA_MOVIMIENTO, '001');
    assert.strictEqual(cei.payload.Documentos[0].TIPO_DTO, 'CEI');
    assert.strictEqual(cei.payload.Documentos[0].CLASE_DTO, DOC_ENTRADA.claseDto);
    assert.strictEqual(cei.payload.Documentos[0]['FECHA_DOCUMENTO=8 (AAAAMMDD)'], '20261221');
    assert.match(cei.payload.Documentos[0].NOTA, /Transformacion fruver platano negativo/);
    assert.strictEqual(csa.payload.Documentos[0].CONCEPTO, '602');
});

test('quantity is rounded UP to 4 decimals (never leaves a residual negative); not capped by verde stock', () => {
    const r = plan([fila('001', 'B1', 189646, -3.00001), fila('001', 'B1', 179773, 0.5, 100)]);
    assert.strictEqual(r.documentos[0].payload.Movimientos[0].CANTIDAD, '000000000000003.0001');
    assert.strictEqual(r.documentos[1].payload.Movimientos[0].CANTIDAD, '000000000000003.0001'); // verde has only 0.5
});

test('non-negative maduro (zero or positive) is ignored', () => {
    const r = plan([fila('001', 'B1', 189646, 0), fila('001', 'B2', 189646, 4), fila('001', 'B1', 179773, 5)]);
    assert.strictEqual(r.documentos.length, 0);
    assert.strictEqual(r.omitidos.length, 0);
});

test('bodega PV009 is excluded by default (case insensitive) and the list is configurable', () => {
    const inv = [fila('009', 'pv009', 189646, -2), fila('009', 'pv009', 179773, 9, 10), fila('010', 'PV010', 189646, -2), fila('010', 'PV010', 179773, 9, 10)];
    const r = plan(inv);
    assert.deepStrictEqual(r.documentos.map(d => d.bodega), ['PV010', 'PV010']);
    const r2 = plan(inv, { bodegasExcluidas: 'PV010' });
    assert.deepStrictEqual([...new Set(r2.documentos.map(d => d.bodega))], ['pv009']);
    assert.deepStrictEqual([...parsearBodegasExcluidas(undefined)], ['PV009']);
    assert.deepStrictEqual([...parsearBodegasExcluidas('  ')], ['PV009']);
    assert.deepStrictEqual([...parsearBodegasExcluidas('a, b')].sort(), ['A', 'B']);
});

test('verde missing row, missing cost or cost <= 0 -> store skipped and reported, never cost 0', () => {
    const r = plan([
        fila('001', 'SIN_FILA', 189646, -1),
        fila('001', 'COSTO0', 189646, -1), fila('001', 'COSTO0', 179773, 5, 0),
        fila('001', 'COSTONULL', 189646, -1), fila('001', 'COSTONULL', 179773, 5, null),
        fila('001', 'COSTONEG', 189646, -1), fila('001', 'COSTONEG', 179773, 5, -3),
        fila('001', 'OK', 189646, -1), fila('001', 'OK', 179773, 5, 7)
    ]);
    assert.deepStrictEqual(r.documentos.map(d => d.bodega), ['OK', 'OK']);
    const motivos = Object.fromEntries(r.omitidos.map(o => [o.bodega, o.motivo]));
    assert.deepStrictEqual(motivos, { SIN_FILA: 'VERDE_SIN_FILA', COSTO0: 'VERDE_SIN_COSTO', COSTONULL: 'VERDE_SIN_COSTO', COSTONEG: 'VERDE_SIN_COSTO' });
    assert.strictEqual(r.omitidos[0].cantidad, 1);
});

test('UM mismatch or missing UM skips the store', () => {
    const r = plan([
        fila('001', 'A', 189646, -1, 1, 'KL'), fila('001', 'A', 179773, 5, 7, 'UN'),
        fila('001', 'B', 189646, -1, 1, ''), fila('001', 'B', 179773, 5, 7, 'KL')
    ]);
    assert.strictEqual(r.documentos.length, 0);
    assert.deepStrictEqual(r.omitidos.map(o => o.motivo).sort(), ['UM_DISTINTA', 'UM_FALTANTE']);
});

test('conflicting duplicate inventory rows skip the store; identical duplicates collapse', () => {
    const r = plan([
        fila('001', 'A', 189646, -1), fila('001', 'A', 189646, -2), fila('001', 'A', 179773, 5, 7),
        fila('001', 'B', 189646, -1), fila('001', 'B', 189646, -1), fila('001', 'B', 179773, 5, 7)
    ]);
    assert.deepStrictEqual(r.documentos.map(d => d.bodega), ['B', 'B']);
    assert.strictEqual(r.omitidos[0].motivo, 'INVENTARIO_DUPLICADO');
});

test('other items and unparseable availability are ignored; CO filter limits the plan', () => {
    const inv = [
        fila('001', 'A', 15207, -9), fila('001', 'A', 189646, 'x'),
        fila('002', 'B', 189646, -1), fila('002', 'B', 179773, 5, 7),
        fila('003', 'C', 189646, -1), fila('003', 'C', 179773, 5, 7)
    ];
    assert.strictEqual(plan(inv).documentos.length, 4);
    assert.deepStrictEqual(plan(inv, { cos: '002' }).documentos.map(d => d.co), ['002', '002']);
});

test('idempotency: same fecha+corrida already planned is not planned again (retry resumes)', () => {
    const inv = [fila('001', 'A', 189646, -1), fila('001', 'A', 179773, 5, 7)];
    const previos = [{ fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: 'CEI', status: 'OK' }];
    const r = plan(inv, { previos });
    assert.strictEqual(r.documentos.length, 0);
    assert.strictEqual(r.ignorados.length, 1);
});

test('a later corrida DOES plan a store that went negative again after an OK run of the earlier slot', () => {
    const inv = [fila('001', 'A', 189646, -3), fila('001', 'A', 179773, 5, 7)];
    const previos = [
        { fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: 'CEI', status: 'OK' },
        { fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: 'CSA', status: 'OK' }
    ];
    const r = plan(inv, { previos, corrida: '2200' });
    assert.strictEqual(r.documentos.length, 2);
    assert.strictEqual(r.documentos[0].corrida, '2200');
});

test('a possibly-posted (SENDING/AMBIGUO) document of the same day blocks the store in a later corrida', () => {
    const inv = [fila('001', 'A', 189646, -3), fila('001', 'A', 179773, 5, 7)];
    const previos = [{ fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: 'CEI', status: 'AMBIGUO' }];
    const r = plan(inv, { previos, corrida: '2200' });
    assert.strictEqual(r.documentos.length, 0);
    assert.strictEqual(r.omitidos[0].motivo, 'BLOQUEADO_PREVIO');
});

test('unit of business is configurable; note keeps the phrase and a bounded length', () => {
    const r = plan([fila('001', 'A', 189646, -1), fila('001', 'A', 179773, 5, 7)], { unidadNegocio: '005' });
    assert.strictEqual(r.documentos[0].payload.Movimientos[0].UNIDAD_NEGOCIO, '005');
    const nota = notaDocumento(DOC_ENTRADA, FECHA, '001', 'A'.repeat(200));
    assert.ok(nota.length <= 100);
    assert.match(nota, /^Transformacion fruver platano negativo/);
});

test('planner requires fecha, corrida and entorno', () => {
    assert.throws(() => planificarFruver({ inventario: [] }), /requires/);
});

test('resolverCorrida: explicit wins, else derived from the Bogota clock, invalid labels rejected', () => {
    assert.strictEqual(resolverCorrida({ explicita: 'M1', minutosBogota: 0 }), 'M1');
    assert.strictEqual(resolverCorrida({ minutosBogota: 15 * 60 + 40 }), '1540');
    assert.strictEqual(resolverCorrida({ minutosBogota: 17 * 60 + 59 }), '1540');
    assert.strictEqual(resolverCorrida({ minutosBogota: 22 * 60 }), '2200');
    assert.strictEqual(resolverCorrida({ explicita: '  ', minutosBogota: 22 * 60 }), '2200');
    assert.strictEqual(resolverCorrida({ manual: true, minutosBogota: 16 * 60 + 12 }), 'M1612');
    assert.strictEqual(resolverCorrida({ manual: true, minutosBogota: 5 }), 'M0005');
    assert.strictEqual(resolverCorrida({ explicita: '2200', manual: true, minutosBogota: 5 }), '2200');
    assert.throws(() => resolverCorrida({ explicita: 'a-b' }), /Invalid run slot/);
    assert.throws(() => resolverCorrida({}), /Cannot derive/);
});

test('resume: SENDING -> AMBIGUO; stale pending plan of another corrida -> CANCELADO; same corrida untouched', () => {
    const d = (corrida, tipo, status, extra = {}) => ({ fecha: FECHA, corrida, co: '001', bodega: 'A', tipo_dto: tipo, status, intentos: 0, ...extra });
    const r = planificarReanudacionFruver({
        docs: [
            d('1540', 'CEI', 'ERROR', { intentos: 1 }), d('1540', 'CSA', 'PLANNED'),
            d('2200', 'CEI', 'PLANNED'), d('2200', 'CSA', 'PLANNED'),
            { ...d('1540', 'CEI', 'SENDING'), bodega: 'B' }
        ],
        fecha: FECHA, corrida: '2200'
    });
    const st = (c, t, b = 'A') => r.docs.find(x => x.corrida === c && x.tipo_dto === t && x.bodega === b).status;
    assert.strictEqual(st('1540', 'CEI'), 'CANCELADO');
    assert.strictEqual(st('1540', 'CSA'), 'CANCELADO');
    assert.strictEqual(st('2200', 'CEI'), 'PLANNED');
    assert.strictEqual(st('2200', 'CSA'), 'PLANNED');
    assert.strictEqual(st('1540', 'CEI', 'B'), 'AMBIGUO');
    assert.strictEqual(r.ambiguos.length, 1);
    assert.strictEqual(r.cancelados.length, 2);
});

test('resume: earlier-slot CSA pending after CEI OK stays enviable (same day); prior-day one is reported', () => {
    const d = (fecha, tipo, status) => ({ fecha, corrida: '1540', co: '001', bodega: 'A', tipo_dto: tipo, status, intentos: 1 });
    const mismoDia = planificarReanudacionFruver({ docs: [d(FECHA, 'CEI', 'OK'), d(FECHA, 'CSA', 'ERROR')], fecha: FECHA, corrida: '2200' });
    assert.strictEqual(mismoDia.docs.find(x => x.tipo_dto === 'CSA').status, 'ERROR');
    assert.strictEqual(mismoDia.pendientes.length, 0);
    const previo = planificarReanudacionFruver({ docs: [d('2026-12-20', 'CEI', 'OK'), d('2026-12-20', 'CSA', 'ERROR')], fecha: FECHA, corrida: '1540' });
    assert.strictEqual(previo.pendientes.length, 1);
});
