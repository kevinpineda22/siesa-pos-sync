const test = require('node:test');
const assert = require('node:assert');
const { esErrorFechaSistema, fechaParaReintento } = require('../fechaSistema');

const ERROR = [{ f_detalle: 'La fecha del documento debe ser igual a la fecha del sistema.' }];
// 2026-12-18 00:01 in Bogota (UTC-5).
const AHORA = new Date('2026-12-18T05:01:00Z');

test('esErrorFechaSistema detects the Siesa system-date error', () => {
    assert.strictEqual(esErrorFechaSistema(ERROR), true);
    assert.strictEqual(esErrorFechaSistema([{ f_detalle: 'Item sin cantidad disponible' }]), false);
    assert.strictEqual(esErrorFechaSistema(null), false);
});

test('fechaParaReintento returns today for a document from yesterday', () => {
    assert.strictEqual(fechaParaReintento(ERROR, '2026-12-17T00:00:00', AHORA), '2026-12-18');
});

test('fechaParaReintento ignores older documents and other errors', () => {
    assert.strictEqual(fechaParaReintento(ERROR, '2026-12-16T00:00:00', AHORA), null);
    assert.strictEqual(fechaParaReintento(ERROR, '2026-12-18T00:00:00', AHORA), null);
    assert.strictEqual(fechaParaReintento([{ f_detalle: 'otro' }], '2026-12-17', AHORA), null);
    assert.strictEqual(fechaParaReintento(ERROR, null, AHORA), null);
});

test('fechaParaReintento uses the Bogota day, not the UTC day', () => {
    // 2026-12-18 23:30 Bogota is already 2026-12-19 in UTC.
    const noche = new Date('2026-12-19T04:30:00Z');
    assert.strictEqual(fechaParaReintento(ERROR, '2026-12-17', noche), '2026-12-18');
});
