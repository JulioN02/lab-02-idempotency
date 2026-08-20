/**
 * LAB-02 · Exp 4 — DUPLICADOS CONCURRENTES (la carrera).
 *
 * N=5 sesiones lanzadas a la vez, TODAS con la misma key y el mismo payload.
 * Cada una es un pg.Client propio → una sesión PostgreSQL por request.
 *
 * El ganador inserta la clave y (ventana deliberada de ~40 ms) procesa el cargo.
 * Los 4 perdedores quedan BLOQUEADOS en su INSERT ... ON CONFLICT DO NOTHING
 * hasta que el ganador confirme; al despertar leen la fila completa y hacen
 * REPLAY. Medimos el tiempo de bloqueo de cada sesión.
 *
 * Resultado esperado: exactamente 1 carga + 4 replays, sin doble cargo.
 */

import { connect, countPayments, DB, resetPayments } from "./db.ts";
import { handlePayment } from "./handler.ts";
import type { HandlerOutcome } from "./handler.ts";
import { dim, printBanner, printSummary, printTrace } from "./util.ts";
import type { TraceEntry } from "./util.ts";

const N = 5;
const KEY = "c28f6a10-6c3b-4e8a-b2f0-9d7e3c1a5b6d";
const AMOUNT = 100;
const RESERVE_WINDOW_MS = 40;

async function main(): Promise<void> {
  await resetPayments(DB.concurrent);

  const clients = await Promise.all(
    Array.from({ length: N }, () => connect(DB.concurrent)),
  );
  const traces: TraceEntry[][] = Array.from({ length: N }, () => []);
  const elapsedMs: number[] = [];

  let results: HandlerOutcome[];
  try {
    results = await Promise.all(
      clients.map(async (client, i) => {
        const startedAt = Date.now();
        const outcome = await handlePayment(
          client,
          KEY,
          { amount: AMOUNT },
          traces[i]!,
          { sleepAfterReserveMs: RESERVE_WINDOW_MS },
        );
        elapsedMs[i] = Date.now() - startedAt;
        return outcome;
      }),
    );
  } finally {
    await Promise.all(clients.map((c) => c.end()));
  }

  const payments = await countPayments(DB.concurrent);
  const charges = results.filter((r) => r.charged).length;
  const replays = results.filter((r) => r.replay).length;
  const losers = elapsedMs
    .map((ms, i) => ({ ms, i }))
    .filter((e, i) => !results[i]!.charged)
    .map((e) => e.ms);
  const minLoser = losers.length ? Math.min(...losers) : 0;
  const maxLoser = losers.length ? Math.max(...losers) : 0;

  printBanner(`EXP 4 · CONCURRENTES — ${N} sesiones · misma key · misma payload`);
  for (let i = 0; i < N; i++) printTrace(traces[i]!, i);
  console.log(`  ⏱ tiempos de sesión (bloqueo → respuesta), por request:`);
  for (let i = 0; i < N; i++) {
    const kind = results[i]!.charged ? "ganador" : "perdedor (replay)";
    console.log(`     request ${i + 1}: ${dim(`${elapsedMs[i]} ms`)} — ${kind}`);
  }
  if (losers.length) {
    console.log(
      `  ⏱ bloqueo medido de los perdedores: ${minLoser}–${maxLoser} ms (esperaron el commit del ganador en el INSERT)\n`,
    );
  } else {
    console.log();
  }

  printSummary({
    database: DB.concurrent,
    title: "exp:concurrent",
    stats: [
      ["requests", String(N)],
      ["cargos", String(payments)],
      ["replays", String(replays)],
      ["409", "0"],
      ["bloqueo perdedores", losers.length ? `${minLoser}–${maxLoser} ms` : "n/a"],
    ],
    anomalies:
      payments === 1 && charges === 1 && replays === N - 1
        ? [
            {
              text: `[4 sesiones se bloquearon en el INSERT ${minLoser}–${maxLoser} ms y luego hicieron replay]`,
              cls: "info",
            },
          ]
        : [{ text: "[se corrió más de un cargo]", cls: "bad" }],
    verdict:
      payments === 1 && charges === 1
        ? `✅ sin doble cargo — ${charges} ganador · ${replays} replays (esperaron, bloquearon, reutilizaron)`
        : `❌ se crearon ${payments} cargos para 1 operación`,
    verdictCls: payments === 1 && charges === 1 ? "ok" : "bad",
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});