/* ================= helpers ================= */
const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildRows(article, rows) {
  const grid = $(".sim-grid", article);
  grid.innerHTML = "";
  rows.forEach((r) => {
    const el = document.createElement("div");
    el.className = "r waiting";
    el.id = r.id;
    el.innerHTML = `<div class="r-title">${r.title}</div><div class="r-line">·</div>`;
    grid.appendChild(el);
  });
}
function setRow(article, id, cls, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = "r " + cls;
  $(".r-line", el).textContent = text;
}
function setStat(article, sel, val) {
  const el = $(sel, article);
  if (el) el.textContent = val;
}
function setTxt(article, html) {
  $(".sim-txt", article).innerHTML = html;
}
function setPhase(article, phase, variant) {
  $$(".cline", article).forEach((l) => l.classList.remove("run", "win", "lose"));
  if (!phase) return;
  $$(`.cline[data-phase="${phase}"]`, article).forEach((l) =>
    l.classList.add(variant || "run")
  );
}
function verdict(article, cls, html) {
  const v = $(".sol-verdict", article);
  v.hidden = false;
  v.className = "sol-verdict " + cls;
  v.innerHTML = html;
}

/* ================= sims ================= */
const solRunners = {
  /* 1 · NAIVE */
  "sol-1": async function (article) {
    buildRows(article, [
      { id: "r1", title: "Req 1" },
      { id: "r2", title: "Req 2" },
    ]);
    $(".sol-run", article).disabled = true;
    setTxt(article, "▶ Enviando <b>Request 1</b> (same pedido, amount=100)…");
    await sleep(350);
    setRow(article, "r1", "running", "INSERT payments…");
    setPhase(article, "req1");
    await sleep(600);
    setRow(article, "r1", "win", "INSERT → payment #1 · 201");
    setTxt(article, "Request 2 llega <b>idéntico</b> ~50 ms después…");
    await sleep(400);
    setRow(article, "r2", "running", "INSERT payments (de nuevo)…");
    setPhase(article, "req2");
    await sleep(600);
    setRow(article, "r2", "lose", "INSERT → payment #2 ⚠️ · 201");
    setPhase(article, "both", "lose");
    setStat(article, ".sim-charges", "2");
    setStat(article, ".sim-replays", "0");
    setTxt(article, "Resultado: <b>2 cargos</b> — nada distinguió la copia.");
    verdict(
      article,
      "bad",
      "❌ DOBLE CARGO — 2 cargos para 1 operación <span class='sub'>El segundo INSERT no tiene forma de saber que ya procesó este pedido, porque no hay ninguna clave que lo identifique.</span>"
    );
    const meter = $("#naivePay");
    if (meter) meter.className = "pay-val bad", (meter.textContent = "2");
    $(".sol-run", article).disabled = false;
  },

  /* 2 · IDEMPOTENCY KEY */
  "sol-2": async function (article) {
    buildRows(article, [
      { id: "r1", title: "Req 1 · key = K" },
      { id: "r2", title: "Req 2 · key = K" },
    ]);
    $(".sol-run", article).disabled = true;

    setTxt(article, "▶ Request 1: <b>BEGIN</b> + reservar la clave…");
    await sleep(300);
    setRow(article, "r1", "running", "BEGIN");
    setPhase(article, "begin");
    await sleep(350);
    setRow(article, "r1", "running", "INSERT key K (ON CONFLICT DO NOTHING)");
    setPhase(article, "insert");
    await sleep(550);
    setRow(article, "r1", "win", "1 fila → 🔒 GANA la clave");
    setTxt(article, "Es el ganador → <b>cobra</b> en la misma transacción…");
    setPhase(article, "charge", "win");
    await sleep(500);
    setRow(article, "r1", "win", "INSERT payments → payment #1");
    setTxt(article, "Guarda la respuesta en la fila y hace COMMIT…");
    setPhase(article, "store", "win");
    await sleep(450);
    setRow(article, "r1", "win", "UPDATE state='processed' · 201");
    setPhase(article, "commit", "win");
    await sleep(400);
    setTxt(article, "▶ Request 2 (misma clave, ~50 ms después):");
    setRow(article, "r2", "running", "INSERT key K → 0 filas (UNIQUE lo bloqueó)");
    setPhase(article, "insert", "lose");
    await sleep(600);
    setRow(article, "r2", "lose", "0 filas → REPLAY · 201 (body idéntico)");
    setPhase(article, "replay", "lose");
    setStat(article, ".sim-charges", "1");
    setStat(article, ".sim-replays", "1");
    setTxt(article, "Resultado: <b>1 cargo</b> + 1 replay de la misma respuesta.");
    verdict(
      article,
      "good",
      "✅ EXACTLY-ONCE — 1 cargo · 1 replay del 201 original <span class='sub'>La UNIQUE devolvió la segunda copia a la fila existente; sin nuevo INSERT en payments.</span>"
    );
    const meter = $("#idemPay");
    if (meter) meter.className = "pay-val ok", (meter.textContent = "1");
    $(".sol-run", article).disabled = false;
  },

  /* 3 · CONFLICTO */
  "sol-3": async function (article) {
    buildRows(article, [
      { id: "r1", title: "Req A · key K · $100" },
      { id: "r2", title: "Req B · key K · $9999" },
    ]);
    $(".sol-run", article).disabled = true;

    setTxt(article, "▶ Request A: <b>{ amount: 100 }</b> gana la clave…");
    await sleep(350);
    setRow(article, "r1", "running", "INSERT key K (hashA)");
    setPhase(article, "hash");
    await sleep(500);
    setRow(article, "r1", "win", "1 fila → gana · payment #1 · 201");
    setPhase(article, "store", "win");
    await sleep(500);
    setTxt(article, "▶ Request B: MISMA clave K, pero <b>{ amount: 9999 }</b> → 0 filas");
    setRow(article, "r2", "running", "INSERT → 0 filas · SELECT request_hash");
    setPhase(article, "compare", "lose");
    await sleep(600);
    setRow(article, "r2", "conflict", "hashB ≠ hashA → ROLLBACK · 409");
    setStat(article, ".sim-charges", "1");
    setStat(article, ".sim-409", "1");
    setTxt(article, "Resultado: <b>409 Conflict</b> · el cargo original queda intacto.");
    verdict(
      article,
      "warn",
      "✅ CONFLICTO DETECTADO — 409 · 1 cargo original intacto <span class='sub'>Misma clave + payload distinto = el cliente reutilizó la clave de otra operación (o un ataque). El servidor no cobra y avisa.</span>"
    );
    $(".sol-run", article).disabled = false;
  },

  /* 4 · CARRERA */
  "sol-4": async function (article) {
    buildRows(
      article,
      ["S1", "S2", "S3", "S4", "S5"].map((s, i) => ({
        id: "r" + (i + 1),
        title: s,
      }))
    );
    $(".sol-run", article).disabled = true;

    setTxt(article, "▶ 5 sesiones lanzan el MISMO POST, MISMA clave, <b>en paralelo</b>…");
    await sleep(250);
    setPhase(article, "insert");
    ["r1", "r2", "r3", "r4", "r5"].forEach((id, i) =>
      setTimeout(() => setRow(article, id, "running", "INSERT key K (ON CONFLICT)…"), i * 120)
    );
    await sleep(900);
    setTxt(article, "La UNIQUE retiene: <b>1</b> inserta la fila… <b>4</b> quedan bloquadas esperando el commit del ganador.");
    setPhase(article, "block");
    setRow(article, "r1", "win", "🔒 GANA · INSERT payments #1");
    await sleep(700);
    setTxt(article, "El ganador cobra, guarda la respuesta y hace COMMIT…");
    setPhase(article, "commit", "win");
    await sleep(550);
    setTxt(article, "Commiteado → las 4 bloqueadas despiertan y REPLAYan el 201…");
    ["r2", "r3", "r4", "r5"].forEach((id, i) =>
      setTimeout(() => setRow(article, id, "lose", "REPLAY · 200 · mismo body"), i * 160)
    );
    await sleep(350);
    setPhase(article, "replay", "lose");
    await sleep(600);
    setStat(article, ".sim-lanes", "5");
    setStat(article, ".sim-charges", "1");
    setStat(article, ".sim-replays", "4");
    setTxt(article, "Resultado: <b>1 cargo</b> · <b>4 replays</b> — cero doble débito bajo carga.");
    verdict(
      article,
      "good",
      "✅ CARRERA DETENIDA — 5 en paralelo → 1 cargo · 4 replays idénticos <span class='sub'>La UNIQUE convirtió el cerrojo del ganador en motivo de espera (blocking), no en doble pago: nadie puede duplicar la fila, ni siquiera bajo concurrencia real.</span>"
    );
    $(".sol-run", article).disabled = false;
  },

  /* 5 · CRASH / REINTENTO */
  "sol-5": async function (article) {
    buildRows(article, [
      { id: "r1", title: "Req 1 · key K" },
      { id: "r2", title: "Req 2 · key K (reintento)" },
    ]);
    $(".sol-run", article).disabled = true;

    setTxt(article, "▶ Request 1: reserva la clave y… <b>CRASHEA a mitad del cobro</b>");
    await sleep(400);
    setRow(article, "r1", "running", "INSERT key K → state='pending'");
    setPhase(article, "pending");
    await sleep(550);
    setRow(article, "r1", "crash", "💥 crash — sin respuesta. La fila quedó 'pending'");
    setTxt(article, "La clave quedó <b>pending</b> · el trabajo no se perdió, se retoma…");
    await sleep(650);
    setTxt(article, "▶ Request 2 (reintento): se <b>toma</b> la fila pending…");
    setPhase(article, "claim");
    setRow(article, "r2", "running", "UPDATE … WHERE state='pending' → 1 fila → dueño");
    await sleep(600);
    setRow(article, "r2", "win", "INSERT payments → payment #1 → state='processed' · 201");
    setPhase(article, "charge", "win");
    await sleep(450);
    setStat(article, ".sim-req1", "crash");
    setStat(article, ".sim-req2", "201");
    setStat(article, ".sim-charges", "1");
    setTxt(article, "Resultado: entregado <b>exactamente una vez</b>, ningún cobro doble.");
    verdict(
      article,
      "good",
      "✅ RETOMADO — el intento 1 (crash) fue retomado por el reintento → 1 cargo · 201 <span class='sub'>La fila 'pending' es el recuerdo de la operación a medio hacer; el claim atómico (UPDATE WHERE state='pending') garantiza que solo un proceso la termina.</span>"
    );
    $(".sol-run", article).disabled = false;
  },
};

/* ================= bind ================= */
$$(".solution").forEach((article) => {
  const btn = $(".sol-run", article);
  btn.addEventListener("click", () => solRunners[article.id](article));
});

$$(".tab-btn").forEach((b) =>
  b.addEventListener("click", () => {
    const code = b.closest(".sol-code");
    $$(".tab-btn", code).forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    $$(".code-view", code).forEach((v) => (v.hidden = v.dataset.lang !== b.dataset.lang));
  })
);