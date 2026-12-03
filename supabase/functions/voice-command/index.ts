// "Comando por voz": takes a short recorded audio clip (or, as a fallback,
// already-transcribed text), and returns ONE structured command — create,
// complete, delete or change a task/event — for the client to confirm and run.
//
// Replaces parse-voice-task, which only ever saw text from the browser's Web
// Speech API. That API starts listening but never returns a result on iPhone
// when the app is opened from the home-screen icon (standalone PWA), which is
// how the feature was actually used — so here the client records raw audio
// (MediaRecorder, which does work there) and Gemini does speech-to-text and
// understanding in a single call.
//
// Gemini because it has a real, ongoing free API tier.
//
// Required secret (supabase secrets set ...):
//   GEMINI_API_KEY  - from https://aistudio.google.com/apikey (free tier)
// Optional secret:
//   GEMINI_MODEL    - defaults to "gemini-flash-latest" (see the note in
//     parse-voice-task's history: "gemini-2.0-flash" had a zero free quota
//     on this account; "gemini-flash-latest" works and accepts audio).
//
// The free tier regularly answers 503 "high demand" / 429; each call is
// retried and then falls back through FALLBACK_MODELS (see callGemini) so a
// busy moment doesn't surface as "não consegui processar".
//
// verify_jwt stays at its default (true): only logged-in users can call it,
// so nobody outside can burn the shared Gemini quota. The client sends the
// user's own tasks/events as context; nothing is read from or written to the
// database here — the client applies the command after the user confirms.

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const WEEKDAY_PT = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

const ACTIONS = [
  "create_task",
  "create_event",
  "complete_task",
  "uncomplete_task",
  "delete_task",
  "delete_event",
  "update_task",
  "update_event",
  "unknown",
] as const;
type Action = (typeof ACTIONS)[number];

const RECURRENCES = ["daily", "weekly", "monthly", "weekdays", "every_n_days"] as const;

// ~30 s of 16 kHz mono 16-bit WAV is ~1 MB; base64 adds a third. Generous cap.
const MAX_AUDIO_BASE64 = 3_000_000;
const MAX_ITEMS = 300;
const FALLBACK_MODELS = ["gemini-flash-lite-latest", "gemini-2.5-flash"];
// 404 = that model name isn't available to this key: just move on to the next.
const RETRYABLE = new Set([404, 429, 500, 503, 504]);
const CALL_TIMEOUT_MS = 25_000;

interface ContextItem {
  id: string;
  kind: "task" | "event";
  title: string;
  date: string;
  time?: string;
  done?: boolean;
  recurring?: boolean;
}

interface Fields {
  title: string | null;
  date: string | null;
  time: string | null;
  endTime: string | null;
  tags: string[];
  priority: "high" | "medium" | "low" | null;
  recurrence: (typeof RECURRENCES)[number] | null;
  weekdays: number[];
  intervalDays: number | null;
}

interface Command {
  transcript: string;
  action: Action;
  targetIds: string[];
  scope: "one" | "future" | "all";
  fields: Fields;
  reply: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function weekdayNameFor(dateKey: string): string | null {
  if (!DATE_RE.test(dateKey)) return null;
  const [y, m, d] = dateKey.split("-").map(Number);
  return WEEKDAY_PT[new Date(y, m - 1, d).getDay()];
}

function describeItems(items: ContextItem[]): string {
  if (items.length === 0) return "(nenhum)";
  return items
    .map((it) => {
      const bits = [`id=${it.id}`, it.kind === "task" ? "tarefa" : "evento", `"${it.title}"`, it.date];
      if (it.time) bits.push(it.time);
      if (it.done) bits.push("concluída");
      if (it.recurring) bits.push("repete");
      return `- ${bits.join(" | ")}`;
    })
    .join("\n");
}

function buildPrompt(opts: {
  transcript: string | null;
  today: string;
  weekday: string | null;
  knownTags: string[];
  items: ContextItem[];
}): string {
  const source = opts.transcript
    ? `O comando falado (já transcrito) é: "${opts.transcript}"`
    : "O comando está no áudio anexo. Transcreva-o fielmente no campo transcript.";

  return `Você é o assistente de voz de um app de agenda em português (Brasil). O usuário fala UM comando curto e você devolve esse comando estruturado. ${source}

Hoje é ${opts.today}${opts.weekday ? ` (${opts.weekday})` : ""}. Resolva datas relativas ("amanhã", "sexta", "semana que vem", "dia 15") para YYYY-MM-DD.

Tarefas e eventos existentes do usuário:
${describeItems(opts.items)}

Tags conhecidas: ${opts.knownTags.length ? opts.knownTags.join(", ") : "(nenhuma)"}. Use só tags desta lista, escritas igual; não invente.

Ações possíveis (campo action):
- create_task: criar tarefa ("adiciona", "lembrar de", "criar tarefa"...). É o padrão quando o usuário só descreve algo a fazer.
- create_event: criar evento/compromisso quando ele disser "evento" explicitamente.
- complete_task: marcar tarefa existente como feita/concluída.
- uncomplete_task: desmarcar tarefa concluída.
- delete_task / delete_event: excluir/apagar/remover/cancelar um item existente.
- update_task / update_event: mudar/mover/remarcar/renomear um item existente.
- unknown: não é um desses comandos, ou não deu para entender.

Regras:
- targetIds: para complete/uncomplete/delete/update, os ids da lista acima que correspondem ao que foi dito (título parecido, data/horário citados). Se ele não citou data e há várias ocorrências do mesmo item, prefira a mais próxima de hoje em diante. Se for realmente ambíguo entre itens diferentes, devolva todos os candidatos. Vazio se nada corresponde. Para create_*, vazio.
- scope (só delete_task de algo que repete): "all" se disse "todas", "todas as repetições", "sempre", "a série"; "future" se disse "daqui pra frente", "as próximas"; senão "one".
- fields: para create_*, os dados do novo item; para update_*, SÓ os campos que ele pediu para mudar (o resto null/vazio); para as outras ações, tudo null/vazio.
  - title: o essencial, sem data/hora/prioridade ("reunião com o time amanhã às 15h" → "Reunião com o time"). Em update, só se pediu para renomear.
  - date YYYY-MM-DD; time e endTime HH:MM 24h. endTime só se disse um intervalo ("das 15h às 16h30").
  - priority: "high" (urgente/alta), "medium", "low" (sem pressa/baixa), ou null.
  - recurrence (só tarefas): "daily" (todo dia), "weekly" (toda semana sem dia específico), "monthly", "weekdays" (dias específicos: "toda segunda e quarta" → weekdays [1,3]; 1=segunda ... 7=domingo), "every_n_days" ("de 15 em 15 dias" → intervalDays 15). null se não repete.
- reply: frase curta em português explicando o que não entendeu, quando action for unknown; senão vazio.`;
}

const NULLABLE_STRING = { type: "STRING", nullable: true };

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    transcript: { type: "STRING" },
    action: { type: "STRING", enum: [...ACTIONS] },
    targetIds: { type: "ARRAY", items: { type: "STRING" } },
    scope: { type: "STRING", enum: ["one", "future", "all"] },
    fields: {
      type: "OBJECT",
      properties: {
        title: NULLABLE_STRING,
        date: NULLABLE_STRING,
        time: NULLABLE_STRING,
        endTime: NULLABLE_STRING,
        tags: { type: "ARRAY", items: { type: "STRING" } },
        priority: { type: "STRING", nullable: true, enum: ["high", "medium", "low"] },
        recurrence: { type: "STRING", nullable: true, enum: [...RECURRENCES] },
        weekdays: { type: "ARRAY", items: { type: "INTEGER" } },
        intervalDays: { type: "INTEGER", nullable: true },
      },
    },
    reply: { type: "STRING" },
  },
  required: ["transcript", "action", "targetIds", "scope", "fields", "reply"],
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Never trust the model's output shape: re-validate every field against the
 * formats the app expects, keep only target ids that exist AND are the right
 * kind for the action, and drop unknown tags. */
function sanitize(raw: unknown, items: ContextItem[], knownTags: string[], fallbackTranscript: string | null): Command | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const f = (r.fields && typeof r.fields === "object" ? r.fields : {}) as Record<string, unknown>;

  let action: Action = ACTIONS.includes(r.action as Action) ? (r.action as Action) : "unknown";
  const wantKind = action.endsWith("_event") ? "event" : "task";
  const byId = new Map(items.map((it) => [it.id, it]));
  const targetIds = Array.isArray(r.targetIds)
    ? [...new Set(r.targetIds.filter((id): id is string => typeof id === "string" && byId.get(id)?.kind === wantKind))]
    : [];

  const time = str(f.time);
  const timeOk = !!time && TIME_RE.test(time);
  const endTime = str(f.endTime);
  const date = str(f.date);
  const recurrence = RECURRENCES.includes(f.recurrence as (typeof RECURRENCES)[number])
    ? (f.recurrence as (typeof RECURRENCES)[number])
    : null;
  const weekdays = Array.isArray(f.weekdays)
    ? [...new Set(f.weekdays.filter((d): d is number => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
    : [];
  const intervalDays =
    typeof f.intervalDays === "number" && Number.isInteger(f.intervalDays) && f.intervalDays >= 2 && f.intervalDays <= 365
      ? f.intervalDays
      : null;

  const fields: Fields = {
    title: str(f.title),
    date: date && DATE_RE.test(date) ? date : null,
    time: timeOk ? time : null,
    endTime: timeOk && endTime && TIME_RE.test(endTime) ? endTime : null,
    tags: Array.isArray(f.tags) ? f.tags.filter((t): t is string => typeof t === "string" && knownTags.includes(t)) : [],
    priority: f.priority === "high" || f.priority === "medium" || f.priority === "low" ? f.priority : null,
    // A recurrence missing its required detail is dropped rather than half-set.
    recurrence:
      recurrence === "weekdays" && weekdays.length === 0
        ? null
        : recurrence === "every_n_days" && !intervalDays
          ? null
          : recurrence,
    weekdays,
    intervalDays,
  };

  if ((action === "create_task" || action === "create_event") && !fields.title) action = "unknown";

  return {
    transcript: str(r.transcript) ?? fallbackTranscript ?? "",
    action,
    targetIds,
    scope: r.scope === "all" || r.scope === "future" ? r.scope : "one",
    fields,
    reply: str(r.reply) ?? "",
  };
}

function parseItems(v: unknown): ContextItem[] {
  if (!Array.isArray(v)) return [];
  const out: ContextItem[] = [];
  for (const raw of v.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    if (typeof it.id !== "string" || typeof it.title !== "string" || typeof it.date !== "string") continue;
    if (it.kind !== "task" && it.kind !== "event") continue;
    out.push({
      id: it.id.slice(0, 80),
      kind: it.kind,
      // Titles are the user's own text, but keep them on one line so they
      // can't reshape the prompt around them.
      title: it.title.replace(/[\r\n"]+/g, " ").slice(0, 120),
      date: DATE_RE.test(it.date) ? it.date : "",
      time: typeof it.time === "string" && TIME_RE.test(it.time) ? it.time : undefined,
      done: it.done === true,
      recurring: it.recurring === true,
    });
  }
  return out;
}

/** Tries each model in order (the first one twice), moving on only when the
 * answer is a "busy/unavailable" kind of error. Returns the last response. */
async function callGemini(models: string[], apiKey: string, body: string): Promise<Response> {
  let last: Response | null = null;
  for (const [i, m] of models.entries()) {
    for (let attempt = 0; attempt < (i === 0 ? 2 : 1); attempt++) {
      let res: Response;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body,
          // A stuck call would otherwise hang until the platform's own limit.
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      } catch {
        continue; // timed out / network error: same as "busy", try again
      }
      if (last) await last.body?.cancel();
      last = res;
      if (!RETRYABLE.has(last.status)) return last;
      if (attempt === 0 && i === 0) await new Promise((r) => setTimeout(r, 800));
    }
  }
  if (!last) throw new Error("sem resposta do Gemini (tempo esgotado)");
  return last;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) return jsonResponse({ error: "Secret ausente: GEMINI_API_KEY" }, 500);
  const model = Deno.env.get("GEMINI_MODEL") || "gemini-flash-latest";

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "JSON inválido" }, 400);
  }

  const audio = typeof body.audio === "string" ? body.audio : "";
  const mimeType = typeof body.mimeType === "string" && /^audio\/[\w.+-]+$/.test(body.mimeType) ? body.mimeType : "audio/wav";
  const transcript = typeof body.transcript === "string" ? body.transcript.trim().slice(0, 500) : "";
  const today = typeof body.today === "string" ? body.today : "";
  const knownTags = Array.isArray(body.knownTags)
    ? body.knownTags.filter((t): t is string => typeof t === "string").slice(0, 50)
    : [];
  const items = parseItems(body.items);

  if (!audio && !transcript) return jsonResponse({ error: "Envie audio ou transcript" }, 400);
  if (audio.length > MAX_AUDIO_BASE64) return jsonResponse({ error: "Áudio longo demais" }, 413);
  if (!DATE_RE.test(today)) return jsonResponse({ error: "today inválido (esperado YYYY-MM-DD)" }, 400);

  const prompt = buildPrompt({
    transcript: transcript || null,
    today,
    weekday: weekdayNameFor(today),
    knownTags,
    items,
  });

  // deno-lint-ignore no-explicit-any
  const parts: any[] = [{ text: prompt }];
  if (!transcript) parts.push({ inline_data: { mime_type: mimeType, data: audio } });

  const request = JSON.stringify({
    contents: [{ parts }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.1,
    },
  });

  let geminiRes: Response;
  try {
    geminiRes = await callGemini([model, ...FALLBACK_MODELS.filter((m) => m !== model)], apiKey, request);
  } catch (e) {
    return jsonResponse({ error: `Falha ao chamar o Gemini: ${e instanceof Error ? e.message : String(e)}` }, 502);
  }

  if (!geminiRes.ok) {
    const detail = await geminiRes.text();
    return jsonResponse({ error: `Gemini respondeu ${geminiRes.status}`, detail: detail.slice(0, 1000) }, 502);
  }

  // deno-lint-ignore no-explicit-any
  const geminiBody: any = await geminiRes.json();
  const text = geminiBody?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== "string") return jsonResponse({ error: "Resposta do Gemini sem texto utilizável" }, 502);

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return jsonResponse({ error: "Gemini não devolveu JSON válido" }, 502);
  }

  const command = sanitize(raw, items, knownTags, transcript || null);
  if (!command) return jsonResponse({ error: "Não entendi o comando." }, 422);
  return jsonResponse(command);
});
