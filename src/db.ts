/**
 * Database bootstrap for LAB-02 (idempotency).
 *
 * By default it targets the Dockerized PostgreSQL (postgres:16, host port 55433).
 * Override with env vars to use any other server — e.g. a local PostgreSQL via
 * unix socket with peer auth:
 *
 *   LAB_PGHOST=/var/run/postgresql LAB_PGPORT=5432 LAB_PGUSER=julion
 */

import pg from "pg";
import type { ClientConfig } from "pg";

const { Client } = pg;

/** Per-option databases: each experiment owns its own database. */
export const DB = {
  naive: "lab_idempotency_naive",
  key: "lab_idempotency_key",
  conflict: "lab_idempotency_conflict",
  concurrent: "lab_idempotency_concurrent",
  retry: "lab_idempotency_retry",
  test: "lab_idempotency_test",
} as const;

export const ALL_DATABASES: readonly string[] = Object.values(DB);

/** Connection options for a given database (env-overridable). */
export function dbConfig(database: string): ClientConfig {
  const portRaw = process.env.LAB_PGPORT ?? "55433";
  return {
    host: process.env.LAB_PGHOST ?? "localhost",
    port: portRaw.trim() === "" ? 55433 : Number(portRaw),
    user: process.env.LAB_PGUSER ?? "postgres",
    password: process.env.LAB_PGPASSWORD ?? "lab",
    database,
  };
}

export function connect(database: string): Promise<pg.Client> {
  const client = new Client(dbConfig(database));
  return client.connect().then(() => client);
}

/** Run `fn` against the target database and always close the connection. */
export async function withDb<T>(
  database: string,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connect(database);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Restore the lab to its canonical state: no payments, no idempotency keys. */
export async function resetPayments(database: string): Promise<void> {
  await withDb(database, async (client) => {
    await client.query("TRUNCATE payments, idempotency_keys RESTART IDENTITY");
  });
}

export async function countPayments(database: string): Promise<number> {
  return withDb(database, async (client) => {
    const { rows } = await client.query<{ c: string }>(
      "SELECT COUNT(*) AS c FROM payments",
    );
    return Number(rows[0]?.c ?? 0);
  });
}