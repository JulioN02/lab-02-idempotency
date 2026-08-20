-- LAB-02 — Idempotency experiment schema.
-- Run once:  psql -d lab_idempotency_naive -f migrations/001_schema.sql
-- (or `npm run db:setup` which applies it to every database).

DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS payments;

CREATE TABLE payments (
  id         BIGSERIAL PRIMARY KEY,
  amount     NUMERIC(10,2) NOT NULL,
  status     TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  key            TEXT PRIMARY KEY,       -- la UNIQUE constraint es el árbitro
  request_hash   TEXT NOT NULL,          -- SHA-256 del payload canónico
  state          TEXT NOT NULL DEFAULT 'processed', -- processed | pending | failed
  response_status INTEGER,
  response_body  JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- NOTA: `payments` NO tiene CHECK que impida el doble cargo a propósito.
-- El laboratorio tiene que MOSTRAR el cargo doble silencioso del escenario
-- naive (2 filas para 1 operación), no convertirlo en error de constraint
-- (misma lógica que la tabla products sin CHECK en el LAB-01).
-- El escenario naive simplemente ignora la tabla idempotency_keys en su código.