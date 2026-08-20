/**
 * LAB-02 · Exp 5 — REINTENTO DESPUÉS DE FALLO (write-ahead intent).
 *
 * Paso 1: el proceso escribe la INTENCIÓN (key + request_hash) con
 * state='pending' y COMMIT, pero "muere" ANTES de cobrar (crash a mitad de
 * vuelo). El cargo nunca se hizo, pero la intención quedó persistida.
 *
 * Paso 2: el cliente reintenta con la misma clave → el handler ve la fila
 * con state='pending' → RETOMA el cargo (sin volver a reservar la clave),
 * deja la fila en 'processed' con la respuesta y COMMIT.
 *
 * Resultado esperado: exactamente 1 cargo, y el reintento NO duplica.
 */

import { connect, countPayments, DB, resetPayments } from "./db.ts";
import { handlePayment } from "./handler.ts";
import { printBanner, printSummary, printTrace, requestHash, sleep } from "./util.ts";
import type { TraceEntry } from "./util.ts";

const KEY = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const AMOUNT = 100;
const CRASH_INTERVAL_MS = 50;

async function main(): Promise<void> {
  await resetPayments(DB.retry);

  const traces: TraceEntry[][] = [[], []];

  // ── Paso 1 · el proceso escribe la intención y "muere" ─────────────────────
  const c1 = await connect(DB.retry);
  {
    const hash = requestHash({ amount: AMOUNT });
    const t = traces[0]!;
    t.push({
      kind: "input",
      text: "POST /payments · Idempotency-Key: " + KEY,
      detail: `payload: ${JSON.stringify({ amount: AMOUNT })} → request_hash (SHA-256): ${hash.slice(0, 12)}…`,
    });
    t.push({
      kind: "decision",
      text: "write-ahead intent: escribo la intención ANTES de cobrar (state='pending')",
      detail: "así, si el proceso muere, el reintento sabe que la operación existía",
    });
    await c1.query("BEGIN");
    await c1.query(
      "INSERT INTO idempotency_keys (key, request_hash, state) VALUES ($1, $2, 'pending')",
      [KEY, hash],
    );
    t.push({ kind: "output", text: "INSERT INTO idempotency_keys (state='pending') · intención persistida", cls: "warn" });
    await c1.query("COMMIT");
    t.push({ kind: "output", text: "COMMIT — intención durable" });
    t.push({ kind: "error", text: "⛔ crash del proceso acá — murió ANTES de cobrar", detail: "el cargo nunca se hizo · la intención quedó en 'pending'", cls: "bad" });
  }
  await c1.end();

  await sleep(CRASH_INTERVAL_MS); // el cliente espera y reintenta

  // ── Paso 2 · reintento con la misma clave → retoma ─────────────────────────
  const c2 = await connect(DB.retry);
  const outcome = await handlePayment(c2, KEY, { amount: AMOUNT }, traces[1]!);
  await c2.end();

  const payments = await countPayments(DB.retry);

  printBanner(`EXP 5 · REINTENTO DESPUÉS DE FALLO — state='pending' → retoma`);
  printTrace(traces[0]!, 0);
  printTrace(traces[1]!, 1);
  console.log(
    `  medición: reintento → ${outcome.status} · resumed=${outcome.resumed} · cargos totales: ${payments}\n`,
  );

  printSummary({
    database: DB.retry,
    title: "exp:retry",
    stats: [
      ["requests", "2 (intención + reintento)"],
      ["cargos", String(payments)],
      ["replays", "0"],
      ["resumidos", outcome.resumed ? "1" : "0"],
      ["esperado", "1 cargo"],
    ],
    anomalies:
      payments === 1 && outcome.resumed
        ? [{ text: "[la retoma reemplazó al cargo 'perdido' — sin duplicado]", cls: "info" }]
        : [{ text: "[el reintento duplicó o no retomó]", cls: "bad" }],
    verdict:
      payments === 1 && outcome.resumed
        ? "✅ reintento seguro — 1 único cargo · la intención 'pending' se retomó y completó"
        : "❌ el reintento generó un cargo duplicado (o no lo completó)",
    verdictCls: payments === 1 && outcome.resumed ? "ok" : "bad",
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});