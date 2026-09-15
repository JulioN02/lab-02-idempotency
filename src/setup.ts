/**
 * DB setup for LAB-02 — node-based, no psql required.
 *
 * - Connects to the admin DB "postgres" using the same env-overridable config.
 * - Ensures the 6 per-option databases exist (CREATE DATABASE has no
 *   IF NOT EXISTS → query pg_database first).
 * - Applies migrations/001_schema.sql (payments + idempotency_keys) to each one.
 * - With `--fresh` (db:reset): DROP DATABASE ... WITH (FORCE) + recreate all.
 */

import { readFileSync } from "node:fs";
import { connect, ALL_DATABASES } from "./db.ts";
import { sleep } from "./util.ts";

const FRESH = process.argv.includes("--fresh");
const SCHEMA_SQL = readFileSync(
  new URL("../migrations/001_schema.sql", import.meta.url),
  "utf8",
);

async function waitForServer(maxAttempts = 10, delayMs = 500): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const admin = await connect("postgres");
      await admin.end();
      return;
    } catch (err) {
      if (i === maxAttempts - 1) {
        console.error("No se pudo conectar al servidor PostgreSQL.");
        console.error("  → ¿Docker está corriendo? Ejecuta: docker compose up -d --wait");
        console.error("  → ¿O quieres usar el PostgreSQL local? Exporta las variables");
        console.error("    LAB_PGHOST / LAB_PGPORT / LAB_PGUSER (ver README.md).");
        console.error(`  Detalle: ${(err as Error).message}`);
        process.exit(1);
      }
      console.log(
        `Servidor no disponible aún (intento ${i + 1}/${maxAttempts})… reintento en ${delayMs} ms`,
      );
      await sleep(delayMs);
    }
  }
}

async function main(): Promise<void> {
  await waitForServer();

  const admin = await connect("postgres");
  try {
    if (FRESH) {
      for (const db of ALL_DATABASES) {
        await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
        console.log(`  ✗ eliminada: ${db}`);
      }
    }

    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database",
    );
    const existing = new Set(rows.map((r) => r.datname));

    for (const db of ALL_DATABASES) {
      if (!existing.has(db)) {
        await admin.query(`CREATE DATABASE "${db}"`);
        console.log(`  + creada: ${db}`);
      } else {
        console.log(`  = ya existe: ${db}`);
      }
    }
  } finally {
    await admin.end();
  }

  for (const db of ALL_DATABASES) {
    const client = await connect(db);
    try {
      await client.query(SCHEMA_SQL);
    } finally {
      await client.end();
    }
  }

  console.log(
    `\nListas las ${ALL_DATABASES.length} bases de datos (schema payments + idempotency_keys aplicado en cada una).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});