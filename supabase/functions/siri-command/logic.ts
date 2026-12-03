// Pure logic for siri-command (no I/O), split out so it can be unit-tested
// with `deno test` — see logic.test.ts. index.ts does auth, loading/saving
// and the call to voice-command.

const TIME_ZONE = "America/Sao_Paulo";
const WEEKDAY_HORIZON = 12;
const EVERY_N_DAYS_HORIZON_DAYS = 90;
const EVERY_N_DAYS_MAX_COUNT = 12;

// deno-lint-ignore no-explicit-any
export type Json = any;

export interface Fields {
  title: string | null;
  date: string | null;
  time: string | null;
  endTime: string | null;
  tags: string[];
  priority: string | null;
  recurrence: string | null;
  weekdays: number[];
  intervalDays: number | null;
}

export interface Command {
  transcript: string;
  action: string;
  targetIds: string[];
  scope: string;
  fields: Fields;
  reply: string;
}

const uid = () => crypto.randomUUID();

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- dates (calendar days, no time zone math) ----------

const toKey = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
const fromKey = (k: string) => {
  const [y, m, d] = k.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
export const addDays = (k: string, n: number) => {
  const d = fromKey(k);
  d.setUTCDate(d.getUTCDate() + n);
  return toKey(d);
};
const isoWeekday = (k: string) => {
  const js = fromKey(k).getUTCDay();
  return js === 0 ? 7 : js;
};

export function todayInBrazil(): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
}

export function nearestMatchingWeekday(k: string, weekday: number): string {
  for (let step = 0; step <= 6; step++) {
    const c = addDays(k, step);
    if (isoWeekday(c) === weekday) return c;
  }
  return k;
}

export function nextRecurrenceDate(k: string, freq: string, opts: { weekdays?: number[]; intervalDays?: number }): string {
  if (freq === "daily") return addDays(k, 1);
  if (freq === "weekly") return addDays(k, 7);
  if (freq === "every_n_days") return addDays(k, Math.max(1, opts.intervalDays ?? 1));
  if (freq === "weekdays") {
    const days = opts.weekdays ?? [];
    for (let step = 1; step <= 7; step++) {
      const c = addDays(k, step);
      if (days.includes(isoWeekday(c))) return c;
    }
    return addDays(k, 7);
  }
  // monthly, clamped to the target month's last day
  const [y, m, d] = k.split("-").map(Number);
  const idx = y * 12 + (m - 1) + 1;
  const ny = Math.floor(idx / 12);
  const nm = idx - ny * 12;
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return toKey(new Date(Date.UTC(ny, nm, Math.min(d, lastDay))));
}

const WEEKDAY_NAME = ["", "segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
const MONTH_NAME = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/** "hoje" / "amanhã" / "segunda, 7 de dezembro" — read aloud by Siri. */
export function spokenDate(k: string, today: string): string {
  if (k === today) return "hoje";
  if (k === addDays(today, 1)) return "amanhã";
  const [, m, d] = k.split("-").map(Number);
  return `${WEEKDAY_NAME[isoWeekday(k)]}, ${d} de ${MONTH_NAME[m - 1]}`;
}

/** "07:00" -> "7h", "15:30" -> "15h30". */
export const spokenTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`;
};

const minutes = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};

// ---------- applying a command ----------

export function materialize(t: Json): Json[] {
  if (t.recurrence === "weekdays" && t.weekdays?.length) {
    const groupId = uid();
    const out: Json[] = [];
    for (const day of [...t.weekdays].sort((a: number, b: number) => a - b)) {
      const seriesId = uid();
      let date = nearestMatchingWeekday(t.date, day);
      for (let i = 0; i < WEEKDAY_HORIZON; i++) {
        out.push({ ...t, weekdays: [day], date, seriesId, groupId });
        date = nextRecurrenceDate(date, "weekdays", { weekdays: [day] });
      }
    }
    return out;
  }
  if (t.recurrence === "every_n_days" && t.intervalDays >= 1) {
    const seriesId = uid();
    const count = Math.min(EVERY_N_DAYS_MAX_COUNT, Math.max(1, Math.ceil(EVERY_N_DAYS_HORIZON_DAYS / t.intervalDays)));
    const out: Json[] = [];
    let date = t.date;
    for (let i = 0; i < count; i++) {
      out.push({ ...t, date, seriesId, groupId: seriesId });
      date = nextRecurrenceDate(date, "every_n_days", { intervalDays: t.intervalDays });
    }
    return out;
  }
  return [t];
}

function durationOf(f: Fields): number | undefined {
  if (!f.time || !f.endTime) return undefined;
  const d = minutes(f.endTime) - minutes(f.time);
  return d > 0 ? d : undefined;
}

export function createTask(data: Json, f: Fields, today: string): string {
  const base: Json = {
    title: f.title,
    date: f.date ?? today,
    time: f.time ?? "—",
    tags: f.tags ?? [],
    done: false,
  };
  if (f.priority) base.priority = f.priority;
  const duration = durationOf(f);
  if (duration) base.duration = duration;
  if (f.recurrence) {
    base.recurrence = f.recurrence;
    if (f.recurrence === "weekdays") base.weekdays = f.weekdays;
    if (f.recurrence === "every_n_days") base.intervalDays = f.intervalDays;
  }
  const created = materialize(base).map((t) => ({ ...t, id: uid() }));
  data.tasks = [...(data.tasks ?? []), ...created];

  const first = created.map((t) => t.date).sort()[0];
  const when = `${f.recurrence ? "a partir de " : "para "}${spokenDate(first, today)}${f.time ? `, às ${spokenTime(f.time)}` : ""}`;
  const repeats = created.length > 1 ? `, repetindo (${created.length} vezes já na agenda)` : f.recurrence ? ", repetindo" : "";
  return `Tarefa criada: ${f.title}, ${when}${repeats}.`;
}

export function createEvent(data: Json, f: Fields, today: string): string {
  const ev: Json = { id: uid(), title: f.title, date: f.date ?? today, color: "bg-primary", tags: f.tags ?? [] };
  if (f.time) ev.time = f.time;
  const duration = durationOf(f);
  if (duration) ev.duration = duration;
  data.events = [...(data.events ?? []), ev];
  return `Evento criado: ${f.title}, ${spokenDate(ev.date, today)}${f.time ? `, às ${spokenTime(f.time)}` : ""}.`;
}

const norm = (s: string) => s.trim().toLocaleLowerCase("pt-BR");

/** Several occurrences of the SAME repeating task -> the one nearest today
 * that still needs doing (same rule as collapseSameSeries in the app). */
export function pickTarget(tasks: Json[], ids: string[], today: string, complete: boolean): Json[] {
  const targets = ids.map((id) => tasks.find((t) => t.id === id)).filter(Boolean);
  if (targets.length < 2) return targets;
  const first = targets[0];
  const same = targets.every(
    (t: Json) =>
      (first.groupId && t.groupId === first.groupId) ||
      (first.seriesId && t.seriesId === first.seriesId) ||
      (first.recurrence && t.recurrence === first.recurrence && norm(t.title) === norm(first.title)),
  );
  if (!same) return targets;
  const pool = targets.filter((t: Json) => t.done !== complete);
  const sorted = (pool.length ? pool : targets).sort((a: Json, b: Json) => a.date.localeCompare(b.date));
  // For completing, today's (or an overdue one) beats a future one.
  const pick = complete
    ? ([...sorted].reverse().find((t: Json) => t.date <= today) ?? sorted[0])
    : (sorted.find((t: Json) => t.date >= today) ?? sorted[sorted.length - 1]);
  return [pick];
}

export function setDone(data: Json, task: Json, done: boolean, today: string): string {
  if (!!task.done === done) {
    return `${task.title} já estava ${done ? "concluída" : "pendente"}.`;
  }
  data.tasks = data.tasks.map((t: Json) =>
    t.id === task.id ? { ...t, done, completedAt: done ? new Date().toISOString() : undefined } : t,
  );
  // Completing a recurring task spawns its next occurrence unless the batch
  // already has one there — same as toggleTask in the app.
  if (done && task.recurrence) {
    const next = nextRecurrenceDate(task.date, task.recurrence, {
      weekdays: task.weekdays,
      intervalDays: task.intervalDays,
    });
    const exists = !!task.seriesId && data.tasks.some((t: Json) => t.seriesId === task.seriesId && t.date === next);
    if (!exists) {
      const { id: _id, done: _d, completedAt: _c, ...rest } = task;
      data.tasks.push({ ...rest, id: uid(), date: next, done: false });
    }
  }
  return done
    ? `Pronto, marquei ${task.title} de ${spokenDate(task.date, today)} como concluída.`
    : `Pronto, ${task.title} voltou a ficar pendente.`;
}

export function contextItems(data: Json, today: string): Json[] {
  const inWindow = (d: string) => typeof d === "string" && d >= addDays(today, -14) && d <= addDays(today, 120);
  const dist = (d: string) => Math.abs((fromKey(d).getTime() - fromKey(today).getTime()) / 86400000);
  const tasks = (data.tasks ?? []).filter((t: Json) => inWindow(t.date)).map((t: Json) => ({
    id: t.id,
    kind: "task",
    title: t.title,
    date: t.date,
    time: t.time && t.time !== "—" ? t.time : undefined,
    done: !!t.done,
    recurring: !!t.recurrence,
  }));
  const events = (data.events ?? []).filter((e: Json) => inWindow(e.date)).map((e: Json) => ({
    id: e.id,
    kind: "event",
    title: e.title,
    date: e.date,
    time: e.time,
  }));
  return [...tasks, ...events].sort((a, b) => dist(a.date) - dist(b.date)).slice(0, 250);
}

/** Returns the spoken answer; mutates `data` when something changes. */
export function apply(cmd: Command, data: Json, today: string): { reply: string; changed: boolean } {
  const heard = cmd.transcript ? ` Entendi: "${cmd.transcript}".` : "";
  switch (cmd.action) {
    case "create_task":
      return { reply: createTask(data, cmd.fields, today), changed: true };
    case "create_event":
      return { reply: createEvent(data, cmd.fields, today), changed: true };
    case "complete_task":
    case "uncomplete_task": {
      const complete = cmd.action === "complete_task";
      const targets = pickTarget(data.tasks ?? [], cmd.targetIds, today, complete);
      if (targets.length === 0) return { reply: `Não achei essa tarefa no Lumen.${heard}`, changed: false };
      if (targets.length > 1) {
        const names = targets.slice(0, 3).map((t: Json) => `${t.title} de ${spokenDate(t.date, today)}`).join(", ");
        return { reply: `Achei mais de uma: ${names}. Diga o nome e a data.`, changed: false };
      }
      return { reply: setDone(data, targets[0], complete, today), changed: true };
    }
    case "delete_task":
    case "delete_event":
    case "update_task":
    case "update_event":
      return {
        reply: "Para excluir ou alterar, use o microfone dentro do Lumen, assim você vê o que vai mudar antes.",
        changed: false,
      };
    default:
      return { reply: cmd.reply || `Não entendi o pedido.${heard}`, changed: false };
  }
}

