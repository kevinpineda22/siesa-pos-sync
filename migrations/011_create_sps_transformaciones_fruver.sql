-- =============================================================
-- Migration 011: Fruver platano negative transformation (MADURO 0189646 <- VERDE 0179773)
-- One row per Siesa document (CEI or CSA) per store (co, bodega), day AND run slot.
-- The job runs twice a day (15:40 and 22:00 Bogota). `corrida` is the run slot
-- ('1540', '2200' or a manual label): a retry of the same slot resumes its own rows
-- (no duplicates) while a later slot may create new documents for the same store.
-- Independent from the carnes/negativos tables (they are NOT altered).
-- Apply BEFORE enabling the flow (repo variable TRANSF_FRUVER_HABILITADO='true').
-- =============================================================

CREATE TABLE IF NOT EXISTS sps_transformaciones_fruver_docs (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entorno         TEXT NOT NULL CHECK (entorno IN ('QA', 'PROD')),
    fecha           DATE NOT NULL,
    corrida         TEXT NOT NULL,
    co              TEXT NOT NULL,
    bodega          TEXT NOT NULL,
    tipo_dto        TEXT NOT NULL CHECK (tipo_dto IN ('CEI', 'CSA')),
    status          TEXT NOT NULL DEFAULT 'PLANNED'
                    CHECK (status IN ('PLANNED', 'SENDING', 'OK', 'ERROR', 'AMBIGUO', 'CANCELADO')),
    lineas          JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(lineas) = 'array'),
    cantidad_total  NUMERIC(18,4),
    lineas_activas  INTEGER NOT NULL DEFAULT 0,
    payload         JSONB,
    respuesta       JSONB,
    error           TEXT,
    intentos        INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (entorno, fecha, corrida, co, bodega, tipo_dto)
);

CREATE INDEX IF NOT EXISTS idx_sps_transformaciones_fruver_docs_entorno_fecha
    ON sps_transformaciones_fruver_docs (entorno, fecha DESC);

CREATE INDEX IF NOT EXISTS idx_sps_transformaciones_fruver_docs_status
    ON sps_transformaciones_fruver_docs (entorno, status);

-- One row per non-dry-run job execution (history is kept, no unique key).
CREATE TABLE IF NOT EXISTS sps_transformaciones_fruver_corridas (
    id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fecha               DATE NOT NULL,
    entorno             TEXT NOT NULL CHECK (entorno IN ('QA', 'PROD')),
    corrida             TEXT NOT NULL,
    resultado           TEXT NOT NULL CHECK (resultado IN ('PROCESADO', 'SIN_NEGATIVOS', 'CON_FALLO', 'ERROR_FATAL')),
    tiendas             INTEGER NOT NULL DEFAULT 0,
    documentos          INTEGER NOT NULL DEFAULT 0,
    omitidos            INTEGER NOT NULL DEFAULT 0,
    ambiguos            INTEGER NOT NULL DEFAULT 0,
    fallos              INTEGER NOT NULL DEFAULT 0,
    mensaje             TEXT,
    origen              TEXT,
    github_run_id       BIGINT,
    github_run_attempt  SMALLINT,
    github_job          TEXT,
    github_run_url      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sps_transformaciones_fruver_corridas_entorno_fecha
    ON sps_transformaciones_fruver_corridas (entorno, fecha DESC);
