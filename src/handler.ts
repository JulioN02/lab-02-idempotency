/**
 * LAB-02 · Canonical idempotent payment handler.
 *
 * Every call to `handlePayment` runs against a transaction on the caller's
 * pg.Client → one PostgreSQL session per request (the caller decides how many
 * sessions compete). Flow (ALL inside ONE transaction):
 *
 *   1. request_hash = SHA-256(canonical payload) · BEGIN
 *   2. INSERT INTO idempotency_keys (key, request_hash)
 *      ON CONFLICT (key) DO NOTHING RETURNING key
 *      - rowCount === 1 → GANADOR: cobra (INSERT payments), guarda la respuesta
 *        en la fila de la clave y COMMIT.
 *      - rowCount === 0 → la clave ya existe (el INSERT se bloqueó hasta que el
 *        ganador confirme): SELECT de la fila → ROLLBACK. request_hash distinto
 *        → 409 Conflict · igual → REPLAY de la respuesta guardada · state
 *        'pending' → retoma el cargo (exp 5).
 *
 * Schema del lab en migrations/001_schema.sql — la PRIMARY KEY de
 * idempotency_keys es el árbitro: puede haber N requests para la misma clave,
 * pero solo 1 puede insertar la fila → solo 1 cargo.
 */

import type pg from "pg";
import { requestHash, sleep } from "./util.ts";
import type { TraceEntry } from "./util.ts";

export type Payload = { amount: number };
export type PaymentBody = { payment_id: number; amount: number };

export type HandlerOutcome = {
  status: number;
  body: PaymentBody | { error: string };
  charged: boolean;
  replay: boolean;
  conflict: boolean;
  resumed: boolean;
};

export type HandlerOptions = {
  /** Window (ms) entre reservar la clave y cobrar — ensancha la carrera. */
  sleepAfterReserveMs?: number;
};

type KeyRow = {
  state: string;
  request_hash: string;
  response_status: number | null;
  response_body: PaymentBody | null;
};

const RESPONSE_OK = 201;

/** Likeness of response: same status and semantically equal body (jsonb reoderings must not count). */
export function sameResponse(a: HandlerOutcome, b: HandlerOutcome): boolean {
  if (a.status !== b.status) return false;
  if ("error" in a.body || "error" in b.body) {
    return JSON.stringify(a.body) === JSON.stringify(b.body);
  }
  return (
    a.body.payment_id === b.body.payment_id &&
    a.body.amount === b.body.amount
  );
}

async function chargeAndStore(
  client: pg.Client,
  key: string,
  payload: Payload,
  trace: TraceEntry[],
): Promise<HandlerOutcome> {
  const ins = await client.query<{ id: string }>(
    "INSERT INTO payments (amount) VALUES ($1) RETURNING id",
    [payload.amount],
  );
  const paymentId = Number(ins.rows[0]!.id);
  const body: PaymentBody = { payment_id: paymentId, amount: payload.amount };
  await client.query(
    "UPDATE idempotency_keys SET state = $1, response_status = $2, response_body = $3 WHERE key = $4",
    ["processed", RESPONSE_OK, body, key],
  );
  trace.push({
    kind: "output",
    text: `INSERT INTO payments → payment_id=${paymentId} · $${payload.amount}`,
    cls: "ok",
  });
  trace.push({
    kind: "output",
    text: "UPDATE idempotency_keys → state=processed + respuesta guardada",
    cls: "ok",
  });
  trace.push({
    kind: "result",
    text: `✅ 201 Created · cargo hecho · body=${JSON.stringify(body)}`,
    cls: "ok",
  });
  return {
    status: RESPONSE_OK,
    body,
    charged: true,
    replay: false,
    conflict: false,
    resumed: false,
  };
}

/** Retoma una clave que quedó en state='pending' (crash a mitad del proceso). */
async function resumePending(
  client: pg.Client,
  key: string,
  payload: Payload,
  trace: TraceEntry[],
): Promise<HandlerOutcome> {
  trace.push({ kind: "input", text: "BEGIN — transacción de retoma (recuperación)" });
  await client.query("BEGIN");
  const claimed = await client.query<{ key: string }>(
    "UPDATE idempotency_keys SET state = 'pending' WHERE key = $1 AND state = 'pending' RETURNING key",
    [key],
  );
  if ((claimed.rowCount ?? 0) === 1) {
    const outcome = await chargeAndStore(client, key, payload, trace);
    await client.query("COMMIT");
    trace.push({ kind: "output", text: "COMMIT — retoma confirmada", cls: "ok" });
    trace.push({
      kind: "result",
      text: "✅ cargo completado tras el reintento · sin duplicado",
      cls: "ok",
    });
    return { ...outcome, resumed: true };
  }
  // Otra sesión se quedó con la retoma: devolvemos su resultado ya guardado.
  const { rows } = await client.query<
    Pick<KeyRow, "state" | "response_status" | "response_body">
  >(
    "SELECT state, response_status, response_body FROM idempotency_keys WHERE key = $1",
    [key],
  );
  await client.query("COMMIT");
  const r = rows[0];
  if (r?.response_status != null && r.response_body != null) {
    return {
      status: r.response_status,
      body: r.response_body,
      charged: false,
      replay: true,
      conflict: false,
      resumed: false,
    };
  }
  throw new Error("race no resuelta al retomar la clave pendiente");
}

export async function handlePayment(
  client: pg.Client,
  key: string,
  payload: Payload,
  trace: TraceEntry[],
  opts: HandlerOptions = {},
): Promise<HandlerOutcome> {
  const hash = requestHash(payload);
  trace.push({
    kind: "input",
    text: `POST /payments · Idempotency-Key: ${key}`,
    detail: `payload: ${JSON.stringify(payload)} → request_hash (SHA-256): ${hash.slice(0, 12)}…`,
  });

  await client.query("BEGIN");
  try {
    trace.push({ kind: "input", text: "BEGIN — transacción abierta" });
    const ins = await client.query<{ key: string }>(
      "INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key",
      [key, hash],
    );

    if ((ins.rowCount ?? 0) === 1) {
      // ── GANADOR ──
      trace.push({
        kind: "decision",
        text: "INSERT ... ON CONFLICT DO NOTHING → 1 fila → SOY EL GANADOR",
        cls: "ok",
      });
      if (opts.sleepAfterReserveMs != null && opts.sleepAfterReserveMs > 0) {
        trace.push({
          kind: "decision",
          detail: `ventana deliberada: sleep(${opts.sleepAfterReserveMs} ms) procesando el cargo — los perdedores quedan bloqueados en el INSERT`,
          cls: "warn",
        });
        await sleep(opts.sleepAfterReserveMs);
      }
      const outcome = await chargeAndStore(client, key, payload, trace);
      await client.query("COMMIT");
      trace.push({ kind: "output", text: "COMMIT — libera el conflicto de la clave", cls: "ok" });
      return outcome;
    }

    // ── PERDEDOR / clave ya existente ──
    // El INSERT se bloquea hasta que el ganador confirme; recién después
    // (rowCount 0) leemos la fila y vemos su respuesta completa.
    trace.push({
      kind: "decision",
      text: "INSERT ... ON CONFLICT DO NOTHING → 0 filas: la clave ya existe (el INSERT esperó el commit del ganador)",
      cls: "info",
    });
    const { rows } = await client.query<KeyRow>(
      "SELECT state, request_hash, response_status, response_body FROM idempotency_keys WHERE key = $1",
      [key],
    );
    const row = rows[0];
    trace.push({
      kind: "input",
      text: "SELECT fila existente",
      detail: `state=${row?.state ?? "?"} · request_hash=${row?.request_hash?.slice(0, 12) ?? "?"}… · response_status=${row?.response_status ?? "null"}`,
    });

    await client.query("ROLLBACK");
    trace.push({ kind: "output", text: "ROLLBACK — esta sesión no escribe nada" });

    if (!row) {
      throw new Error(`la clave ${key} desapareció entre el INSERT y el SELECT`);
    }

    if (row.request_hash !== hash) {
      trace.push({ kind: "decision", text: "request_hash DISTINTO → no es el mismo pedido", cls: "bad" });
      trace.push({ kind: "output", text: "409 Conflict · misma clave · payload distinto", cls: "bad" });
      trace.push({ kind: "result", text: "❌ 409 Conflict — sin cargo", cls: "bad" });
      return { status: 409, body: { error: "conflict" }, charged: false, replay: false, conflict: true, resumed: false };
    }

    if (row.state === "pending" && row.response_status == null) {
      trace.push({ kind: "decision", text: "state='pending' → la operación original murió a mitad · RETOMAR", cls: "warn" });
      trace.push({
        kind: "recovery",
        text: "se retoma el cargo (la intención quedó persistida)",
        detail: "el reintento hace de 'quien termina el trabajo' — sin cobrar dos veces",
      });
      return resumePending(client, key, payload, trace);
    }

    if (row.response_status != null && row.response_body != null) {
      trace.push({ kind: "decision", text: "request_hash IGUAL → REPLAY del resultado guardado", cls: "ok" });
      trace.push({ kind: "output", text: `${row.response_status} · respuesta guardada reutilizada`, cls: "ok" });
      trace.push({ kind: "result", text: "🔁 replay — mismo resultado · sin nuevo cargo", cls: "info" });
      return { status: row.response_status, body: row.response_body, charged: false, replay: true, conflict: false, resumed: false };
    }

    trace.push({ kind: "error", text: `estado residual (${row.state}) sin respuesta válida → 502`, cls: "bad" });
    return { status: 502, body: { error: "unresolved" }, charged: false, replay: false, conflict: false, resumed: false };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* connection may already be broken */
    }
    throw err;
  }
}