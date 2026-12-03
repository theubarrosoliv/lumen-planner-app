// Run: deno test supabase/functions/siri-command/logic.test.ts
import { assertEquals, assertMatch } from "jsr:@std/assert@1";
import { Command, Fields, apply, nextRecurrenceDate, spokenDate } from "./logic.ts";

const TODAY = "2026-12-03"; // a Thursday

const fields = (f: Partial<Fields>): Fields => ({
  title: null,
  date: null,
  time: null,
  endTime: null,
  tags: [],
  priority: null,
  recurrence: null,
  weekdays: [],
  intervalDays: null,
  ...f,
});

const cmd = (c: Partial<Command>): Command => ({
  transcript: "",
  action: "unknown",
  targetIds: [],
  scope: "one",
  fields: fields({}),
  reply: "",
  ...c,
});

Deno.test("creates a weekdays task with all occurrences and a spoken summary", () => {
  const data: Record<string, unknown[]> = { tasks: [] };
  const r = apply(
    cmd({ action: "create_task", fields: fields({ title: "Academia", time: "07:00", recurrence: "weekdays", weekdays: [1, 3] }) }),
    data,
    TODAY,
  );
  assertEquals(r.changed, true);
  assertEquals(data.tasks.length, 24);
  // deno-lint-ignore no-explicit-any
  const tasks = data.tasks as any[];
  assertEquals(new Set(tasks.map((t) => t.groupId)).size, 1);
  assertEquals(new Set(tasks.map((t) => t.seriesId)).size, 2);
  assertEquals(tasks.every((t) => t.done === false && t.time === "07:00" && typeof t.id === "string"), true);
  assertEquals(r.reply, "Tarefa criada: Academia, a partir de segunda, 7 de dezembro, às 7h, repetindo (24 vezes já na agenda).");
});

Deno.test("creates a one-off task for tomorrow with the app's defaults", () => {
  const data: Record<string, unknown[]> = {};
  const r = apply(cmd({ action: "create_task", fields: fields({ title: "Ligar pro banco", date: "2026-12-04" }) }), data, TODAY);
  assertEquals(r.reply, "Tarefa criada: Ligar pro banco, para amanhã.");
  // deno-lint-ignore no-explicit-any
  const [t] = data.tasks as any[];
  assertEquals([t.time, t.done, t.tags], ["—", false, []]);
});

Deno.test("creates an event with duration", () => {
  const data: Record<string, unknown[]> = { events: [] };
  const r = apply(
    cmd({ action: "create_event", fields: fields({ title: "Show", date: "2026-12-05", time: "20:00", endTime: "22:30" }) }),
    data,
    TODAY,
  );
  assertEquals(r.reply, "Evento criado: Show, sábado, 5 de dezembro, às 20h.");
  // deno-lint-ignore no-explicit-any
  assertEquals((data.events as any[])[0].duration, 150);
});

Deno.test("completing picks today's occurrence of a series and spawns the next only when missing", () => {
  const data = {
    tasks: [
      { id: "a", title: "Inglês", date: "2026-11-26", time: "19:00", done: true, recurrence: "weekly" },
      { id: "b", title: "Inglês", date: "2026-12-03", time: "19:00", done: false, recurrence: "weekly" },
      { id: "c", title: "Inglês", date: "2026-12-10", time: "19:00", done: false, recurrence: "weekly" },
    ],
  };
  const r = apply(cmd({ action: "complete_task", targetIds: ["c", "b", "a"] }), data, TODAY);
  assertEquals(r.reply, "Pronto, marquei Inglês de hoje como concluída.");
  assertEquals(data.tasks.find((t) => t.id === "b")!.done, true);
  // weekly without seriesId -> next occurrence (12-10) is added like the app's toggleTask
  assertEquals(data.tasks.filter((t) => t.date === "2026-12-10").length, 2);
});

Deno.test("does not duplicate the next occurrence inside a pre-created series", () => {
  const data = {
    tasks: [
      { id: "b", title: "Ioga", date: "2026-12-03", done: false, recurrence: "weekdays", weekdays: [4], seriesId: "s" },
      { id: "c", title: "Ioga", date: "2026-12-10", done: false, recurrence: "weekdays", weekdays: [4], seriesId: "s" },
    ],
  };
  apply(cmd({ action: "complete_task", targetIds: ["b"] }), data, TODAY);
  assertEquals(data.tasks.length, 2);
});

Deno.test("asks when the match is ambiguous between different tasks", () => {
  const data = {
    tasks: [
      { id: "x", title: "Reunião A", date: TODAY, done: false },
      { id: "y", title: "Reunião B", date: TODAY, done: false },
    ],
  };
  const r = apply(cmd({ action: "complete_task", targetIds: ["x", "y"] }), data, TODAY);
  assertEquals(r.changed, false);
  assertMatch(r.reply, /^Achei mais de uma/);
});

Deno.test("refuses delete/update from Siri and changes nothing", () => {
  const data = { tasks: [{ id: "x", title: "A", date: TODAY, done: false }] };
  for (const action of ["delete_task", "delete_event", "update_task", "update_event"]) {
    const r = apply(cmd({ action, targetIds: ["x"] }), data, TODAY);
    assertEquals(r.changed, false);
    assertMatch(r.reply, /microfone dentro do Lumen/);
  }
  assertEquals(data.tasks.length, 1);
});

Deno.test("dates", () => {
  assertEquals(spokenDate("2026-12-03", TODAY), "hoje");
  assertEquals(spokenDate("2026-12-04", TODAY), "amanhã");
  assertEquals(nextRecurrenceDate("2026-01-31", "monthly", {}), "2026-02-28");
  assertEquals(nextRecurrenceDate("2026-12-03", "weekdays", { weekdays: [1] }), "2026-12-07");
});
