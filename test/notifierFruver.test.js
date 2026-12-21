// NOTE: requires ../notifier (dotenv + SMTP transport at load, no network). Same pattern as notifierNegativos.test.js.
const test = require('node:test');
const assert = require('node:assert');
const notifier = require('../notifier');

const base = {
    fecha: '2026-12-21', corrida: '2200', entorno: 'PROD', modo: 'PLANIFICAR', tiendas: 0, documentos: 1, fallos: 0, abortada: false,
    detalle: [], alertas: { reenviosOtraCorrida: [], omitidos: [], ambiguos: [] }
};

test('fruver email: clean run has no alerts', () => {
    const m = notifier.buildTransformacionFruverEmail(base);
    assert.strictEqual(m.nAlertas, 0);
    assert.match(m.subject, /\[OK\]/);
});

test('fruver email: resent CSA of a previous slot shows origin slot, store and quantity', () => {
    const m = notifier.buildTransformacionFruverEmail({
        ...base,
        alertas: { ...base.alertas, reenviosOtraCorrida: [{ fecha: '2026-12-21', corrida: '1540', corridaActual: '2200', co: '001', bodega: 'A', tipo_dto: 'CSA', cantidad: 4, resultado: 'OK' }] }
    });
    assert.strictEqual(m.nAlertas, 1);
    assert.match(m.html, /CSA de corrida previa reenviada/);
    assert.match(m.html, /corrida de origen 1540/);
    assert.match(m.html, /cantidad 4/);
});

test('fruver email: skipped store reason is listed', () => {
    const m = notifier.buildTransformacionFruverEmail({
        ...base, alertas: { ...base.alertas, omitidos: [{ co: '001', bodega: 'A', motivo: 'VERDE_SIN_COSTO', cantidad: 2, detalle: 'x' }] }
    });
    assert.match(m.html, /VERDE_SIN_COSTO/);
});
