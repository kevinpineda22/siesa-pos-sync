const test = require('node:test');
const assert = require('node:assert/strict');
const {
    ventanaJornada, jornadaCerrada, extraerAjustes, resumir, buildCpeConsolidadoEmail,
} = require('../cpeConsolidado');

test('ventanaJornada covers 06:00 to 06:00 Bogota (11:00 UTC)', () => {
    assert.deepEqual(ventanaJornada('2026-12-03'), {
        desde: '2026-12-03T11:00:00.000Z',
        hasta: '2026-12-04T11:00:00.000Z',
    });
});

test('ventanaJornada rejects malformed dates', () => {
    assert.throws(() => ventanaJornada('03/12/2026'));
    assert.throws(() => ventanaJornada(''));
});

test('jornadaCerrada returns yesterday from 06:00 Bogota, the day before before 06:00', () => {
    assert.equal(jornadaCerrada(new Date('2026-12-04T11:05:00Z')), '2026-12-03'); // 06:05 Bogota
    assert.equal(jornadaCerrada(new Date('2026-12-04T10:59:00Z')), '2026-12-02'); // 05:59 Bogota
    assert.equal(jornadaCerrada(new Date('2026-12-05T04:30:00Z')), '2026-12-03'); // 23:30 Bogota on the 4th
});

const ventana = ventanaJornada('2026-12-03');
const facturas = [
    {
        tipo: 'CNZ', consec: '200', co: '002 ', caja: 'Z01', fecha_factura: '2026-12-03', estado: 'OK',
        cpe_items: [
            { item: '15197', bodega: '00201', cantidad: 2, un: '001', costo: 1000, inyectado_en: '2026-12-04T03:30:00.000Z' }, // in (22:30 on the 3rd)
            { item: '15198', bodega: '00201', cantidad: 1, un: '001', costo: 500, inyectado_en: '2026-12-02T03:30:00.000Z' },  // previous jornada
            { item: '15199', bodega: '00201', cantidad: 9, un: '001', costo: 9 },                                              // legacy, no timestamp
        ],
    },
    {
        tipo: 'CNZ', consec: '10', co: '001', caja: 'Z02', fecha_factura: '2026-12-03', estado: 'FALLO',
        cpe_items: [
            { item: '100', bodega: '00101', cantidad: 1.5, un: '001', costo: 2000, inyectado_en: '2026-12-04T05:10:00.000Z' }, // in (00:10 on the 4th)
            { item: '101', bodega: '00101', cantidad: 1, un: '001', costo: 1, inyectado_en: '2026-12-04T11:00:00.000Z' },      // exactly at hasta → out
        ],
    },
    { tipo: 'CNZ', consec: '11', co: '001', caja: 'Z02', cpe_items: null },
];

test('extraerAjustes keeps only items injected inside the window, sorted by CO', () => {
    const filas = extraerAjustes(facturas, ventana);
    assert.deepEqual(filas.map((f) => f.item), ['100', '15197']);
    assert.equal(filas[0].co, '001');
    assert.equal(filas[1].co, '002'); // trimmed
    assert.equal(filas[0].total, 3000);
});

test('resumir totals overall and per CO', () => {
    const r = resumir(extraerAjustes(facturas, ventana));
    assert.equal(r.ajustes, 2);
    assert.equal(r.facturas, 2);
    assert.equal(r.valor, 5000);
    assert.deepEqual(r.porCo.map((c) => [c.co, c.ajustes]), [['001', 1], ['002', 1]]);
});

test('buildCpeConsolidadoEmail lists every adjustment and escapes HTML', () => {
    const filas = extraerAjustes(facturas, ventana);
    filas[0].item = '<b>x</b>';
    const { subject, html } = buildCpeConsolidadoEmail({ fecha: '2026-12-03', ...ventana, filas });
    assert.match(subject, /2026-12-03 \(2 ajuste\(s\), 2 factura\(s\)\)/);
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
    assert.ok(html.includes('15197'));
});

test('buildCpeConsolidadoEmail says so when there are no adjustments', () => {
    const { subject, html } = buildCpeConsolidadoEmail({ fecha: '2026-12-03', ...ventana, filas: [] });
    assert.match(subject, /sin ajustes/);
    assert.ok(html.includes('No hubo ajustes'));
});
