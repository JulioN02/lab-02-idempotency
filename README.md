# LAB-02 — Idempotencia en PostgreSQL (Idempotency)

Laboratorio de ingeniería que demuestra la **idempotencia de pagos**: cómo lograr que un `POST /payments` se ejecute **exactamente una vez** (1 único cargo) aunque el mismo request llegue varias veces (doble clic, reintento de red, webhook duplicado). El árbitro de la decisión es la **constraint UNIQUE** de la tabla `idempotency_keys`: 5 requests concurrentes con la misma clave terminan en **1 cargo + 4 replays**, nunca en 5 cargos.

- **Dashboard interactivo (explicación general)**: https://julion02.github.io/lab-02-idempotency/
- **Artículo del blog (narrativa completa)**: [`LAB-02 — Idempotencia (Blog, laboratorio).md`](LAB-02 — Idempotencia (Blog, laboratorio).md)
- **Repositorio**: [github.com/JulioN02/lab-02-idempotency](https://github.com/JulioN02/lab-02-idempotency)

> **Estado**: ✅ Completado — implementado, medido y verificado (5 experimentos · 4/4 tests · typecheck limpio).
>
> Este README es la **guía técnica** del laboratorio. La **explicación general** (problema → solución → árbitro → situaciones → conclusiones) vive en el dashboard (GitHub Pages) y en el artículo del blog.

---

## Requisitos mínimos

| Dependencia | Versión | Por qué |
|---|---|---|
| **Node.js** | **>= 26** | Ejecuta los `.ts` directamente (*type-stripping*, sin build ni `tsx`) |
| **Docker** + Compose | cualquier versión reciente | Levanta el PostgreSQL 16 del laboratorio (`postgres:16`, contenedor `lab-02-pg`) |
| **PostgreSQL local** *(alternativa)* | 14+ | Si no quieres Docker: el lab funciona igual apuntando a un PG local vía variables de entorno |

### Dependencias npm

Solo una dependencia en runtime y tres de desarrollo (sin frameworks, sin build):

```
dependencies:    pg            # cliente PostgreSQL
devDependencies: typescript   # typecheck (tsc --noEmit)
                 @types/node
                 @types/pg
```

---

## Qué hace

El laboratorio reproduce el **doble cargo** (double charge): un cliente toca "Pagar" una sola vez, pero la misma operación llega al servidor varias veces. Cada experimento protege (o no) esa operación con una estrategia distinta y mide cuántos cargos terminan ocurriendo:

| Exp | Estrategia | Qué demuestra |
|---|---|---|
| 1 · naive | sin claves de idempotencia | 2 requests idénticos → **2 cargos** (el problema) |
| 2 · key | `Idempotency-Key` + UNIQUE | misma key + mismo payload → **1 cargo + 1 replay** |
| 3 · conflict | comparación de `request_hash` | misma key + payload distinto → **409 + 1 cargo** |
| 4 · concurrent | UNIQUE como árbitro | 5 sesiones a la vez → **1 gana, 4 replay** |
| 5 · retry | write-ahead intent + retoma | crash a mitad → el reintento **retoma** el cargo |

Cada estrategia corre sobre **su propia base** (`lab_idempotency_[naive|key|conflict|concurrent|retry|test]`) para que ningún experimento contamine a otro. Los resultados se capturan en `docs/output-*.txt` (texto plano, sin códigos ANSI) y se resumen en una tabla al final de este README.

---

## Cómo funciona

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

### El flujo canónico del handler (`src/handler.ts`)

`handlePayment(client, key, payload, trace, opts)` — todo dentro de **UNA transacción**:

1. `request_hash = SHA-256(payload canónico)` · `BEGIN`
2. `INSERT INTO idempotency_keys (key, request_hash) ON CONFLICT (key) DO NOTHING RETURNING key`
3. `rowCount === 1` → **GANADOR**: cobra (`INSERT INTO payments`), guarda `state / response_status / response_body` en la fila de la clave y `COMMIT` (libera el conflicto).
4. `rowCount === 0` → la clave ya existe (el `INSERT` se bloqueó hasta el commit del ganador): `SELECT` de la fila → `ROLLBACK` (esta sesión no escribe nada).
   - `request_hash` **distinto** → **409 Conflict**
   - `request_hash` **igual** → **REPLAY** de la respuesta guardada (mismo status y body)
   - `state='pending'` (sin respuesta) → **retoma** con `UPDATE ... WHERE state='pending'` (exp 5)

Puntos clave del diseño:

- **Una sesión por request**: cada request es un `pg.Client` independiente → reproduce fielmente el caso "dos procesos POSTeando a la vez" (conexiones y snapshots separados).
- **El árbitro es la base, no la app**: la `PRIMARY KEY` de `idempotency_keys` decide (insertar o bloquear) dentro de la misma transacción que cobra — sin locks manuales ni timers.
- **Ventana deliberada en exp 4**: un `sleep(40 ms)` entre reservar la clave y cobrar ensancha la carrera para que los perdedores queden bloqueados en el `INSERT` y sea observable.
- **Reporter integrado**: cada request produce una traza (INPUT → DECISIÓN → OUTPUT → RESULTADO) y la corrida termina con un resumen. Los colores ANSI se aplican solo en terminal (TTY); la salida redirigida a archivo queda en texto plano.
- **Setup automático**: `npm run db:setup` crea las 6 bases y aplica el schema (`migrations/001_schema.sql`); `npm run db:reset` las destruye y recrea desde cero.

---

## Guía de usuario

### 1 · Puesta en marcha (una vez por sesión)

```bash
docker compose up -d --wait     # PostgreSQL 16 (puerto 55433) + healthcheck
npm install                     # instala `pg` y las devDependencies
npm run db:setup                # crea las 6 bases lab_idempotency_* + schema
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

> Puedes correrlos en cualquier orden y repetirlos: cada uno usa **su propia base** de datos. No hace falta ejecutarlos de a uno: cada uno escribe solo en la suya.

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

### 5 · Dashboard visual (explicación general)

El dashboard es la **página principal del repositorio**, servida por GitHub Pages: una explicación interactiva del laboratorio — el problema del doble cargo, la solución con `Idempotency-Key` + UNIQUE, los 5 escenarios con simuladores corriendo a la par del código, la tabla de evidencia real y la conclusión. No requiere build ni instalación:

- **Dashboard**: https://julion02.github.io/lab-02-idempotency/
- **Artículo del blog (narrativa completa)**: [`LAB-02 — Idempotencia (Blog, laboratorio).md`](LAB-02 — Idempotencia (Blog, laboratorio).md)

### 6 · Limpieza

```bash
npm run db:reset     # DROP + recrea las 6 bases (sin tocar el contenedor)
npm run db:down      # apaga el contenedor PostgreSQL
```

---

## Usar un PostgreSQL local en vez de Docker

Exporta las variables antes de cualquier comando (ej. socket unix + peer auth):

```bash
export LAB_PGHOST=/var/run/postgresql
export LAB_PGPORT=5432
export LAB_PGUSER=tu_usuario
# opcional: export LAB_PGPASSWORD=...
npm run db:setup     # y antepón las mismas envs a cada npm run exp:*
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
├── .gitignore                # node_modules, pgdata, docs/output-*.txt
├── "LAB-02 — Idempotencia (Blog, laboratorio).md"  # narrativa completa (blog)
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
    ├── index.html            # dashboard — página principal (GitHub Pages)
    └── output-*.txt          # evidencia capturada (gitignored, se regenera con npm run evidence)
```

---

## Resultados medidos (evidencia)

Configuración común: `POST /payments` con payload `{"amount":100}` (request_hash SHA-256 `4d4bbe59c6aa…`). Corridas verificadas contra el PostgreSQL 16 en Docker (`lab-02-pg`):

| Exp | Estrategia | Requests | Cargos | Replays | 409 | Resumidos | Resultado |
|---|---|---|---|---|---|---|---|
| 1 · naive | sin protección | 2 | **2** | 0 | 0 | 0 | ❌ **DOBLE CARGO** |
| 2 · key | Idempotency-Key + UNIQUE | 2 | **1** | **1** | 0 | 0 | ✅ **EXACTLY-ONCE** · 1 cargo · 1 replay · body idéntico |
| 3 · conflict | request_hash + comparación | 2 | **1** | 0 | **1** | 0 | ✅ **CONFLICTO DETECTADO** · A=201 · B=409 |
| 4 · concurrent | UNIQUE árbitro, 5 sesiones | 5 | **1** | **4** | 0 | 0 | ✅ **CARRERA DETENIDA** · 1 ganador · perdedores 132–150 ms |
| 5 · retry | write-ahead intent + retoma | 2 *(intención + reintento)* | **1** | 0 | 0 | **1** | ✅ **RETOMADO** · intento 1 retomado · reintento 201, sin duplicado |

Detalle del exp 4 (lo que muestra la traza real): request 5 (ganador) `99 ms` · requests 1–4 (perdedores) `132 / 138 / 140 / 150 ms` → bloqueo medido **132–150 ms** esperando el commit del ganador en el `INSERT` antes de hacer replay. **Nota**: el tiempo varía por corrida (rango observado: **72–150 ms**, depende de latencia de red/scheduler); la invariante se mantiene en todas: **1 cargo · 4 replays**.

**Tests**: **4/4 pass** (`npm test`) — la invariante es que **para cualquier key existe a lo sumo 1 payment**, incluso con replays, payloads conflictivos y N=5 duplicados concurrentes. **Typecheck**: limpio (`npm run typecheck`).

---

## Notas y troubleshooting

- **Error de conexión al correr un experimento**: primero `npm run db:setup` (crea las bases) y verifica `docker ps` — el contenedor `lab-02-pg` debe estar *healthy*. Si usas PG local, revisa las variables `LAB_PG*`.
- **El puerto es 55433**: el contenedor del lab publica PostgreSQL en el puerto **55433** (no estándar, elegido para no chocar con PostgreSQL locales ni con otros servicios en `55432`).
- **Permisos de `pgdata/`**: los datos del contenedor viven en la carpeta del repo pero no se versionan (`gitignore`). Si el volumen queda con ownership/permisos extraños y el contenedor no arranca, corrige el ownership o recréalo: `docker compose down` → borrar `pgdata/` → `docker compose up -d --wait`.
- **La tabla `payments` no tiene `CHECK` anti-doble-cargo a propósito**: el lab tiene que *mostrar* el cargo doble silencioso del escenario naive (2 filas para 1 operación), no convertirlo en error de constraint. Documentado en `migrations/001_schema.sql`.
- **`node --test` sin argumentos**: pasar `tests/` como ruta falla; el script `test` ya lo invoca sin argumentos.
- **Colores en la terminal**: el reporter pinta con ANSI solo cuando stdout es una TTY; si rediriges la salida (`>` a un archivo), el archivo queda en texto plano sin códigos de escape.
- **El bloqueo del exp 4 varía por corrida**: medido **132–150 ms** en la corrida registrada, pero el rango observado entre corridas fue de **72–150 ms** — es esperable (latencia de red/scheduler). El invariante (1 cargo · 4 replays) no cambia.
- **Orden de ejecución**: cada experimento usa **su propia base** (`lab_idempotency_*`), así que puedes correrlos en cualquier orden e incluso en paralelo sin que se pisen. Cada corrida resetea solo su base.