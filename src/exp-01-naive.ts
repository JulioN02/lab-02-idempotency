/**
 * LAB-02 · Exp 1 — NAIVE (baseline del problema).
 *
 * Dos requests idénticos al mismo recurso (payload amount=100), ~50 ms aparte.
 * El código IGNORA por completo la tabla idempotency_keys (existe en el schema,
 * pero este escenario "no la conoce") y hace un INSERT directo en payments por
 * cada request. Resultado esperado: 2 payments para 1 operación → DOBLE CARGO.
 */

import { connect, countPayments, DB, resetPayments } from "./db.ts";
import { printBanner, printSummary, printTrace, sleep } from "./util.ts";
import type { TraceEntry } from "./util.ts";

const KEY = "req_naive_doble_clic"; // no se usa en este escenario
const AMOUNT = 100;
const DELAY_MS = 50;

async function naiveCharge(
  client: Awaited<ReturnType<typeof connect>>,
  trace: TraceEntry[],
): Promise<{ paymentId: number }> {
  trace.push({
    kind: "input",
    text: `POST /payments · Idempotency-Key: ${KEY} (pasa de largo)`,
    detail: `payload: ${JSON.stringify({ amount: AMOUNT })}`,
  });
  trace.push({
    kind: "decision",
    text: "sin claves de idempotencia → INSERT directo en payments",
    detail: "el servidor no puede saber que este request ya fue procesado",
  });
  const { rows } = await client.query<{ id: string }>(
    "INSERT INTO payments (amount) VALUES ($1) RETURNING id",
    [AMOUNT],
  );
  const paymentId = Number(rows[0]!.id);
  trace.push({
    kind: "output",
    text: `INSERT INTO payments → payment_id=${paymentId} · $${AMOUNT}`,
    cls: "ok",
  });
  trace.push({ kind: "result", text: "✅ 201 Created · cargo realizado", cls: "ok" });
  return { paymentId };
}

async function main(): Promise<void> {
  await resetPayments(DB.naive);

  const traces: TraceEntry[][] = [[], []];

  const c1 = await connect(DB.naive);
  const r1 = await naiveCharge(c1, traces[0]!);
  await c1.end();

  await sleep(DELAY_MS); // ~50 ms: la red demora el segundo envío

  const c2 = await connect(DB.naive);
  const r2 = await naiveCharge(c2, traces[1]!);
  await c2.end();

  const payments = await countPayments(DB.naive);

  printBanner(`EXP 1 · NAIVE — dos requests idénticos, SIN clave de idempotencia`);
  printTrace(traces[0]!, 0);
  printTrace(traces[1]!, 1);
  console.log(`  medición: payment_id #${r1.paymentId} + payment_id #${r2.paymentId} = ${payments} cargos para 1 operación\n`);

  printSummary({
    database: DB.naive,
    title: "exp:naive",
    stats: [
      ["requests", "2"],
      ["cargos", String(payments)],
      ["replays", "0"],
      ["409", "0"],
      ["esperado", "1 cargo"],
    ],
    anomalies: [{ text: `[${payments} cargos para 1 operación → DOBLE CARGO]`, cls: "bad" }],
    verdict: `❌ CARGO DOBLE — ${payments} débitos para 1 sola operación`,
    verdictCls: "bad",
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});