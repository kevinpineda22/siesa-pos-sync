// Execution order of the COs in the sales sync. Operations asked that the Machado store
// (CO 012) is synced first: its full CNZ + CFZ cycle runs before the other COs, whose order
// does not matter.

const CO_PRIORITARIO = '012';

// Splits a CO list into execution groups: [[prioritario], [rest]] when the list contains the
// priority CO and others; otherwise a single group with the list unchanged. COs are padded to
// three digits, the same normalization the CO filter applies.
function gruposDeCOs(cos, prioritario = CO_PRIORITARIO) {
    const lista = (cos || []).map(c => String(c).trim()).filter(Boolean).map(c => c.padStart(3, '0'));
    const unicos = [...new Set(lista)];
    if (!unicos.includes(prioritario) || unicos.length === 1) return [unicos];
    return [[prioritario], unicos.filter(c => c !== prioritario)];
}

module.exports = { CO_PRIORITARIO, gruposDeCOs };
