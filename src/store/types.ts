export interface User {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

/** Free-form per-item notification lead time: N unit(s) before the item's due moment. */
export type NotifyLeadUnit = "minutes" | "hours" | "days" | "weeks";

/**
 * Per-item notification override, shared by every notifiable entity below.
 * `notify` absent/undefined counts as enabled (opt-out model, so existing
 * items aren't silently muted when this field ships). `notifyLeadValue`
 * absent means "use the category's global default" from NotificationPrefs;
 * when present, it's fully user-chosen (any number, any unit) and replaces
 * the global default entirely for that item.
 */
export interface NotifyOverride {
  notify?: boolean;
  notifyLeadValue?: number;
  notifyLeadUnit?: NotifyLeadUnit;
}

export type TaskPriority = "high" | "medium" | "low";

/**
 * "weekdays": repeats only on the chosen ISO weekdays (1=Mon..7=Sun) — covers
 * "toda terça", "toda terça e quinta", etc.
 * "every_n_days": repeats every N days from the last occurrence — covers
 * "de 15 em 15 dias".
 */
export type TaskRecurrence = "daily" | "weekly" | "monthly" | "weekdays" | "every_n_days";

export interface Task extends NotifyOverride {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM or "—"
  title: string;
  /** @deprecated superseded by `tags`; kept so tasks saved before the
   * multi-tag change still read correctly (see src/lib/tags.ts). */
  tag?: string;
  tags?: string[];
  priority?: TaskPriority;
  /** When set, completing the task creates its next occurrence automatically. */
  recurrence?: TaskRecurrence;
  /** Required when `recurrence` is "weekdays": ISO weekdays (1=Mon..7=Sun) it repeats on. */
  weekdays?: number[];
  /** Required when `recurrence` is "every_n_days": the interval in days (>=2). */
  intervalDays?: number;
  /** Shared by every occurrence of the same recurring lineage (set when several
   * future occurrences are pre-created at once — see materializeRecurringTask
   * in src/lib/tasks.ts), so completing one can tell whether the next
   * occurrence already exists instead of creating a duplicate. Absent for
   * tasks created before this existed, and for "daily"/"weekly"/"monthly",
   * which still only ever have one live occurrence at a time. */
  seriesId?: string;
  /** Shared by every occurrence created from ONE save of a recurring task —
   * wider than `seriesId`: "toda segunda e quarta" becomes two lineages (one
   * seriesId per weekday) but a single groupId, so "excluir todas" removes
   * both days at once (see recurringSiblings in src/lib/tasks.ts). */
  groupId?: string;
  /** How long the task lasts, in minutes — sizes its block in the Cronograma
   * and yields the "termina às" shown there. Absent = open-ended (the block
   * falls back to a default height and only the start time is displayed).
   * Stored as a length rather than an end time so moving the start keeps the
   * task the same size; the form enters and displays it as an end time
   * (see endTimeOf/durationBetween in src/lib/timeline.ts). */
  duration?: number;
  done: boolean;
  /** ISO timestamp set when `done` flips to true; cleared when unmarked.
   * Drives the 3-day grace window before a completed task is auto-deleted
   * (see src/lib/tasks.ts) so "Todas" doesn't accumulate forever. */
  completedAt?: string;
  notes?: string;
}

/**
 * "weekdays": due only on the chosen ISO weekdays — other days don't count
 * against the streak. "every_n_days": one checkbox per N-day cycle, anchored
 * to the habit's `createdAt`. "times_per_week": any day counts, checked
 * against a per-week target instead of a fixed day.
 */
export type HabitFrequency = "daily" | "weekly" | "monthly" | "weekdays" | "every_n_days" | "times_per_week";

/**
 * Loose "when in the day" bucket for grouping habits — deliberately NOT a
 * clock time. "De manhã" is how people actually plan a routine; pinning it to
 * e.g. 06:00–12:00 would force a decision nobody wants to make and would make
 * a habit jump groups just because the boundary was off by an hour. It only
 * ever affects presentation: nothing schedules, reminds or resets from it.
 */
export type DayPeriod = "manha" | "tarde" | "noite";

export interface Habit extends NotifyOverride {
  id: string;
  name: string;
  createdAt: string;
  frequency: HabitFrequency;
  /** Required when `frequency` is "weekdays": ISO weekdays (1=Mon..7=Sun) the habit is due. */
  weekdays?: number[];
  /** Required when `frequency` is "every_n_days": the cycle length in days (>=2). */
  intervalDays?: number;
  /** Required when `frequency` is "every_n_days": plain "YYYY-MM-DD" calendar
   * day the cycle is anchored to (the client's local day when this frequency
   * was set — see habitsSlice.ts). Deliberately NOT derived from `createdAt`:
   * that's a UTC timestamp, and re-reading its calendar date depends on
   * whichever timezone happens to be doing the reading (the user's browser
   * vs. the UTC edge-function server), which can disagree on what day it is. */
  anchorDate?: string;
  /** Required when `frequency` is "times_per_week": check-ins needed within the ISO week to count it as done. */
  timesPerWeek?: number;
  /** Optional day bucket used only to group the habit list (see DayPeriod).
   * Absent = ungrouped; habits saved before this existed simply land in
   * "Sem período". */
  dayPeriod?: DayPeriod;
  /**
   * Keyed by period:
   *  - daily / weekdays / times_per_week: YYYY-MM-DD (one entry per day)
   *  - weekly:                            YYYY-Www (ISO week)
   *  - monthly:                           YYYY-MM
   *  - every_n_days:                      YYYY-MM-DD of the cycle's start day
   * Past completions are preserved even when frequency changes.
   */
  completions: Record<string, boolean>;
}

export interface Milestone extends NotifyOverride {
  id: string;
  name: string;
  done: boolean;
  deadline?: string; // YYYY-MM-DD
}

/** Which life area an item belongs to — the top-level split between the
 * Pessoal and Profissional pages. Absent on data saved before this field
 * existed; treated as "pessoal" wherever it's read (see resolveDomain in
 * src/lib/domain.ts) so old goals/projects don't just disappear. */
export type LifeDomain = "pessoal" | "profissional";

export interface Goal extends NotifyOverride {
  id: string;
  name: string;
  category: string;
  domain?: LifeDomain;
  deadline: string; // free text or YYYY-MM-DD
  milestones: Milestone[];
}

export interface ProjectTask extends NotifyOverride {
  id: string;
  title: string;
  done: boolean;
  deadline?: string; // YYYY-MM-DD
}

export interface Project extends NotifyOverride {
  id: string;
  name: string;
  description: string;
  status: "Não Iniciado" | "Planejamento" | "Em andamento" | "Concluído";
  domain?: LifeDomain;
  deadline: string;
  tasks: ProjectTask[];
}

export interface CalEvent extends NotifyOverride {
  id: string;
  date: string; // YYYY-MM-DD
  time?: string; // HH:MM — optional; when set, the event (and its reminder) is anchored to this moment
  title: string;
  color: string; // bg-* class
  tags?: string[];
  /** How long the event lasts, in minutes — see the matching field on Task
   * for why it's stored as a length while the form works in end times. */
  duration?: number;
}

export interface MindNode {
  id: string;
  text: string;
  x: number;
  y: number;
  parentId?: string;
}

export interface MindEdge {
  id: string;
  from: string;
  to: string;
}

export interface MindMap {
  id: string;
  name: string;
  createdAt: string;
  nodes: MindNode[];
  edges: MindEdge[];
  viewport?: { x: number; y: number; zoom: number };
}

export interface NoteFolder {
  id: string;
  name: string;
  createdAt: string;
}

export interface Note {
  id: string;
  /** Absent = ungrouped, shown under "Sem pasta". */
  folderId?: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationCategoryPrefs {
  taskReminder: boolean;
  dailyAgenda: boolean;
  eventReminder: boolean;
  habitReminder: boolean;
  habitStreakRisk: boolean;
  goalDeadline: boolean;
  milestoneDeadline: boolean;
  projectDeadline: boolean;
  projectTaskDeadline: boolean;
}

export interface NotificationPrefs {
  enabled: boolean;
  /** IANA timezone name, e.g. "America/Sao_Paulo". Captured client-side on first use. */
  timezone?: string;
  categories: NotificationCategoryPrefs;
  /** Default minutes-before for tasks without their own per-item override. */
  taskReminderMinutesBefore: number;
  /** Local hour (0-23) for the daily agenda summary. */
  dailyAgendaHour: number;
  /** Local hour (0-23) for the pending-habit reminder (habits without their own override). */
  habitReminderHour: number;
  /** Local hour (0-23) for the "streak at risk" late-day nudge (habits without their own override). */
  habitStreakRiskHour: number;
  /** Days-before-deadline thresholds for goal/milestone/project/project-task reminders without their own override. */
  deadlineLeadDays: number[];
}

export const defaultNotificationPrefs = (): NotificationPrefs => ({
  enabled: false,
  categories: {
    taskReminder: true,
    dailyAgenda: true,
    eventReminder: true,
    habitReminder: true,
    habitStreakRisk: true,
    goalDeadline: true,
    milestoneDeadline: true,
    projectDeadline: true,
    projectTaskDeadline: true,
  },
  taskReminderMinutesBefore: 15,
  dailyAgendaHour: 8,
  habitReminderHour: 20,
  habitStreakRiskHour: 22,
  deadlineLeadDays: [3, 1],
});

export interface UserData {
  tasks: Task[];
  habits: Habit[];
  goals: Goal[];
  projects: Project[];
  events: CalEvent[];
  mindmaps: MindMap[];
  notes: Note[];
  noteFolders: NoteFolder[];
  notificationPrefs: NotificationPrefs;
}

export const emptyUserData = (): UserData => ({
  tasks: [],
  habits: [],
  goals: [],
  projects: [],
  events: [],
  mindmaps: [],
  notes: [],
  noteFolders: [],
  notificationPrefs: defaultNotificationPrefs(),
});
