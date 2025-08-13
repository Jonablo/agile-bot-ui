import { useEffect, useMemo, useState } from "react";

/* =========================
   Tipos
   ========================= */

type Accion = "qa" | "generate" | "revise" | "send_for_review";

type BacklogItem = { titulo: string; breve_objetivo: string };

type QAAsk = { estado: "se_necesita_aclaracion"; pregunta: string; razon?: string };

type QAClassificacionBase = {
  razon?: string;
  followup_question?: string | null;
  backlog?: BacklogItem[];
  passthrough?: { id: string | null; mensaje: string };
};
type QAClassificacion =
  | (QAClassificacionBase & {
      clasificacion: "minor_change" | "major_change" | "epic_step";
    })
  | (QAClassificacionBase & {
      clasificacion: "epic_ready";
      backlog: BacklogItem[];
    });

type TestStep = { criterio?: string; pasos?: string[]; resultado_esperado?: string };

type HistoriaResponse = {
  id?: string;
  historia?: string;
  criterios?: string[];
  pruebas?: Array<string | TestStep>;
  racional?: string;
};

type SendForReviewResponse = {
  ok?: boolean;
  id?: string;
  sent_to?: string;
  message?: string;
  historia?: string;
  criterios?: string[] | string; // puede venir como string JSON desde la sheet
  pruebas?: Array<string | TestStep> | string; // idem
  racional?: string;
};

type N8nTextWrapper = { text: string };
type APIArray = Array<Record<string, unknown> | N8nTextWrapper>;

type APIResponse =
  | QAAsk
  | QAClassificacion
  | HistoriaResponse
  | SendForReviewResponse
  | APIArray
  | Record<string, unknown>
  | string;

/* ===== Toasts ===== */

type ToastKind = "success" | "error" | "info";
type Toast = { id: string; kind: ToastKind; message: string };

/* =========================
   Type guards
   ========================= */
function isQAAsk(v: unknown): v is QAAsk {
  return typeof v === "object" && v !== null && (v as QAAsk).estado === "se_necesita_aclaracion";
}
function isQAReady(v: unknown): v is Extract<QAClassificacion, { clasificacion: "epic_ready" }> {
  return typeof v === "object" && v !== null && (v as QAClassificacion).clasificacion === "epic_ready";
}
function isHistoria(v: unknown): v is HistoriaResponse {
  if (typeof v !== "object" || v === null) return false;
  const h = v as HistoriaResponse;
  return Boolean(h.historia || h.criterios || h.pruebas);
}
function isSendForReviewOk(v: unknown): v is SendForReviewResponse {
  return typeof v === "object" && v !== null && (v as SendForReviewResponse).ok === true;
}

/* =========================
   UI helpers
   ========================= */
const ACTIONS: Array<{ key: Accion; title: string; desc: string; emoji: string }> = [
  { key: "qa", title: "Preguntas (Q/A)", desc: "Clasifica, pide aclaración o desfragmenta épicas.", emoji: "💬" },
  { key: "generate", title: "Generar historia", desc: "Crea historia + criterios + pruebas desde texto.", emoji: "✨" },
  { key: "revise", title: "Revisar / Ajustar", desc: "Aplica cambios a una historia existente (ID).", emoji: "🛠️" },
  { key: "send_for_review", title: "Enviar a revisión", desc: "Notifica al revisor/PO humano (ID).", emoji: "📤" },
];

/* =========================
   Helpers
   ========================= */
async function postToBot(url: string, payload: unknown): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.text();
}

function parseApiResponse(text: string): APIResponse {
  try {
    return JSON.parse(text) as APIResponse;
  } catch {
    const cleaned = text.replace(/^```json\s*/i, "").replace(/```$/i, "");
    try {
      return JSON.parse(cleaned) as APIResponse;
    } catch {
      return text;
    }
  }
}

/* ===== Toast UI (inline) ===== */

function ToastList({
  toasts,
  onClose,
}: {
  toasts: Toast[];
  onClose: (id: string) => void;
}) {
  return (
    <div className="fixed top-4 right-4 z-50 space-y-2">
      {toasts.map((t) => {
        const base =
          "pointer-events-auto flex items-start gap-3 rounded-xl px-4 py-3 shadow-lg border";
        const palette =
          t.kind === "success"
            ? "bg-emerald-50 border-emerald-200 text-emerald-900"
            : t.kind === "error"
            ? "bg-rose-50 border-rose-200 text-rose-900"
            : "bg-slate-50 border-slate-200 text-slate-900";
        const icon =
          t.kind === "success" ? "✅" : t.kind === "error" ? "⚠️" : "ℹ️";
        return (
          <div key={t.id} className={`${base} ${palette} max-w-[420px]`}>
            <span className="text-xl leading-none">{icon}</span>
            <div className="text-sm">{t.message}</div>
            <button
              className="ml-auto text-slate-500 hover:text-slate-700"
              onClick={() => onClose(t.id)}
              aria-label="Cerrar"
              title="Cerrar"
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}

/* =========================
   Componente
   ========================= */
export default function App() {
  /* estado principal */
  const [accion, setAccion] = useState<Accion>("qa");
  const [id, setId] = useState<string>("");
  const [mensaje, setMensaje] = useState<string>("");

  /* api url con memoria */
  const [apiUrl, setApiUrl] = useState<string>("/api-bot/webhook/bot/user");
  useEffect(() => {
    const saved = localStorage.getItem("bot_api_url");
    if (saved) setApiUrl(saved);
  }, []);
  useEffect(() => {
    localStorage.setItem("bot_api_url", apiUrl);
  }, [apiUrl]);

  /* IDs recientes */
  const [recentIds, setRecentIds] = useState<string[]>([]);
  useEffect(() => {
    const saved = localStorage.getItem("recent_ids");
    if (saved) setRecentIds(JSON.parse(saved));
  }, []);
  function rememberId(newId: string) {
    if (!newId) return;
    setRecentIds((prev) => {
      const next = [newId, ...prev.filter((x) => x !== newId)].slice(0, 5);
      localStorage.setItem("recent_ids", JSON.stringify(next));
      return next;
    });
  }

  /* request/response ui */
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState<APIResponse | null>(null);

  /* toasts */
  const [toasts, setToasts] = useState<Toast[]>([]);
  function pushToast(kind: ToastKind, message: string, ms = 3500) {
    const t: Toast = { id: `${Date.now()}-${Math.random()}`, kind, message };
    setToasts((prev) => [...prev, t]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((x) => x.id !== t.id));
    }, ms);
  }
  function closeToast(idToast: string) {
    setToasts((prev) => prev.filter((x) => x.id !== idToast));
  }

  const canSubmit = useMemo<boolean>(() => {
    if (!mensaje.trim()) return false;
    if ((accion === "revise" || accion === "send_for_review") && !id.trim()) return false;
    return true;
  }, [accion, id, mensaje]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setRaw(null);

    try {
      const body: Record<string, unknown> = { accion, mensaje: mensaje.trim() };
      if (id.trim()) {
        body.id = id.trim();
        if (accion === "revise" || accion === "send_for_review") rememberId(id.trim());
      }

      const text = await postToBot(apiUrl, body);
      const parsed = parseApiResponse(text);
      setRaw(parsed);

      if (isSendForReviewOk(parsed)) {
        pushToast("success", "¡Listo! Enviamos tu historia al revisor.");
      } else {
        pushToast("success", "¡Listo! Respuesta recibida del bot.");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Fallo al llamar al bot";
      setError(msg);
      pushToast("error", `Error: ${msg}`);
    } finally {
      setLoading(false);
    }
  }

  /* normalizar para la tarjeta */
  const view = useMemo<APIResponse | null>(() => {
    if (!raw) return null;

    if (Array.isArray(raw) && raw.length === 1 && "text" in (raw[0] as N8nTextWrapper)) {
      const t = (raw[0] as N8nTextWrapper).text;
      return parseApiResponse(t);
    }
    if (Array.isArray(raw) && raw[0] && typeof raw[0] === "object" && "historia" in (raw[0] as object)) {
      return raw[0] as HistoriaResponse;
    }
    return raw;
  }, [raw]);

  // Bandera para el panel de confirmación de "Enviar a revisión"
  const uiIsSendForReviewOk = isSendForReviewOk(view);
  const uiIsQAAsk = isQAAsk(view);
  const uiIsQAReady = isQAReady(view);

  // Si vino historia/criterios/pruebas en la respuesta de revisión, parsea strings JSON
  let reviewed: HistoriaResponse | null = null;
  if (uiIsSendForReviewOk) {
    const r = view as SendForReviewResponse;
    let criterios: string[] | undefined;
    if (typeof r.criterios === "string") {
      try { criterios = JSON.parse(r.criterios); } catch { criterios = undefined; }
    } else {
      criterios = r.criterios as string[] | undefined;
    }
    let pruebas: Array<string | TestStep> | undefined;
    if (typeof r.pruebas === "string") {
      try { pruebas = JSON.parse(r.pruebas); } catch { pruebas = undefined; }
    } else {
      pruebas = r.pruebas as Array<string | TestStep> | undefined;
    }
    reviewed = {
      id: r.id,
      historia: r.historia,
      criterios,
      pruebas,
      racional: r.racional,
    };
  }

  const uiIsHistoria =
    isHistoria(view) || (!!reviewed && (reviewed.historia || reviewed.criterios || reviewed.pruebas));

  // Objeto historia para pintar (o la historia enviada al PO)
  const historiaToShow: HistoriaResponse | null = (() => {
    if (uiIsSendForReviewOk && reviewed) return reviewed;
    if (isHistoria(view)) return view as HistoriaResponse;
    return null;
  })();

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Toasts */}
      <ToastList toasts={toasts} onClose={closeToast} />

      {/* Header con selector de API */}
      <header className="bg-white border-b">
        <div className="max-w-6xl mx-auto px-4 py-4 flex items-center gap-3">
          <span className="text-2xl">🧭</span>
          <h1 className="text-xl font-semibold">Asistente Ágil · n8n</h1>

          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm text-slate-600">API:</span>
            <input
              className="w-[420px] border rounded-xl px-3 py-1 text-sm"
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              title="URL del webhook (se guarda en el navegador)"
            />
          </div>
        </div>
      </header>

      {/* Contenido */}
      <main className="max-w-6xl mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Formulario */}
        <section className="bg-white rounded-2xl shadow p-5 space-y-5">
          {/* Tabs acciones */}
          <div className="grid sm:grid-cols-2 gap-2">
            {ACTIONS.map((a) => {
              const active = accion === a.key;
              return (
                <button
                  key={a.key}
                  type="button"
                  onClick={() => setAccion(a.key)}
                  className={`text-left border rounded-xl p-3 transition ${
                    active
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-white hover:bg-slate-50 focus:ring-2 focus:ring-slate-200"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{a.emoji}</span>
                    <div className="font-medium">{a.title}</div>
                  </div>
                  <div className={`text-sm mt-1 ${active ? "text-slate-200" : "text-slate-600"}`}>{a.desc}</div>
                </button>
              );
            })}
          </div>

          {/* Campos */}
          {(accion === "revise" || accion === "send_for_review") && (
            <div>
              <label className="block text-sm font-medium mb-1">ID de la historia</label>
              <input
                className="w-full border rounded-xl px-3 py-2"
                placeholder="me7abc123..."
                value={id}
                onChange={(e) => setId(e.target.value)}
                required
              />
              {recentIds.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {recentIds.map((rid) => (
                    <button
                      key={rid}
                      type="button"
                      className="text-xs px-2 py-1 border rounded-full hover:bg-slate-50"
                      onClick={() => setId(rid)}
                      title="Usar este ID reciente"
                    >
                      {rid}
                    </button>
                  ))}
                </div>
              )}
              <p className="text-xs text-slate-500 mt-1">Tip: selecciona rápido desde “IDs recientes”.</p>
            </div>
          )}

          {accion === "qa" && (
            <div>
              <label className="block text-sm font-medium mb-1">ID (opcional para QA)</label>
              <input
                className="w-full border rounded-xl px-3 py-2"
                placeholder="déjalo vacío si es idea nueva"
                value={id}
                onChange={(e) => setId(e.target.value)}
              />
            </div>
          )}

          <div>
            <label className="block text-sm font-medium mb-1">Describe en lenguaje natural</label>
            <textarea
              className="w-full border rounded-xl px-3 py-2 min-h-[140px]"
              placeholder={
                accion === "generate"
                  ? "Quiero recibir confirmación cuando suba un archivo…"
                  : accion === "revise"
                  ? "Agrega que solo se permitan PDF…"
                  : accion === "qa"
                  ? "Necesito subir archivos, avisar cuando cambien y…"
                  : "Deja un comentario para el revisor/PO…"
              }
              value={mensaje}
              onChange={(e) => setMensaje(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-3">
            <button
              disabled={!canSubmit || loading}
              className="px-4 py-2 rounded-xl bg-slate-900 text-white disabled:opacity-50"
              onClick={onSubmit}
            >
              {loading ? "Procesando…" : "Enviar"}
            </button>
            {error && <span className="text-sm text-rose-600">{error}</span>}
          </div>
        </section>

        {/* Columna derecha: paneles */}
        <aside className="bg-white rounded-2xl shadow p-5 h-fit sticky top-6 border border-slate-100">
          {!view && (
            <div className="text-slate-500">Escribe tu solicitud y presiona “Enviar”.</div>
          )}

          {/* Confirmación amable para send_for_review */}
          {uiIsSendForReviewOk && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 mb-4">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xl">✅</span>
                <div className="font-semibold">¡Enviado para revisión!</div>
              </div>
              <p className="text-sm text-emerald-900">
                {((view as SendForReviewResponse).message) ||
                  "La historia fue enviada al revisor. En cuanto tengamos comentarios, te avisaremos por este mismo canal."}
              </p>
              {(view as SendForReviewResponse).sent_to && (
                <p className="text-xs text-emerald-800 mt-1">
                  Revisor: <b>{(view as SendForReviewResponse).sent_to}</b>
                </p>
              )}
            </div>
          )}

          {/* Q/A: aclaración */}
          {uiIsQAAsk && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-lg">💬</span>
                <div className="text-xs uppercase tracking-wide text-slate-500">Q/A · Se necesita aclaración</div>
              </div>
              <div className="text-lg font-semibold mb-2">Pregunta del asistente</div>
              <p className="mb-2">{(view as QAAsk).pregunta}</p>
              {(view as QAAsk).razon && <p className="text-sm text-slate-500">Motivo: {(view as QAAsk).razon}</p>}
            </div>
          )}

          {/* Q/A: backlog listo */}
          {uiIsQAReady && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-lg">🗂️</span>
                <div className="text-xs uppercase tracking-wide text-slate-500">Q/A · Epic lista</div>
              </div>
              <div className="text-lg font-semibold mb-2">Backlog sugerido</div>
              <ul className="space-y-2">
                {(view as QAClassificacion).backlog?.map((b: BacklogItem, i: number) => (
                  <li key={i} className="border rounded-xl p-3">
                    <div className="font-medium">{b.titulo}</div>
                    <div className="text-sm text-slate-600">{b.breve_objetivo}</div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Historia (generada/revisada o la misma enviada al PO) */}
          {uiIsHistoria && historiaToShow && (
            <div className="rounded-xl border bg-gradient-to-br from-slate-50 to-white p-4">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-lg">📄</span>
                <div className="text-xs uppercase tracking-wide text-slate-500">
                  {uiIsSendForReviewOk ? "Historia enviada al revisor" : accion === "revise" ? "Historia revisada" : "Historia generada"}
                </div>
              </div>

              {historiaToShow.historia && <h3 className="text-lg font-semibold mb-2">{historiaToShow.historia}</h3>}

              {Array.isArray(historiaToShow.criterios) && historiaToShow.criterios.length > 0 && (
                <div className="mb-3">
                  <div className="font-semibold mb-1">Criterios de aceptación</div>
                  <ul className="list-disc pl-5 space-y-1">
                    {historiaToShow.criterios.map((c, i) => (
                      <li key={i} className="text-sm">
                        {typeof c === "string" ? c : JSON.stringify(c)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {Array.isArray(historiaToShow.pruebas) && historiaToShow.pruebas.length > 0 && (
                <div className="mb-3">
                  <div className="font-semibold mb-1">Casos de prueba</div>
                  <ul className="list-disc pl-5 space-y-1">
                    {historiaToShow.pruebas.map((p, i) => (
                      <li key={i} className="text-sm">
                        {typeof p === "string" ? p : (p as TestStep).criterio || JSON.stringify(p)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {historiaToShow.racional && <p className="text-sm text-slate-500">Racional: {historiaToShow.racional}</p>}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}
