# LAB-02 — Idempotencia (Blog, laboratorio)

### El problema: "me cobraron dos veces"

¿Qué pasa cuando un usuario toca **"Pagar"** una sola vez, pero la misma operación llega al servidor varias veces? Un doble clic con la red lenta, un reintento automático de HTTP o un webhook de pagos que entrega dos veces la misma notificación: cualquiera de estos escenarios termina enviando **dos requests idénticos** al servidor.

Si el servidor procesa cada petición tal como llega, el resultado es el del escenario naive del laboratorio:

> `1. payment_id=1 · $100` → `2. payment_id=2 · $100`

**Doble cargo.** El cliente pagó una sola vez y el sistema le cobró dos veces. El experimento 1 del laboratorio lo reproduce exactamente con el código más simple posible: un `INSERT` directo por cada request, ignorando cualquier control de duplicados.

```ts
// src/exp-01-naive.ts — el servidor "no conoce" la tabla idempotency_keys
await client.query(
  "INSERT INTO payments (amount) VALUES ($1) RETURNING id",  // ⚠️ se repite
  [100],
);
```

Envíalo dos veces → dos `INSERT` → dos filas en `payments` → **2 cargos para 1 sola operación**.

---

### Por qué el servidor no puede distinguir un reintento de una compra nueva

El problema de fondo no es el código: es que **el servidor no tiene forma de saber** que el segundo pedido de `$100` es el mismo que el primero. Dos pedidos de `$100` separados por 50 milisegundos parecen dos compras distintas. No hay nada en el payload que delate la intención.

Aquí es donde entra el concepto de **idempotencia**:

> Una operación es **idempotente** si ejecutarla una vez o mil veces produce **el mismo resultado final**. En términos matemáticos: **f(f(x)) = f(x)**.

En HTTP, la mayoría de los métodos ya son idempotentes por diseño: `GET`, `PUT`, `DELETE` leen o reemplazan un recurso identificado por su id. Pero un `POST /payments` **crea un recurso nuevo en cada llamada** — no es idempotente por naturaleza. Y como la idempotencia no viene gratis, hay que **construírsela**.

---

### La solución: la Idempotency-Key

El patrón estándar para construir idempotencia en un `POST` es la **Idempotency-Key**:

1. El cliente genera un identificador único **una vez por cada operación de negocio** (un pedido, una compra).
2. Ese identificador viaja en **todos** los requests de ese pedido, incluidos los reintentos.
3. El servidor guarda la clave en una tabla y **se compromete a procesar la operación a lo sumo una vez por clave**.

La clave es del cliente, y esto es deliberado: **solo el cliente sabe que el request es el mismo**. El servidor no puede adivinarlo mirando el payload; solo puede *reconocer* la clave. Además, la clave está atada a la **intención de negocio**, no a la latencia: un doble clic, un retry de red y un webhook duplicado de la misma compra reutilizan la misma intención → la misma clave → **1 cargo + 1 replay**.

La tabla que hace de "memoria" de la operación:

```sql
-- migrations/001_schema.sql (resumido)
CREATE TABLE idempotency_keys (
  key            TEXT PRIMARY KEY,    -- ← el ÁRBITRO (UNIQUE)
  request_hash   TEXT NOT NULL,       -- SHA-256 del payload canónico
  state          TEXT NOT NULL DEFAULT 'processed', -- processed | pending | failed
  response_status INTEGER,            -- 201 / 409 / …
  response_body  JSONB,               -- la respuesta que se vuelve a servir
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

---

### El árbitro: por qué la UNIQUE y no un SELECT previo

La tentación ingenua es hacer `SELECT` antes de `INSERT` para ver si la clave existe. Ese es el patrón **read → check → write**, y es exactamente el mismo que causa las condiciones de carrera: dos sesiones pueden leer "la clave no existe" al mismo tiempo, ambas deciden insertar, y ambas insertan → **2 cargos**. **La decisión tomada sobre una lectura es un punto de carrera.**

Por eso la restricción viene **de la base de datos, no del código de la aplicación**. El árbitro es la propia `PRIMARY KEY` de `idempotency_keys`: cuando dos o más sesiones intentan insertar la misma clave, PostgreSQL garantiza **a nivel motor** que solo un `INSERT` gana y los demás esperan o fallan. La aplicación no decide nada — **la base decide**. Un chequeo en carrera se convierte en una propiedad atómica garantizada, sin locks manuales ni reintentos.

El corazón del handler canónico (`src/handler.ts`), **todo dentro de una sola transacción**:

```ts
// resumido de src/handler.ts — todo dentro de UNA transacción
await client.query("BEGIN");

const ins = await client.query(
  "INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2) \
   ON CONFLICT (key) DO NOTHING RETURNING key",
  [key, hash],
);

if (ins.rowCount === 1) {
  // ✅ GANADOR → INSERT payments, guardar la respuesta, COMMIT
} else {
  // 0 filas → la clave ya existe (el INSERT esperó el commit del ganador)
  // SELECT de la fila → ROLLBACK (esta sesión no escribe nada)
  //   hash distinto      → 409 Conflict
  //   hash igual         → REPLAY de la respuesta guardada
  //   state='pending'    → RETOMA el cargo pendiente (exp 5)
}
```

La reserva es atómica:

```sql
-- rowCount == 1 → SOY el ganador → cobro y guardo la respuesta
-- rowCount == 0 → la key ya existía → REPLAY / 409 / retomar
INSERT INTO idempotency_keys (key, request_hash)
VALUES ($1, $2)
ON CONFLICT (key) DO NOTHING
RETURNING key;
```

`ON CONFLICT DO NOTHING` no lanza error si la clave existe: devuelve 0 filas, y eso le dice al perdedor que debe leer la fila existente y decidir entre replay, 409 o retoma.

#### El matiz del aislamiento: REPEATABLE READ ≠ idempotencia

Puede parecer que un nivel de aislamiento fuerte (`REPEATABLE READ` o `SERIALIZABLE`) resuelve el problema. **No.** El aislamiento controla *qué ve una transacción de las demás*; la idempotencia controla *cuántas veces se aplica el efecto*.

- `REPEATABLE READ` evita lecturas fantasma; **no evita** que dos transacciones inserten la misma clave.
- La `UNIQUE` evita el duplicado **por construcción del motor**: una sesión gana, el resto espera y reutiliza.
- Son **capas ortogonales**: para idempotencia, la restricción única **es** la que te salva.

En el laboratorio los requests corren aislados (snapshots separados) y aun así el escenario naive duplica el cargo. El experimento 4 solo se salva por la restricción `UNIQUE`, no por el nivel de aislamiento.

---

### Situaciones cubiertas (evidencia real)

Los cinco experimentos se ejecutan contra PostgreSQL 16 real en Docker, con un `pg.Client` por request — es decir, una sesión de base de datos independiente por petición, igual que "dos procesos POSTeando a la vez".

#### Exp 2 · Replay: misma clave, mismo payload → 1 cargo + 1 replay

El cliente envía dos veces la misma operación: `Idempotency-Key: 7f3c7ad0-…` con payload `{"amount":100}` (request_hash SHA-256 `4d4bbe59c6aa…`).

- **Request 1 (ganador):** `INSERT ... ON CONFLICT DO NOTHING` → 1 fila → cobra (`payment_id=1 · $100`), guarda la respuesta y hace `COMMIT`.
- **Request 2 (perdedor):** el `INSERT` devuelve 0 filas — la clave ya existe. Lee la fila, hace `ROLLBACK` y verifica que el `request_hash` coincide → **replay** de la respuesta guardada.

Resultado medido: **requests: 2 · cargos: 1 · replays: 1**, con respuestas idénticas:

```
medición: status1=201 === status2=201 → SÍ
medición: body1={"payment_id":1,"amount":100} · body2={"payment_id":1,"amount":100}
medición: respuestas idénticas → SÍ (replay puro)
veredicto: ✅ idempotente — 1 único cargo · 1 replay · respuesta idéntica
```

#### Exp 3 · Conflicto de payload: misma clave, contenido distinto → 409

La clave identifica **la operación**, no el contenido. Reutilizar la clave con otro payload es un error del cliente (o un ataque de replay); si se dejara pasar, el servidor devolvería la respuesta vieja con datos nuevos — una incoherencia silenciosa.

Para detectarlo, el handler calcula `request_hash = SHA-256(payload canónico)` (claves del JSON ordenadas, para que los reordenamientos no rompan la comparación) y lo guarda con la clave:

- **Request A:** clave `9f8e7d6c-…` + `{"amount":100}` → hash `4d4bbe59c6aa…` → **201**, cobra.
- **Request B:** la misma clave + `{"amount":9999}` → hash `88740ad3f868…` → **difiere** → **409 Conflict**, sin cargo.

Resultado medido: **request A → 201 · request B → 409 · cargos totales: 1**. El cargo original queda intacto.

#### Exp 4 · Carrera de 5 sesiones concurrentes → 1 gana, 4 hacen replay

5 sesiones POSTean a la vez la misma clave `c28f6a10-…` y el mismo payload. El ganador inserta la clave y, con una ventana deliberada de ~40 ms para hacer observable la carrera, procesa el cargo. Los perdedores **se bloquean en su `INSERT`**: la fila ya existe (aún no commiteada), así que esperan el `COMMIT` del ganador — la misma mecánica de un lock de fila (`SELECT ... FOR UPDATE`), pero con la restricción única como árbitro. Cuando el ganador confirma, los INSERTs bloqueados se despiertan, ven la fila completa y hacen replay.

Tiempos reales de la corrida registrada:

```
request 1: 132 ms — perdedor (replay)
request 2: 138 ms — perdedor (replay)
request 3: 140 ms — perdedor (replay)
request 4: 150 ms — perdedor (replay)
request 5: 99 ms — ganador
⏱ bloqueo medido de los perdedores: 132–150 ms (esperaron el commit del ganador en el INSERT)
```

Resultado medido: **requests: 5 · cargos: 1 · replays: 4**. El bloqueo de los perdedores varía según la corrida (la latencia de red y el scheduler influyen), pero lo importante es la propiedad: **5 en paralelo → exactamente 1 cargo**.

#### Exp 5 · Crash + reintento: la intención pendiente se retoma

¿Y si el proceso muere **a mitad** del pago — persiste la intención pero cae antes de cobrar? Aquí entra el patrón **write-ahead intent**: escribir la intención (`key + request_hash`, `state='pending'`) y committearla **antes** de hacer el efecto de negocio. Así, un crash deja rastro recuperable.

- **Request 1:** inserta la intención (`state='pending'`), hace `COMMIT` (intención durable) y **⛔ muere antes de cobrar**. El cargo nunca se hizo.
- **Request 2** con la misma clave: el `INSERT ... ON CONFLICT` devuelve 0 filas, lee la fila y encuentra `state='pending'` sin respuesta → **retoma**: reclama la fila (`UPDATE ... WHERE key = ? AND state='pending'`), cobra una vez y deja la fila en `processed`.

El claim es atómico y evita que dos reintentos cobren dos veces:

```sql
UPDATE idempotency_keys SET state='pending'
WHERE key = $1 AND state = 'pending' RETURNING key;  -- rowCount=1 → SOY EL DUEÑO → cobra
```

Resultado medido: **reintento → 201 · resumed=true · cargos totales: 1**. Nada se pierde; el trabajo se retoma exactamente una vez.

---

### Evidencia

| Exp | Estrategia | Requests | Cargos | Replays | 409 | Resumidos | Resultado |
|---|---|---|---|---|---|---|---|
| 1 · naive | sin protección | 2 | **2** | 0 | 0 | 0 | ❌ **DOBLE CARGO** |
| 2 · key | Idempotency-Key + UNIQUE | 2 | **1** | **1** | 0 | 0 | ✅ **EXACTLY-ONCE** · 1 cargo · 1 replay · body idéntico |
| 3 · conflict | request_hash + comparación | 2 | **1** | 0 | **1** | 0 | ✅ **CONFLICTO DETECTADO** · A=201 · B=409 |
| 4 · concurrent | UNIQUE árbitro, 5 sesiones | 5 | **1** | **4** | 0 | 0 | ✅ **CARRERA DETENIDA** · 1 ganador · perdedores 132–150 ms |
| 5 · retry | write-ahead intent + retoma | 2 *(intención + reintento)* | **1** | 0 | 0 | **1** | ✅ **RETOMADO** · intento 1 retomado · reintento 201, sin duplicado |

Configuración común: `POST /payments` con payload `{"amount":100}` (request_hash SHA-256 `4d4bbe59c6aa…`). Corridas verificadas contra PostgreSQL 16 en Docker (`lab-02-pg`). Salidas reales en `docs/output-01-naive.txt` … `docs/output-05-retry.txt`.

**Tests:** 4/4 pass (`npm test`) — la invariante es que **para cualquier clave existe a lo sumo 1 payment**, incluso con replays, payloads conflictivos y 5 duplicados concurrentes. **Typecheck:** limpio (`npm run typecheck`).

---

### Conclusión y aplicación

La lección clave de este laboratorio es contraintuitiva y vale la pena repetirla:

> **Una transacción por sí sola NO basta.** El `BEGIN` / `COMMIT` garantiza atomicidad (todo el bloque se aplica o no se aplica), pero no impide que dos sesiones tomen la misma decisión a partir del mismo estado. Lo que garantiza la idempotencia es el **árbitro `UNIQUE`** de `idempotency_keys`: la exclusión se resuelve dentro de la base, en la misma transacción que cobra, sin locks manuales ni timers en la aplicación.

El resultado global: con clave de idempotencia, **100 % de los casos** (doble envío, payload conflictivo, carrera de 5 sesiones, crash) terminan en **exactamente 1 cargo** — las copias se convierten en replays, los payloads cambiados en 409 y el trabajo pendiente se retoma.

**¿Cuándo usar el patrón?** En toda operación **no idempotente por naturaleza**: cobros y débitos, envío de emails, creación de recursos. Mientras el `request_hash` permita detectar el 409, el patrón generaliza a Payment Intents, webhooks e integraciones de terceros — el mismo invariante de "exactamente una vez" aplicado a nivel de operación de negocio.

---

### Repositorio y guía de uso

Esta publicación no es solo un artículo pedagógico: cada escenario está implementado como **código ejecutable**, con el objetivo de reproducir el problema, probar el patrón y observar los resultados directamente. Las explicaciones están respaldadas por experimentos reproducibles y evidencia real obtenida por ejecución.

Puedes consultar la implementación completa, la ficha técnica, la guía de uso, los experimentos y la evidencia generada desde el repositorio:

**🔗 [github.com/JulioN02/lab-02-idempotency](https://github.com/JulioN02/lab-02-idempotency)**

Para reproducir los resultados localmente:

```bash
docker compose up -d --wait     # PostgreSQL 16 (puerto 55433)
npm install
npm run db:setup                # crea las 6 bases lab_idempotency_* + schema
npm run exp:naive               # Exp 1 → cargo doble (baseline del problema)
npm run exp:key                 # Exp 2 → 1 cargo + replay
npm run exp:conflict            # Exp 3 → 409 + 1 cargo
npm run exp:concurrent          # Exp 4 → 5 sesiones, 1 gana
npm run exp:retry               # Exp 5 → reintento seguro tras crash
npm test                        # invariante: 1 key = máx. 1 payment
npm run evidence                # opcional: regenera docs/output-*.txt
```

Cada experimento usa **su propia base de datos** (`lab_idempotency_*`), así que puedes correrlos en cualquier orden y repetirlos sin contaminación entre escenarios. También puedes abrir el **dashboard interactivo** autocontenido (`docs/dashboard/index.html`) para ver cada escenario con su simulación en vivo corriendo a la par del código.