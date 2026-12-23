-- =============================================================
-- Migration 012: Salidas de componentes de kits/combos (job ajuste-costos, 9:50pm)
-- Cuando ajuste-costos da una ENTRADA a un kit definido en carnes_kits (Backend-Carnes, migracion 056),
-- se emite una SALIDA (CSA, conector 259946 TRANSFORMACIONES_CARNES_DEV) con sus componentes:
--     cantidad = Q * cantidad_base * cantidad_requerida
-- Una fila por documento CSA: (entorno, fecha, co, bodega, ronda). `ronda` permite una segunda salida
-- del mismo dia/CO/bodega si el kit vuelve a quedar negativo despues de la primera corrida.
--
-- Estados: PLANNED -> SENDING (payload exacto guardado ANTES del POST) -> OK | ERROR | AMBIGUO, mas CANCELADO.
--   `entrada_ok` = el ajuste del kit (entrada) de esa bodega ya quedo OK en Siesa. Solo asi se envia/reintenta
--   la salida. Un PLANNED sin entrada_ok que sobrevive a una corrida (caida) pasa a AMBIGUO: no se reenvia solo.
--   AMBIGUO (timeout, sin respuesta, 5xx sin detalle) NUNCA se reenvia automaticamente.
-- Independiente de las tablas de transformaciones (no las altera).
-- Aplicar ANTES de desplegar el job (junto con 057_kits_costo_inicial.sql del Backend-Carnes).
-- NO se ejecuta desde el codigo: se corre a mano en Supabase.
-- =============================================================

CREATE TABLE IF NOT EXISTS sps_kits_salidas (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entorno         TEXT NOT NULL CHECK (entorno IN ('QA', 'PROD')),
    fecha           DATE NOT NULL,
    ronda           INTEGER NOT NULL DEFAULT 1 CHECK (ronda >= 1),
    co              TEXT NOT NULL,
    bodega          TEXT NOT NULL,
    tipo_dto        TEXT NOT NULL DEFAULT 'CSA' CHECK (tipo_dto = 'CSA'),
    status          TEXT NOT NULL DEFAULT 'PLANNED'
                    CHECK (status IN ('PLANNED', 'SENDING', 'OK', 'ERROR', 'AMBIGUO', 'CANCELADO', 'SIN_STOCK')),
    entrada_ok      BOOLEAN NOT NULL DEFAULT FALSE,
    lineas          JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(lineas) = 'array'),
    kits            JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(kits) = 'array'),
    cantidad_total  NUMERIC(18,4),
    -- Suma de lo que NO salió por falta de stock (requerida - enviada). Solo reporte: no se reintenta.
    -- Por línea, `lineas` guarda { item, um, requerida, enviada, pendiente, estado: ACTIVA|SIN_STOCK, kits: [...] }.
    pendiente_total NUMERIC(18,4) NOT NULL DEFAULT 0,
    lineas_activas  INTEGER NOT NULL DEFAULT 0,
    payload         JSONB,
    respuesta       JSONB,
    error           TEXT,
    intentos        INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (entorno, fecha, co, bodega, ronda)
);

-- Re-ejecutable: si la tabla ya existia con un borrador anterior (sin SIN_STOCK / pendiente_total) se actualiza.
-- SIN_STOCK = ningun componente tenia stock: no se envia CSA; el pendiente queda solo como reporte.
ALTER TABLE sps_kits_salidas ADD COLUMN IF NOT EXISTS pendiente_total NUMERIC(18,4) NOT NULL DEFAULT 0;
ALTER TABLE sps_kits_salidas DROP CONSTRAINT IF EXISTS sps_kits_salidas_status_check;
ALTER TABLE sps_kits_salidas ADD CONSTRAINT sps_kits_salidas_status_check
    CHECK (status IN ('PLANNED', 'SENDING', 'OK', 'ERROR', 'AMBIGUO', 'CANCELADO', 'SIN_STOCK'));

CREATE INDEX IF NOT EXISTS idx_sps_kits_salidas_entorno_fecha
    ON sps_kits_salidas (entorno, fecha DESC);

CREATE INDEX IF NOT EXISTS idx_sps_kits_salidas_status
    ON sps_kits_salidas (entorno, status);
