/**
 * LAB-02 · Exp 3 — CONFLICTO clave-payload (409).
 *
 * Request A inserta la clave K con payload amount=100 → 201. Request B
 * REUTILIZA la misma clave K pero con payload amount=9999. La clave identifica
 * la operación: cambiar el contenido con la misma clave es un error del cliente
 * (o un ataque). El request_hash (SHA-256 del payload canónico) no coincide →
 * 409 Conflict, y el primer cargo queda intacto.
 *
 * Resultado esperado: exactamente 1 carga + 1 response 409.
 */

import { connect, countPayments, DB, resetPayments } from "./db.ts";
import { handlePayment } from "./handler.ts";
import { printBanner, printSummary, printTrace } from "./util.ts";
import type { TraceEntry } from "./util.ts";

const KEY = "9f8e7d6c-5b4a-4c3d-9e8f-0a1b2c3d4e5f";
const AMOUNT_A = 100;
const AMOUNT_B = 9999;

async function main(): Promise<void> {
  await resetPayments(DB.conflict);

  const traces: TraceEntry[][] = [[], []];

  const c1 = await connect(DB.conflict);
  const rA = await handlePayment(c1, KEY, { amount: AMOUNT_A }, traces[0]!);
  await c1.end();

  const c2 = await connect(DB.conflict);
  const rB = await handlePayment(c2, KEY, { amount: AMOUNT_B }, traces[1]!);
  await c2.end();

  const payments = await countPayments(DB.conflict);

  printBanner(`EXP 3 · CONFLICTO — misma key K · payload amount=100 vs amount=9999`);
  printTrace(traces[0]!, 0);
  printTrace(traces[1]!, 1);
  console.log(`  medición: request A → ${rA.status} · request B → ${rB.status} · cargos totales: ${payments}\n`);

  printSummary({
    database: DB.conflict,
    title: "exp:conflict",
    stats: [
      ["requests", "2"],
      ["cargos", String(payments)],
      ["replays", "0"],
      ["409", rB.status === 409 ? "1" : "0"],
      ["esperado", "1 cargo + 409"],
    ],
    anomalies:
      payments === 1 && rB.status === 409
        ? [{ text: "[409 era el comportamiento esperado]", cls: "info" }]
        : [{ text: "[conflicto mal manejado]", cls: "bad" }],
    verdict:
      payments === 1 && rB.status === 409
        ? "✅ conflicto detectado — 1 único cargo · request B rechazado con 409"
        : "❌ el conflicto no llegó a 409 ni protegió el cargo original",
    verdictCls: payments === 1 && rB.status === 409 ? "ok" : "bad",
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});