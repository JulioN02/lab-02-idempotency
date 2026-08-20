/**
 * LAB-02 · Invariant test (strict TDD artifact).
 *
 * Proves the correct-behavior invariant: **para cualquier key, existe a lo sumo
 * 1 payment** (1 operación = 1 cargo), incluso con replays, payload conflictivos
 * y duplicados concurrentes.
 *
 * Deterministic and fast: the arbiter is the UNIQUE PRIMARY KEY of
 * idempotency_keys + INSERT ... ON CONFLICT DO NOTHING, so the outcome does not
 * depend on scheduling luck — exactly one INSERT wins, the rest replay.
 *
 * Runs against the dedicated test database `lab_idempotency_test` (created
 * by `npm run db:setup`), so it never depends on experiment runs.
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { connect, countPayments, dbConfig, DB, resetPayments } from "../src/db.ts";
import { handlePayment } from "../src/handler.ts";
import type { HandlerOutcome } from "../src/handler.ts";
import { requestHash } from "../src/util.ts";

const TEST_DB = DB.test;
const SCHEMA_SQL = readFileSync(
  new URL("../migrations/001_schema.sql", import.meta.url),
  "utf8",
);

const KEY = "test-key-0000-1111-2222-3333";
const AMOUNT = 50;
const CONCURRENT = 5;
const RESERVE_WINDOW_MS = 30;

before(async () => {
  // Rebuild schema in the dedicated test DB so tests never depend on experiment runs.
  const admin = new pg.Client(dbConfig(TEST_DB));
  await admin.connect();
  try {
    await admin.query(SCHEMA_SQL);
  } finally {
    await admin.end();
  }
});

/** One request = one pg.Client (one PostgreSQL session). */
async function runRequest(
  key: string,
  amount: number,
  sleepAfterReserveMs = 0,
): Promise<HandlerOutcome> {
  const client = await connect(TEST_DB);
  try {
    return await handlePayment(client, key, { amount }, [], { sleepAfterReserveMs });
  } finally {
    await client.end();
  }
}

/** Simulate the exp-5 crash: write the intent with state='pending', commit, "die" (no charge). */
async function writePendingIntent(key: string, amount: number): Promise<void> {
  const client = await connect(TEST_DB);
  try {
    const hash = requestHash({ amount });
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO idempotency_keys (key, request_hash, state) VALUES ($1, $2, 'pending')",
      [key, hash],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

test("1 · dos requests secuenciales con la misma key → exactamente 1 payment + replay", async () => {
  await resetPayments(TEST_DB);

  const first = await runRequest(KEY, AMOUNT);
  const second = await runRequest(KEY, AMOUNT);

  assert.equal(first.status, 201);
  assert.equal(first.charged, true);
  assert.equal(second.status, 201);
  assert.equal(second.replay, true);

  assert.deepEqual(second.body, first.body, "el replay debe devolver el body exacto");

  const payments = await countPayments(TEST_DB);
  assert.equal(payments, 1, "2 requests con la misma key → a lo sumo 1 cargo");
});

test("2 · payload distinto con la misma key → 409 y el conteo de pagos no cambia", async () => {
  await resetPayments(TEST_DB);

  const first = await runRequest(KEY, AMOUNT);
  const conflict = await runRequest(KEY, 9999);

  assert.equal(first.status, 201);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.charged, false);

  const payments = await countPayments(TEST_DB);
  assert.equal(payments, 1, "un 409 no agrega cargos");
});

test("3 · N=5 requests concurrentes con la misma key → exactamente 1 payment", async () => {
  await resetPayments(TEST_DB);

  const results = await Promise.all(
    Array.from({ length: CONCURRENT }, () =>
      runRequest(KEY, AMOUNT, RESERVE_WINDOW_MS),
    ),
  );

  const charges = results.filter((r) => r.charged).length;
  const replays = results.filter((r) => r.replay).length;
  assert.equal(charges, 1, "exactamente 1 de 5 concurrentes debe cobrar");
  assert.equal(replays, CONCURRENT - 1, "los 4 restantes deben hacer replay");
  assert.ok(
    results.every((r) => r.status === 201),
    "todas las respuestas deben ser 201",
  );

  for (const r of results) {
    assert.deepEqual(r.body, results[0]!.body, "todos los bodies deben ser idénticos");
  }

  const payments = await countPayments(TEST_DB);
  assert.equal(payments, 1, "duplicados concurrentes → a lo sumo 1 cargo");
});

test("4 · retry tras state='pending' (crash) → exactamente 1 payment", async () => {
  await resetPayments(TEST_DB);

  await writePendingIntent(KEY, AMOUNT); // simula el proceso muerto a mitad (sin cobrar)
  const retried = await runRequest(KEY, AMOUNT);

  assert.equal(retried.status, 201);
  assert.equal(retried.resumed, true, "el reintento debe retomar la operación pendiente");
  assert.equal(retried.charged, true);

  const payments = await countPayments(TEST_DB);
  assert.equal(payments, 1, "la retoma completa solo 1 cargo");
});