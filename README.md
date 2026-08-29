# LAB-02 — Idempotencia en PostgreSQL (Idempotency)

Laboratorio de ingeniería que demuestra cómo hacer que una operación de pago se ejecute **exactamente una vez** aunque el mismo `POST /payments` llegue varias veces (doble clic, reintento de la red, webhook duplicado). La narrativa completa está en `docs/LAB-02-notion.md` y en el dashboard; este README es la documentación técnica del repo con esa misma estructura narrativa y los resultados medidos reales.

**Estado: ✅ COMPLETO** — código, evidencia real, tests e invariante verificados y documentados.
**Repositorio**: [github.com/JulioN02/lab-02-idempotency](https://github.com/JulioN02/lab-02-idempotency)

---

## La narrativa del laboratorio

### 1 · El problema: el doble cargo 🧨

Un cliente toca **"Pagar"** una sola vez, pero la misma operación llega al servidor varias veces: doble clic de un usuario con la red lenta, un retry HTTP, o un webhook de pagos que entrega dos veces la misma notificación. Si el servidor procesa cada petición tal como llega:

> `1. payment_id=1 · $100` → `2. payment_id=2 · $100`

🧨 **Sin protección → DOBLE CARGO** (2 cargos cuando debía haber 1). El código naive simplemente hace un `INSERT` directo por cada request (`src/exp-01-naive.ts`), ignorando por completo la tabla `idempotency_keys`:

```sql
INSERT INTO payments (amount) VALUES (100) RETURNING id; -- #1
INSERT INTO payments (amount) VALUES (100) RETURNING id; -- #2
```

El argumento clave: **el servidor no puede distinguir "una segunda operación legítima" de "un reintento de la misma operación"** — dos pedidos de `$100` separados por 50 ms parecen dos compras distintas. La **idempotencia** es el principio que resuelve esto: *una operación es idempotente si al ejecutarla una o mil veces produce el mismo y único resultado final*.

### 2 · La solución: Idempotency-Key + UNIQUE 🔑

El cliente genera un identificador único **una vez por cada operación de negocio** — la `Idempotency-Key` — y lo manda en **cada request de ese pedido, incluso en los reintentos**. El servidor guarda la clave en una tabla y **se compromete a procesar la operación a lo sumo una vez por clave**.

La clave es del cliente: **es el único que sabe que el request es el mismo**. El servidor no puede adivinarlo mirando el payload — solo puede reconocer la **clave**, que va atada a la **intención de negocio** (un pedido, una operación). Un doble clic, un retry HTTP o un webhook duplicado de la misma compra reutilizan la misma intención → la misma clave → **1 cargo + 1 replay**.

### 3 · UNIQUE como árbitro 🗄️

La **tentación ingenua** es hacer `SELECT` antes de `INSERT` para ver si la clave existe. Eso es el patrón **read → check → write** — la **condición de carrera**: dos sesiones podrían leer "no existe" a la vez y ambas insertar → 2 cargos. La decisión no puede tomarse sobre una lectura.

Por eso la restricción viene **de la base, no del código de la aplicación** — el árbitro es la `PRIMARY KEY` de `idempotency_keys`:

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

-- Reserva atómica del derecho a cobrar (dentro de una transacción):
--       rowCount == 1   → SOY el ganador → cobro y guardo la respuesta
--   rowCount == 0 → la key ya existía → REPLAY / 409 / retomar
INSERT INTO idempotency_keys (key, request_hash)
VALUES ($1, $2)
ON CONFLICT (key) DO NOTHING
RETURNING key;
```

Tres salidas: **1 fila → gana (cobra)** · **0 filas → replay / 409** · **espera el commit del dueño**. Tras un ganador + un replay, la tabla queda (valores reales de la corrida):

| key | request_hash | state | response_status | response_body |
|---|---|---|---|---|
| `7f3c…3c4d` | `4d4bbe59c6aa…` | `processed` | `201` | `{"payment_id":1,"amount":100}` |

El segundo request no puede crear otra fila con la misma key: la UNIQUE lo devuelve a leer la fila existente. `request_hash` coincide → **replay** · difiere → **409 Conflict** · quedó `pending` → **retomar**.

### 4 · Situaciones a tener en cuenta

**Conflicto clave-payload → 409.** El request A gana la clave K con `amount=100` → 201; el request B reutiliza la clave K pero con `amount=9999`; el `request_hash` difiere → **409 Conflict**, el cargo original queda intacto (error del cliente o ataque de replay). → **✅ CONFLICTO DETECTADO — 409 · 1 cargo original intacto**.

**Carrera de 5 sesiones, la UNIQUE retiene.** 5 sesiones concurrentes insertan la misma clave a la vez (webhook disparado 5 veces, retry-loop, sobrecarga). PostgreSQL garantiza **a nivel motor** que solo un INSERT gana y los demás esperan o fallan. La app **no decide nada: la base decide** — un chequeo en carrera se convierte en una propiedad atómica garantizada, sin locks manuales ni reintentos. Se midió el bloqueo real de los perdedores en el `INSERT`: **81–84 ms** (variabilidad 76–88 ms entre corridas). → **✅ CARRERA DETENIDA — 5 en paralelo → 1 cargo · 4 replays idénticos**.

**Crash + Reintento (Delivery).** El request 1 reserva la clave (`state='pending'`) y el proceso muere antes de responder (crash simulado). El request 2, con la misma clave, encuentra la fila en `pending`, la **toma** y cobra. Nada se pierde; el trabajo se retoma exactamente una vez. El claim es atómico:

```sql
UPDATE idempotency_keys SET state='pending'
WHERE key=K AND state='pending' RETURNING key;  -- rowCount=1 → SOY EL DUEÑO → cobra + 'processed' → 201
```

→ **✅ RETOMADO — el intento 1 (crash) fue retomado por el reintento → 1 cargo · 201**.

### 5 · Conclusiones

- **🎯 El resultado**: naive = 2 pedidos → 2 cargos. Con clave, **100 % de los casos** (doble envío, 409, carrera 5v, crash) terminan en **exactamente 1 cargo** — las copias se convierten en replays, los payloads cambiados en 409 y el trabajo pendiente se retoma.
- **💡 Por qué funciona**: el árbitro es la **constraint UNIQUE** de `idempotency_keys`, que decide en **fila espejo** (insertar o bloquear) dentro de la base y en la **misma transacción que cobra**. La capa de aplicación no necesita locks ni timers — la exclusión es atómica y a prueba de carreras.
- **🧱 Cuándo usar claves de idempotencia**: operaciones **no-idempotentes por naturaleza** — cobros, débitos, envío de emails, creación de recursos. Mientras el `request_hash` permita detectar 409, el patrón generaliza a Payment Intents, webhooks e integraciones de terceros.

---

## El flujo canónico del handler (`src/handler.ts`)

`handlePayment(client, key, payload, trace, opts)` — **todo dentro de UNA transacción**:

1. `request_hash = SHA-256(payload canónico)` · `BEGIN`
2. `INSERT INTO idempotency_keys (key, request_hash) ON CONFLICT (key) DO NOTHING RETURNING key`
3. `rowCount === 1` → **GANADOR**: cobra (`INSERT INTO payments`), guarda `state/response_status/response_body` en la fila de la clave y `COMMIT` (libera el conflicto).
4. `rowCount === 0` → la clave ya existe (el `INSERT` se bloqueó hasta el commit del ganador): `SELECT` de la fila → `ROLLBACK` (esta sesión no escribe nada).
   - `request_hash` **distinto** → **409 Conflict**
   - `request_hash` **igual** → **REPLAY** de la respuesta guardada (mismo status y body)
   - `state='pending'` (sin respuesta) → **retoma** con `UPDATE ... WHERE state='pending'` (exp 5)

---

## Requisitos mínimos

| Dependencia | Versión | Por qué |
|---|---|---|
| **Node.js** | **>= 26** | Ejecuta los `.ts` directamente (*type-stripping*, sin build ni `tsx`) |
| **Docker** + Compose | cualquier versión reciente | Levanta el PostgreSQL 16 del laboratorio (`postgres:16`, contenedor `lab-02-pg`) |
| **PostgreSQL local** *(alternativa)* | 14+ | Si no querés Docker: el lab funciona igual apuntando a un PG local vía variables de entorno |

### Dependencias npm

Solo una dependencia en runtime y tres de desarrollo (sin frameworks, sin build):

```
dependencies:    pg            # cliente PostgreSQL
devDependencies: typescript   # typecheck (tsc --noEmit)
                 @types/node
                 @types/pg
```

---

## Guía de usuario

### 1 · Puesta en marcha (una vez por sesión)

```bash
docker compose up -d --wait     # PostgreSQL 16 (puerto 55433) + healthcheck
npm install                     # instala `pg` y las devDependencies
npm run db:setup                # crea las 6 bases lab_idempotency_* + schema
```

Arquitectura: cada request es un `pg.Client` propio → una sesión PostgreSQL independiente, igual que "dos procesos POSTeando a la vez". Cada estrategia corre sobre **su propia base** (`lab_idempotency_[naive|key|conflict|concurrent|retry|test]`) para que ningún experimento contamine a otro.

```
┌──────────────────────────────────────────────────┐
│  Node 26 (CLI) — 1 sesión pg.Client por request  │
│  (los 5 requests del exp 4 corren en paralelo)   │
│  exp-01-naive · exp-02-key · exp-03-conflict     │
│  exp-04-concurrent · exp-05-retry                │
└──────────────────────┬───────────────────────────┘
                       │ TCP localhost:55433 (pg)
┌──────────────────────▼───────────────────────────┐
│  Docker · postgres:16 · contenedor lab-02-pg     │
│  volumen ./pgdata (datos, gitignored)            │
│  ┌────────────────────────────────────────────┐  │
│  │  6 bases lab_idempotency_*                │  │
│  │  naive · key · conflict · concurrent ·    │  │
│  │  retry · test                             │  │
│  └────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────┘
```

### 2 · Correr los experimentos

Cada comando resetea su propia base y ejecuta el escenario:

```bash
npm run exp:naive       # Exp 1 → cargo doble (baseline del problema)
npm run exp:key         # Exp 2 → 1 cargo + replay
npm run exp:conflict    # Exp 3 → 409 + 1 cargo
npm run exp:concurrent  # Exp 4 → 5 sesiones, 1 gana
npm run exp:retry       # Exp 5 → reintento seguro tras crash
```

> Podés correrlos en cualquier orden y repetirlos: cada uno usa **su propia base** de datos. No hace falta ejecutarlos de a uno: cada uno escribe solo en la suya, en cualquier orden.

### 3 · Verificación

```bash
npm test               # invariante: 1 key = máx. 1 payment (4/4 pass)
npm run typecheck      # tsc --noEmit (TypeScript strict, limpio)
```

### 4 · Regenerar la evidencia (opcional)

Los archivos `docs/output-*.txt` están gitignored (se regeneran; no se versionan):

```bash
npm run evidence       # re-ejecuta los 5 experimentos + npm test → docs/output-*.txt
```

### 5 · Dashboard visual (opcional)

`docs/dashboard/` es una visualización **autocontenida** (un **carpeta** con `index.html` + `style.css` + `app.js`, HTML/CSS/JS puro, sin dependencias externas ni build — se abre directo en el navegador, incluso offline): la narrativa del laboratorio (problema → solución → árbitro → situaciones → conclusiones) con simuladores de cada escenario corriendo a la par del código, trazas, KPIs, veredictos y la tabla de evidencia real.

```bash
xdg-open docs/dashboard/index.html
```

### 6 · Limpieza

```bash
npm run db:reset     # DROP + recrea las 6 bases (sin tocar el contenedor)
npm run db:down      # apaga el contenedor PostgreSQL
```

---

## Usar un PostgreSQL local en vez de Docker

Exportá las variables antes de cualquier comando (ej. socket unix + peer auth):

```bash
export LAB_PGHOST=/var/run/postgresql
export LAB_PGPORT=5432
export LAB_PGUSER=tu_usuario
# opcional: export LAB_PGPASSWORD=...
npm run db:setup     # y anteponé las mismas envs a cada npm run exp:*
```

| Variable | Default (Docker) | Descripción |
|---|---|---|
| `LAB_PGHOST` | `localhost` | Host o socket del servidor |
| `LAB_PGPORT` | `55433` | Puerto |
| `LAB_PGUSER` | `postgres` | Usuario |
| `LAB_PGPASSWORD` | `lab` | Password (coincide con el compose) |

---

## Estructura del repositorio

```
lab-02-idempotency/
├── docker-compose.yml        # postgres:16 · puerto 55433 · volumen ./pgdata · contenedor lab-02-pg
├── package.json              # scripts: exp:* (5), db:*, evidence, test, typecheck
├── tsconfig.json             # TS strict + erasableSyntaxOnly (type-stripping)
├── .gitignore                # node_modules, pgdata, docs/output-*.txt, docs/LAB-02-notion.md
├── migrations/
│   └── 001_schema.sql        # payments + idempotency_keys (PRIMARY KEY = árbitro)
├── src/
│   ├── db.ts                 # conexión (env-overridable) + 6 bases + resetPayments/countPayments
│   ├── setup.ts              # crea/dropea las 6 bases y aplica el schema (--fresh)
│   ├── util.ts               # requestHash (SHA-256 canónico) + sleep + reporter de trazas
│   ├── handler.ts            # handlePayment canónico: INSERT ON CONFLICT → gana/replay/409/retoma
│   ├── exp-01-naive.ts       # Exp 1 · cargo doble sin claves
│   ├── exp-02-key.ts         # Exp 2 · clave UNIQUE → 1 cargo + replay
│   ├── exp-03-conflict.ts    # Exp 3 · misma key + payload distinto → 409
│   ├── exp-04-concurrent.ts  # Exp 4 · 5 sesiones concurrentes → 1 gana, 4 replay
│   └── exp-05-retry.ts       # Exp 5 · state='pending' → retoma (write-ahead intent)
├── tests/
│   └── idempotency.test.ts   # invariante 1 key = max 1 payment (4 tests)
└── docs/
    ├── output-01-naive.txt   # evidencia capturada (gitignored, se regenera con npm run evidence)
    ├── output-02-key.txt
    ├── output-03-conflict.txt
    ├── output-04-concurrent.txt
    ├── output-05-retry.txt
    ├── output-test.txt
    ├── LAB-02-notion.md      # la narrativa del usuario (fuente de verdad, gitignored)
    └── dashboard/            # dashboard interactivo autocontenido
        ├── index.html
        ├── style.css
        └── app.js
```

---

## Resultados medidos (evidencia)

Configuración común: `POST /payments` con payload `{"amount":100}` (request_hash SHA-256 `4d4bbe59c6aa…`). Corridas verificadas contra el PostgreSQL 16 en Docker (`lab-02-pg`):

| Exp | Estrategia | Requests | Cargos | Replays | 409 | Resumidos | Resultado |
|---|---|---|---|---|---|---|---|
| 1 · naive | sin protección | 2 | **2** | 0 | 0 | 0 | ❌ **DOBLE CARGO** |
| 2 · key | Idempotency-Key + UNIQUE | 2 | **1** | **1** | 0 | 0 | ✅ **EXACTLY-ONCE** · 1 cargo · 1 replay · body idéntico |
| 3 · conflict | request_hash + comparación | 2 | **1** | 0 | **1** | 0 | ✅ **CONFLICTO DETECTADO** · A=201 · B=409 |
| 4 · concurrent | UNIQUE árbitro, 5 sesiones | 5 | **1** | **4** | 0 | 0 | ✅ **CARRERA DETENIDA** · 1 ganador · perdedores 81–84 ms |
| 5 · retry | write-ahead intent + retoma | 2 *(intención + reintento)* | **1** | 0 | 0 | **1** | ✅ **RETOMADO** · intento 1 retomado · reintento 201, sin duplicado |

Detalle del exp 4 (lo que muestra la traza real): request 1 (ganador) `81 ms` · requests 2–5 (perdedores) `83 / 84 / 81 / 81 ms` → bloqueo medido **81–84 ms** esperando el commit del ganador en el `INSERT` antes de hacer replay (variabilidad por corrida: **76–88 ms**).

**Tests**: **4/4 pass** (`npm test`) — la invariante es que **para cualquier key existe a lo sumo 1 payment**, incluso con replays, payloads conflictivos y N=5 duplicados concurrentes. **Typecheck**: limpio (`npm run typecheck`).

---

## Notas y troubleshooting

- **El puerto es 55433**: el contenedor del lab es `lab-02-pg` y publica PostgreSQL en el puerto **55433** (no estándar, elegido para no chocar con PostgreSQL locales ni con otros servicios en `55432`).
- **Permisos de `pgdata/`**: los datos del contenedor viven en la carpeta del repo pero no se versionan (`gitignore`). Si el volumen queda con ownership/permisos extraños y el contenedor no arranca, corregí el ownership o recrealo: `docker compose down` → borrar `pgdata/` → `docker compose up -d --wait`.
- **`npm run db:setup` requiere el servidor arriba**: con Docker, `docker compose up -d --wait` primero (espera el healthcheck). Sin Docker, exportá las `LAB_PG*` apuntando al PostgreSQL local.
- **La tabla `payments` no tiene `CHECK` anti-doble-cargo a propósito**: el lab tiene que *mostrar* el cargo doble silencioso del escenario naive (2 filas para 1 operación), no convertirlo en error de constraint. El escenario naive simplemente ignora la tabla `idempotency_keys` en su código. Documentado en `migrations/001_schema.sql`.
- **`node --test` sin argumentos**: pasar `tests/` como ruta falla; el script `test` ya lo invoca sin argumentos.
- **Colores en la terminal**: el reporter pinta con ANSI solo cuando stdout es una TTY; si redirigís la salida (`>` a un archivo), el archivo queda en texto plano sin códigos de escape.
- **El bloqueo del exp 4 varía por corrida**: medido 81–84 ms en la corrida registrada, pero el rango observado entre corridas fue de 76–88 ms — es esperable (latencia de red/scheduler).
- **Orden de ejecución**: cada experimento usa **su propia base** (`lab_idempotency_*`), así que podés correrlos en cualquier orden e incluso en paralelo sin que se pisen. Cada corrida resetea solo su base.

---

## Cómo se conecta con el plan

LAB-02 alimenta directamente el módulo de **Inventory & Stock Management**: la consistencia de los movimientos de stock (ingresos, egresos, ajustes) exige que una misma instrucción nunca se aplique dos veces. El patrón de clave de idempotencia aprendido acá es la base para que eventos como "entrada de mercadería" o "ajuste de inventario" sean seguros bajo reintentos de clientes, webhooks o doble envío — el mismo invariante de "exactamente una vez" aplicado ahora a nivel de operación de negocio.

La combinación de capas con el resto del plan:

- **El dato frente a la carrera** — stock consistente con sentencia atómica / row lock: el perdedor se bloquea esperando el COMMIT del dueño, en lugar de decidir sobre una lectura vieja (patrón `read → check → write`).
- **LAB-02 (idempotencia)** protege el **duplicado** a nivel operación — clave de idempotencia (`UNIQUE` + `ON CONFLICT`).
- **Los abortos** — reintento con backoff cuando el efecto no se confirmó; el `state='pending'` es el estado persistido que permite *retomar*.

---

## Criterio de completado

- [x] **✅ Requisitos documentados** — Node >= 26 (type-stripping) + PostgreSQL 16 (Docker 55433 o local por env vars)
- [x] **✅ Problema e hipótesis** — doble cargo por reintentos/doble clic/webhooks duplicados definido en este README
- [x] **✅ 5 experimentos implementados y ejecutados** — naive, key+UNIQUE, conflict 409, concurrent, retry (exp-01…exp-05)
- [x] **✅ Estado = complete**
- [x] **✅ Mediciones con evidencia real** — `docs/output-01-naive.txt` … `docs/output-05-retry.txt` + `output-test.txt`
- [x] **✅ Invariante verificado con tests** — 1 key = máx. 1 payment (4/4 pass en `npm test`)
- [x] **✅ Typecheck limpio** — `npm run typecheck` sin errores
- [x] **✅ Handler canónico documentado** — `src/handler.ts`: INSERT ON CONFLICT → gana/replay/409/retoma en una sola transacción
- [x] **✅ Dashboard** — `docs/dashboard/index.html` (carpeta con index.html + style.css + app.js, autocontenido)
- [x] **✅ Vínculo con el plan** — conexión con Inventory & Stock Management (consistencia: duplicados, carreras y reintentos)