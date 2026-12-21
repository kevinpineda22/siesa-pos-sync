// Per-document sender for the fruver platano job (one CEI and one CSA per store).
// Every side effect is injected through `deps`; this module requires no env, HTTP client or database.
//
// deps = {
//   guardar(row)        upserts one document row (rejects on failure),
//   enviar(payload)     -> { ok, ambiguo, respuesta, mensaje }  (never throws for HTTP errors; a throw is AMBIGUO),
//   esperar(ms)         backoff between save retries,
//   log?(msg)
// }
//
// State machine: PLANNED|ERROR -> SENDING (persisted with the exact payload BEFORE the POST) -> OK | ERROR | AMBIGUO.
// Unlike negativos there is NO Faltante adjustment: the business rule is to transform the full negative, so a
// definitive Siesa rejection is reported as ERROR and the document is retried by the next run of the same corrida.
// The CSA is only sent after its CEI is OK.

const { guardarConReintento } = require('./transformacionNegativosEnvio');

const ESTADOS_ENVIABLES = new Set(['PLANNED', 'ERROR']);
const clonar = (x) => JSON.parse(JSON.stringify(x));

// Returns { status, doc, posts, abortada, erroresGuardado }
async function enviarDocumento(docEntrada, deps) {
    const { guardar, enviar } = deps;
    const esperar = deps.esperar || ((ms) => new Promise(r => setTimeout(r, ms)));
    const log = deps.log || (() => {});
    const d = clonar(docEntrada);
    const resultado = { status: d.status, doc: d, posts: 0, abortada: false, erroresGuardado: [] };
    const ahora = () => new Date().toISOString();

    const sending = { ...d, status: 'SENDING', intentos: (d.intentos || 0) + 1, updated_at: ahora() };
    try {
        await guardarConReintento(clonar(sending), guardar, esperar);
    } catch (e) {
        resultado.erroresGuardado.push({ fase: 'SENDING', ok: false, error: e.message });
        resultado.abortada = true;
        return resultado;
    }
    Object.assign(d, sending);

    resultado.posts = 1;
    let res;
    try {
        res = await enviar(clonar(d.payload));
    } catch (e) {
        res = { ok: false, ambiguo: true, respuesta: null, mensaje: e.message };
    }

    let final;
    if (res.ok) final = { status: 'OK', error: null };
    else if (res.ambiguo) final = { status: 'AMBIGUO', error: `AMBIGUO: ${res.mensaje}` };
    else final = { status: 'ERROR', error: res.mensaje };
    const fila = { ...d, ...final, respuesta: res.respuesta ?? null, updated_at: ahora() };

    log(`[BACKUP ${d.tipo_dto} CO ${d.co} ${d.bodega}] row to save: ${JSON.stringify({ ...fila, payload: undefined })}`);
    try {
        await guardarConReintento(clonar(fila), guardar, esperar);
        Object.assign(d, fila);
    } catch (e) {
        // Siesa may have accepted the document: keep it AMBIGUO in memory so nothing depends on it.
        resultado.erroresGuardado.push({ fase: 'RESULTADO', ok: !!res.ok, error: e.message });
        resultado.abortada = true;
        Object.assign(d, fila, { status: res.ok || res.ambiguo ? 'AMBIGUO' : final.status });
    }
    resultado.status = d.status;
    return resultado;
}

const sinEnvio = (doc) => ({ status: doc.status, doc, posts: 0, abortada: false, erroresGuardado: [] });
const procesar = (doc, deps) => (ESTADOS_ENVIABLES.has(doc.status) ? enviarDocumento(doc, deps) : sinEnvio(doc));

// { cei, csa } stored rows. Returns { cei, csa, bloqueo, abortada }
//   bloqueo: null | 'CEI_AMBIGUO' | 'CEI_ERROR' | 'CEI_CANCELADO' | 'CEI_NO_OK'  (CSA not sent)
async function enviarTienda({ cei, csa = null }, deps) {
    const salida = { cei: await procesar(cei, deps), csa: null, bloqueo: null, abortada: false };
    if (salida.cei.abortada) { salida.abortada = true; return salida; }
    if (!csa) return salida;
    if (salida.cei.status !== 'OK') {
        salida.bloqueo = { AMBIGUO: 'CEI_AMBIGUO', ERROR: 'CEI_ERROR', CANCELADO: 'CEI_CANCELADO' }[salida.cei.status] || 'CEI_NO_OK';
        return salida;
    }
    salida.csa = await procesar(csa, deps);
    if (salida.csa.abortada) salida.abortada = true;
    return salida;
}

module.exports = { enviarDocumento, enviarTienda, ESTADOS_ENVIABLES };
