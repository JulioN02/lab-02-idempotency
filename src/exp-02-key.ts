/**
 * LAB-02 · Exp 2 — CLAVE DE IDEMPOTENCIA (UNIQUE) — el flujo canónico.
 *
 * Dos requests con la MISMA idempotency key (UUID fijo) y el mismo payload,
 * ~50 ms aparte. El primero inserta la clave (ON CONFLICT DO NOTHING) en la
 * misma transacción que cobra → gana. El segundo NO puede insertar la clave:
 * lee la fila ya completada, hace ROLLBACK y REPLAYS la respuesta guardada.
 *
 * Resultado esperado: exactamente 1 carga, 1 replay, respuesta idéntica.
 */

import { connect, countPayments, DB, resetPayments } from "./db.ts";
import { handlePayment, sameResponse } from "./handler.ts";
import { printBanner, printSummary, printTrace, sleep } from "./util.ts";
import type { TraceEntry } from "./util.ts";

const KEY = "7f3c7ad0-9b11-4c2f-9d9a-1c8e1a2b3c4d";
const AMOUNT = 100;
const DELAY_MS = 50;

async function main(): Promise<void> {
  await resetPayments(DB.key);

  const traces: TraceEntry[][] = [[], []];

  const c1 = await connect(DB.key);
  const r1 = await handlePayment(c1, KEY, { amount: AMOUNT }, traces[0]!);
  await c1.end();

  await sleep(DELAY_MS);

  const c2 = await connect(DB.key);
  const r2 = await handlePayment(c2, KEY, { amount: AMOUNT }, traces[1]!);
  await c2.end();

  const payments = await countPayments(DB.key);
  const equal = sameResponse(r1, r2);
  const norm = (o: (typeof r1)["body"]): string => {
    const b = o as { payment_id: number; amount: number };
    return JSON.stringify({ payment_id: b.payment_id, amount: b.amount });
  };

  printBanner(`EXP 2 · CLAVE DE IDEMPOTENCIA — misma key · misma payload`);
  printTrace(traces[0]!, 0);
  printTrace(traces[1]!, 1);
  console.log(`  medición: status1=${r1.status} === status2=${r2.status} → ${r1.status === r2.status ? "SÍ" : "NO"}`);
  console.log(`  medición: body1=${norm(r1.body)} · body2=${norm(r2.body)} (orden de claves normalizado — jsonb no preserva el orden)`);
  console.log(`  medición: respuestas idénticas → ${equal ? "SÍ (replay puro)" : "NO (¡falló!)"}\n`);

  printSummary({
    database: DB.key,
    title: "exp:key",
    stats: [
      ["requests", "2"],
      ["cargos", String(payments)],
      ["replays", r2.replay ? "1" : "0"],
      ["409", "0"],
      ["respuesta", equal ? "idéntica" : "distinta"],
    ],
    anomalies:
      payments === 1 && equal
        ? []
        : [{ text: "[cargo duplicado o respuestas distintas]", cls: "bad" }],
    verdict:
      payments === 1 && equal
        ? "✅ idempotente — 1 único cargo · 1 replay · respuesta idéntica"
        : "❌ falló el invariante 1 operación = 1 cargo",
    verdictCls: payments === 1 && equal ? "ok" : "bad",
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});