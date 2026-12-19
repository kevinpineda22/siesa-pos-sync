const test = require('node:test');
const assert = require('node:assert');
const { gruposDeCOs } = require('../ordenCOs');

test('gruposDeCOs runs Machado (012) first and the rest after', () => {
    assert.deepStrictEqual(gruposDeCOs(['001', '011', '003', '007', '012']), [['012'], ['001', '011', '003', '007']]);
});

test('gruposDeCOs normalizes padding and duplicates', () => {
    assert.deepStrictEqual(gruposDeCOs(['1', '12', '012']), [['012'], ['001']]);
});

test('gruposDeCOs keeps a single group when 012 is absent or alone', () => {
    assert.deepStrictEqual(gruposDeCOs(['001', '003']), [['001', '003']]);
    assert.deepStrictEqual(gruposDeCOs(['012']), [['012']]);
    assert.deepStrictEqual(gruposDeCOs([]), [[]]);
});
