import { CalEvent, Task, TaskPriority, TaskRecurrence, UserData } from "@/store/types";
import { durationBetween } from "@/lib/timeline";
import { recurringSiblings } from "@/lib/tasks";

/** What the voice-command Edge Function (supabase/functions/voice-command)
 * returns. Already validated server-side; ids are re-checked client-side
 * anyway since the data may have changed while the request was in flight. */
export type VoiceAction =
  | "create_task"
  | "create_event"
  | "complete_task"
  | "uncomplete_task"
  | "delete_task"
  | "delete_event"
  | "update_task"
  | "update_event"
  | "unknown";

export interface VoiceFields {
  title: string | null;
  date: string | null;
  time: string | null;
  endTime: string | null;
  tags: string[];
  priority: TaskPriority | null;
  recurrence: TaskRecurrence | null;
  weekdays: number[];
  intervalDays: number | null;
}

export interface VoiceCommand {
  transcript: string;
  action: VoiceAction;
  targetIds: string[];
  scope: "one" | "future" | "all";
  fields: VoiceFields;
  reply: string;
}

export interface VoiceContextItem {
  id: string;
  kind: "task" | "event";
  title: string;
  date: string;
  time?: string;
  done?: boolean;
  recurring?: boolean;
}

const DAY_MS = 86400000;
const PAST_DAYS = 14;
const FUTURE_DAYS = 120;
const MAX_ITEMS = 250;

const dayDiff = (a: string, b: string) => Math.round((Date.parse(a) - Date.parse(b)) / DAY_MS);

/**
 * The tasks/events sent along with a command so the model can tell which
 * existing item "apaga a academia de amanhã" refers to. Limited to a window
 * around today (and the closest items first, capped) so the request stays
 * small — a command almost always targets something recent or upcoming.
 */
export function buildVoiceContext(data: Pick<UserData, "tasks" | "events">, today: string): VoiceContextItem[] {
  const inWindow = (date: string) => {
    const d = dayDiff(date, today);
    return d >= -PAST_DAYS && d <= FUTURE_DAYS;
  };
  const tasks: VoiceContextItem[] = data.tasks
    .filter((t) => inWindow(t.date))
    .map((t) => ({
      id: t.id,
      kind: "task",
      title: t.title,
      date: t.date,
      time: t.time && t.time !== "—" ? t.time : undefined,
      done: t.done || undefined,
      recurring: !!t.recurrence || undefined,
    }));
  const events: VoiceContextItem[] = data.events
    .filter((e) => inWindow(e.date))
    .map((e) => ({ id: e.id, kind: "event", title: e.title, date: e.date, time: e.time }));

  return [...tasks, ...events]
    .sort((a, b) => Math.abs(dayDiff(a.date, today)) - Math.abs(dayDiff(b.date, today)))
    .slice(0, MAX_ITEMS);
}

/** Fields for a NEW task, in the shape TaskDialog takes as `initial`. */
export function taskDraftFromVoice(f: VoiceFields, today: string): Partial<Task> {
  return {
    title: f.title ?? "",
    date: f.date ?? today,
    time: f.time ?? undefined,
    duration: f.time && f.endTime ? (durationBetween(f.time, f.endTime) ?? undefined) : undefined,
    tags: f.tags,
    priority: f.priority ?? undefined,
    recurrence: f.recurrence ?? undefined,
    weekdays: f.recurrence === "weekdays" ? f.weekdays : undefined,
    intervalDays: f.recurrence === "every_n_days" ? (f.intervalDays ?? undefined) : undefined,
  };
}

/** A complete new task, ready for addTask — voice-created tasks are saved
 * straight away (no form), with an undo toast instead. Same defaults the
 * TaskDialog form uses: "—" for no time, empty tags. */
export function newTaskFromVoice(f: VoiceFields, today: string): Omit<Task, "id" | "done"> {
  const d = taskDraftFromVoice(f, today);
  return { ...d, title: d.title ?? "", date: d.date ?? today, time: d.time ?? "—", tags: d.tags ?? [] };
}

/** A complete new event, ready for addEvent. Default color as in EventDialog. */
export function newEventFromVoice(f: VoiceFields, today: string): Omit<CalEvent, "id"> {
  const d = eventDraftFromVoice(f, today);
  return { ...d, title: d.title ?? "", date: d.date ?? today, color: "bg-primary", tags: d.tags ?? [] };
}

/** One-line summary for the "criada" toast: "sex 05/12 · 07:00 · repete". */
export function describeVoiceItem(it: { date: string; time?: string; recurrence?: string }): string {
  const [, m, d] = it.date.split("-");
  const parts = [`${d}/${m}`];
  if (it.time && it.time !== "—") parts.push(it.time);
  if (it.recurrence) parts.push("repete");
  return parts.join(" · ");
}

/** Fields for a NEW event, in the shape EventDialog takes as `initial`. */
export function eventDraftFromVoice(f: VoiceFields, today: string): Partial<CalEvent> {
  return {
    title: f.title ?? "",
    date: f.date ?? today,
    time: f.time ?? undefined,
    duration: f.time && f.endTime ? (durationBetween(f.time, f.endTime) ?? undefined) : undefined,
    tags: f.tags,
  };
}

/**
 * An existing task with only the fields the user asked to change applied on
 * top — what the edit dialog opens with, so they see the result before
 * saving. A new start time keeps the task's length unless an end was said.
 */
export function applyTaskChanges(task: Task, f: VoiceFields): Task {
  const next: Task = { ...task };
  if (f.title) next.title = f.title;
  if (f.date) next.date = f.date;
  if (f.time) next.time = f.time;
  if (f.time && f.endTime) next.duration = durationBetween(f.time, f.endTime) ?? task.duration;
  if (f.tags.length) next.tags = f.tags;
  if (f.priority) next.priority = f.priority;
  if (f.recurrence) {
    next.recurrence = f.recurrence;
    next.weekdays = f.recurrence === "weekdays" ? f.weekdays : undefined;
    next.intervalDays = f.recurrence === "every_n_days" ? (f.intervalDays ?? undefined) : undefined;
  }
  return next;
}

export function applyEventChanges(event: CalEvent, f: VoiceFields): CalEvent {
  const next: CalEvent = { ...event };
  if (f.title) next.title = f.title;
  if (f.date) next.date = f.date;
  if (f.time) next.time = f.time;
  if (f.time && f.endTime) next.duration = durationBetween(f.time, f.endTime) ?? event.duration;
  if (f.tags.length) next.tags = f.tags;
  return next;
}

/**
 * When the model points at several occurrences of the SAME repeating task
 * ("apaga todas as repetições de inglês" → every Inglês date), that isn't an
 * ambiguity to ask about: keep just the next upcoming one (or the latest, if
 * all are past). The delete step then offers "esta / as próximas / todas"
 * from it. Different items stay as they are, so the user picks.
 */
export function collapseSameSeries(
  targets: (Task | CalEvent)[],
  tasks: Task[],
  today: string,
): (Task | CalEvent)[] {
  if (targets.length < 2) return targets;
  const first = targets[0];
  if (!("done" in first)) return targets;
  const siblings = new Set(recurringSiblings(tasks, first).map((t) => t.id));
  if (!targets.every((t) => siblings.has(t.id))) return targets;
  const sorted = [...targets].sort((a, b) => a.date.localeCompare(b.date));
  return [sorted.find((t) => t.date >= today) ?? sorted[sorted.length - 1]];
}
