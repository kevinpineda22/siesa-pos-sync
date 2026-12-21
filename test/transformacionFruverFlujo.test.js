// Flow tests with injected fakes: no network, no Supabase, no Siesa.
const test = require('node:test');
const assert = require('node:assert');
const { transformacionFruver, resumirCorridaFruver, decidirSalidaFruver, calcularFallosFruver } = require('../transformacionFruver');
const { enviarTienda } = require('../transformacionFruverEnvio');

const AHORA_1540 = new Date('2026-12-21T20:40:00Z'); // 15:40 Bogota
const AHORA_2200 = new Date('2026-12-22T03:00:00Z'); // 22:00 Bogota of 2026-12-21
const FECHA = '2026-12-21';

const inv = (co, bodega, codigo, disp, costo = 5000) => ({ IDCO: co, IdBodega: bodega, CodigoItem: codigo, CantidadDisponible: disp, CostoPromUnitInst: costo, UM: 'KL' });

function entorno({ inventario, respuestas = [], db = [] } = {}) {
    const store = new Map(db.map((r, i) => [`${r.fecha}|${r.corrida}|${r.co}|${r.bodega}|${r.tipo_dto}`, { id: i + 1, ...r }]));
    const k = (r) => `${String(r.fecha).slice(0, 10)}|${r.corrida}|${r.co}|${r.bodega}|${r.tipo_dto}`;
    const posts = [];
    const corridas = [];
    const notificaciones = [];
    const deps = {
        leerInventario: async () => ({ filas: inventario, paginas: 1 }),
        cargarDocs: async () => [...store.values()].map(r => JSON.parse(JSON.stringify(r))),
        guardarDoc: async (fila) => { store.set(k(fila), { ...(store.get(k(fila)) || {}), ...JSON.parse(JSON.stringify(fila)) }); },
        // Mirrors the real insert-only upsert (ignoreDuplicates): an existing key is never overwritten.
        guardarLote: async (filas) => { for (const f of filas) if (!store.has(k(f))) store.set(k(f), { ...JSON.parse(JSON.stringify(f)) }); },
        insertarCorrida: async (fila) => { corridas.push(fila); },
        enviar: async (payload) => {
            posts.push(payload);
            const r = respuestas.shift();
            return r || { ok: true, ambiguo: false, respuesta: {}, mensaje: 'OK' };
        },
        notificar: async (res) => { notificaciones.push(res); },
        esperar: async () => {}
    };
    return { deps, store, posts, corridas, notificaciones };
}
const correr = (env, extra = {}, ahora = AHORA_1540) => transformacionFruver({ ahora, fecha: FECHA, queryInventario: 'q', ...extra }, env.deps);

const INV_NEG = [inv('001', 'A', '0188703', -4), inv('001', 'A', '0179773', 10, 3000)];

test('15:40 run: CEI then CSA, today allowed (no 21:30 guard), corrida 1540, run recorded and notified', async () => {
    const e = entorno({ inventario: INV_NEG });
    const r = await correr(e);
    assert.strictEqual(r.corrida, '1540');
    assert.strictEqual(e.posts.length, 2);
    assert.strictEqual(e.posts[0].Documentos[0].TIPO_DTO, 'CEI');
    assert.strictEqual(e.posts[1].Documentos[0].TIPO_DTO, 'CSA');
    assert.strictEqual(r.documentos, 2);
    assert.strictEqual(r.fallos, 0);
    assert.strictEqual(decidirSalidaFruver(r).codigo, 0);
    assert.strictEqual(e.corridas.length, 1);
    assert.strictEqual(e.corridas[0].corrida, '1540');
    assert.strictEqual(e.corridas[0].resultado, 'PROCESADO');
    assert.strictEqual(e.notificaciones.length, 1);
});

test('retry of the SAME slot after everything is OK does not duplicate documents', async () => {
    const e = entorno({ inventario: INV_NEG });
    await correr(e);
    const r2 = await correr(e);
    assert.strictEqual(e.posts.length, 2);
    assert.strictEqual(r2.documentos, 0);
    assert.strictEqual(e.store.size, 2);
});

test('22:00 run processes a maduro that went negative again after the 15:40 run', async () => {
    const e = entorno({ inventario: INV_NEG });
    await correr(e);
    const r2 = await correr(e, {}, AHORA_2200);
    assert.strictEqual(r2.corrida, '2200');
    assert.strictEqual(e.posts.length, 4);
    assert.strictEqual(e.store.size, 4);
});

test('22:00 run with maduro back to non-negative sends nothing and records SIN_NEGATIVOS', async () => {
    const e = entorno({ inventario: [inv('001', 'A', '0188703', 3), inv('001', 'A', '0179773', 10, 3000)] });
    const r = await correr(e, {}, AHORA_2200);
    assert.strictEqual(e.posts.length, 0);
    assert.strictEqual(e.corridas[0].resultado, 'SIN_NEGATIVOS');
    assert.strictEqual(decidirSalidaFruver(r).codigo, 0);
});

test('verde without cost: store skipped, nothing posted, job stays green and the skip is reported', async () => {
    const e = entorno({ inventario: [inv('001', 'A', '0188703', -4), inv('001', 'A', '0179773', 10, 0)] });
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 0);
    assert.strictEqual(r.alertas.omitidos.length, 1);
    assert.strictEqual(r.alertas.omitidos[0].motivo, 'VERDE_SIN_COSTO');
    assert.strictEqual(decidirSalidaFruver(r).codigo, 0);
    assert.strictEqual(e.corridas[0].omitidos, 1);
});

test('PV009 never produces documents', async () => {
    const e = entorno({ inventario: [inv('009', 'PV009', '0188703', -4), inv('009', 'PV009', '0179773', 10, 3000)] });
    await correr(e);
    assert.strictEqual(e.posts.length, 0);
});

test('CEI rejected by Siesa: CSA not sent, reported (all posted docs ERROR = systemic, red); retry of the same slot resends the CEI', async () => {
    const e = entorno({ inventario: INV_NEG, respuestas: [{ ok: false, ambiguo: false, respuesta: null, mensaje: 'Item invalido' }] });
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 1);
    assert.strictEqual(r.alertas.bloqueados.length, 1);
    // Everything posted ended ERROR -> systemic failure -> RED (same semantics as the negativos job).
    assert.strictEqual(r.sistemico, true);
    assert.strictEqual(decidirSalidaFruver(r).codigo, 1);
    const r2 = await correr(e);
    assert.strictEqual(r2.documentos, 2);
    assert.strictEqual(e.posts.length, 3);
});

test('CEI OK but CSA rejected: unbalanced store, RED; the retry resends only the CSA', async () => {
    const e = entorno({ inventario: INV_NEG, respuestas: [{ ok: true, ambiguo: false, respuesta: {}, mensaje: 'OK' }, { ok: false, ambiguo: false, respuesta: null, mensaje: 'Faltante Inv.' }] });
    const r = await correr(e);
    assert.strictEqual(r.alertas.desbalanceadas.length, 1);
    assert.strictEqual(r.fallos >= 1, true);
    assert.strictEqual(decidirSalidaFruver(r).codigo, 1);
    const r2 = await correr(e);
    assert.strictEqual(e.posts.length, 3);
    assert.strictEqual(e.posts[2].Documentos[0].TIPO_DTO, 'CSA');
    assert.strictEqual(r2.fallos, 0);
});

test('AMBIGUO CEI (timeout) is red, blocks the CSA and is never resent on retry', async () => {
    const e = entorno({ inventario: INV_NEG, respuestas: [{ ok: false, ambiguo: true, respuesta: null, mensaje: 'timeout' }] });
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 1);
    assert.strictEqual(decidirSalidaFruver(r).codigo, 1);
    await correr(e);
    assert.strictEqual(e.posts.length, 1);
});

test('a document left in SENDING becomes AMBIGUO and is not resent', async () => {
    const e = entorno({
        inventario: INV_NEG,
        db: [{ fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: 'CEI', status: 'SENDING', intentos: 1, lineas: [], payload: {} }]
    });
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 0);
    assert.strictEqual(r.alertas.ambiguos.length, 1);
    assert.strictEqual(r.fallos >= 1, true);
});

test('save failure before the POST aborts with zero POSTs', async () => {
    const e = entorno({ inventario: INV_NEG });
    const original = e.deps.guardarDoc;
    e.deps.guardarDoc = async (fila) => { if (fila.status === 'SENDING') throw new Error('db down'); return original(fila); };
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 0);
    assert.strictEqual(r.abortada, true);
    assert.strictEqual(decidirSalidaFruver(r).codigo, 1);
});

test('dry-run writes nothing and posts nothing', async () => {
    const e = entorno({ inventario: INV_NEG });
    await correr(e, { dryRun: true });
    assert.strictEqual(e.posts.length, 0);
    assert.strictEqual(e.store.size, 0);
    assert.strictEqual(e.corridas.length, 0);
    assert.strictEqual(e.notificaciones.length, 0);
});

test('future date is rejected with VALIDACION_FECHA', async () => {
    const e = entorno({ inventario: INV_NEG });
    await assert.rejects(correr(e, { fecha: '2026-12-25' }), (err) => err.codigo === 'VALIDACION_FECHA');
});

test('past date is resume-only: inventory not read', async () => {
    const e = entorno({ inventario: INV_NEG });
    let lecturas = 0;
    e.deps.leerInventario = async () => { lecturas++; return { filas: [], paginas: 0 }; };
    const r = await correr(e, { fecha: '2026-12-20' });
    assert.strictEqual(r.modo, 'SOLO_REANUDAR');
    assert.strictEqual(lecturas, 0);
});

test('missing table on the document read fails a real run telling to apply migration 011', async () => {
    const e = entorno({ inventario: INV_NEG });
    e.deps.cargarDocs = async () => { throw Object.assign(new Error('relation does not exist'), { code: '42P01' }); };
    await assert.rejects(correr(e), /migration 011/);
});

test('summary record and colour helpers', () => {
    const base = { fecha: FECHA, corrida: '2200', entorno: 'PROD', modo: 'PLANIFICAR', tiendas: 0, documentos: 0, fallos: 0, alertas: {} };
    assert.strictEqual(resumirCorridaFruver(base).resultado, 'SIN_NEGATIVOS');
    assert.strictEqual(resumirCorridaFruver({ ...base, tiendas: 1, documentos: 2 }).resultado, 'PROCESADO');
    assert.strictEqual(resumirCorridaFruver({ ...base, fallos: 1 }).resultado, 'CON_FALLO');
    assert.strictEqual(calcularFallosFruver({ alertas: { ambiguos: [1], desbalanceadas: [1] }, sistemico: true }), 3);
});

test('manual dispatch without label gets M+HHmm and never takes a scheduled slot', async () => {
    const e = entorno({ inventario: INV_NEG });
    const r = await correr(e, { manual: true });
    assert.strictEqual(r.corrida, 'M1540');
    assert.ok([...e.store.values()].every(d => d.corrida === 'M1540'));
    // a scheduled 15:40 run afterwards is a different slot: it plans the store again
    const r2 = await correr(e);
    assert.strictEqual(r2.corrida, '1540');
    assert.strictEqual(e.posts.length, 4);
});

test('plan persistence is insert-only: a stale read + re-plan never overwrites an OK row nor resends it', async () => {
    const e = entorno({ inventario: INV_NEG });
    await correr(e);
    assert.strictEqual(e.posts.length, 2);
    const antes = JSON.stringify([...e.store.values()]);
    // Stale read: the first cargarDocs does not see the stored rows, so the planner plans the same store again.
    const real = e.deps.cargarDocs;
    let llamadas = 0;
    e.deps.cargarDocs = async (v) => (++llamadas === 1 ? [] : real(v));
    const r = await correr(e);
    assert.strictEqual(e.posts.length, 2, 'nothing is resent');
    assert.strictEqual(r.documentos, 0);
    assert.strictEqual(JSON.stringify([...e.store.values()]), antes, 'stored rows are untouched');
    assert.ok([...e.store.values()].every(d => d.status === 'OK'));
});

test('same-day resend of a CSA from the previous slot is reported in alertas with origin slot, store and qty', async () => {
    const mk = (tipo, status) => ({
        entorno: 'QA', fecha: FECHA, corrida: '1540', co: '001', bodega: 'A', tipo_dto: tipo, status, intentos: 1,
        lineas: [{ nro: 1, item: 179773, um: 'KL', costo: 3000, cantidad: 4, estado: 'ACTIVA' }],
        cantidad_total: 4, lineas_activas: 1, payload: { Documentos: [{ TIPO_DTO: tipo }], Movimientos: [] }
    });
    const e = entorno({ inventario: [inv('001', 'A', '0188703', 3), inv('001', 'A', '0179773', 10, 3000)], db: [mk('CEI', 'OK'), mk('CSA', 'ERROR')] });
    const r = await correr(e, {}, AHORA_2200);
    assert.strictEqual(r.corrida, '2200');
    assert.strictEqual(e.posts.length, 1);
    assert.strictEqual(e.posts[0].Documentos[0].TIPO_DTO, 'CSA');
    assert.strictEqual(r.alertas.reenviosOtraCorrida.length, 1);
    const a = r.alertas.reenviosOtraCorrida[0];
    assert.strictEqual(a.corrida, '1540');
    assert.strictEqual(a.corridaActual, '2200');
    assert.strictEqual(a.co, '001');
    assert.strictEqual(a.bodega, 'A');
    assert.strictEqual(a.cantidad, 4);
    assert.strictEqual(a.resultado, 'OK');
    assert.strictEqual(decidirSalidaFruver(r).codigo, 0);
});

test('enviarTienda: CSA is never sent when the CEI is not OK', async () => {
    const doc = (tipo) => ({ tipo_dto: tipo, status: 'PLANNED', co: '001', bodega: 'A', payload: { x: 1 }, intentos: 0 });
    let posts = 0;
    const r = await enviarTienda({ cei: doc('CEI'), csa: doc('CSA') }, {
        guardar: async () => {}, esperar: async () => {},
        enviar: async () => { posts++; return { ok: false, ambiguo: false, respuesta: null, mensaje: 'no' }; }
    });
    assert.strictEqual(posts, 1);
    assert.strictEqual(r.bloqueo, 'CEI_ERROR');
    assert.strictEqual(r.csa, null);
});
