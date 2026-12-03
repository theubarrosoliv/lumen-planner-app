import { describe, expect, it } from "vitest";
import {
  VoiceFields,
  applyTaskChanges,
  buildVoiceContext,
  collapseSameSeries,
  describeVoiceItem,
  newEventFromVoice,
  newTaskFromVoice,
  eventDraftFromVoice,
  taskDraftFromVoice,
} from "@/lib/voiceCommand";
import { encodeWav } from "@/hooks/use-audio-recorder";
import { CalEvent, Task } from "@/store/types";

const noFields: VoiceFields = {
  title: null,
  date: null,
  time: null,
  endTime: null,
  tags: [],
  priority: null,
  recurrence: null,
  weekdays: [],
  intervalDays: null,
};

const task = (o: Partial<Task>): Task => ({ id: "t", date: "2026-12-03", time: "—", title: "T", done: false, ...o });
const event = (o: Partial<CalEvent>): CalEvent => ({ id: "e", date: "2026-12-03", title: "E", color: "bg-primary", ...o });

describe("buildVoiceContext", () => {
  const today = "2026-12-03";

  it("keeps tasks and events near today, closest first, and drops far-off ones", () => {
    const ctx = buildVoiceContext(
      {
        tasks: [
          task({ id: "far-past", date: "2026-10-01" }),
          task({ id: "next-week", date: "2026-12-10", time: "07:00", recurrence: "weekly" }),
          task({ id: "today", date: today, done: true }),
          task({ id: "far-future", date: "2027-12-01" }),
        ],
        events: [event({ id: "ev", date: "2026-12-05", time: "10:00" })],
      },
      today,
    );
    expect(ctx.map((c) => c.id)).toEqual(["today", "ev", "next-week"]);
    expect(ctx[0]).toMatchObject({ kind: "task", done: true });
    expect(ctx[1]).toMatchObject({ kind: "event", time: "10:00" });
    expect(ctx[2]).toMatchObject({ recurring: true, time: "07:00" });
  });

  it("omits the '—' placeholder time", () => {
    const [c] = buildVoiceContext({ tasks: [task({})], events: [] }, today);
    expect(c.time).toBeUndefined();
  });
});

describe("drafts from voice", () => {
  it("builds a recurring task draft with duration from start/end", () => {
    const d = taskDraftFromVoice(
      { ...noFields, title: "Academia", time: "07:00", endTime: "08:30", recurrence: "weekdays", weekdays: [1, 3] },
      "2026-12-03",
    );
    expect(d).toMatchObject({ title: "Academia", date: "2026-12-03", time: "07:00", duration: 90, weekdays: [1, 3] });
    expect(d.intervalDays).toBeUndefined();
  });

  it("defaults an event to today", () => {
    expect(eventDraftFromVoice({ ...noFields, title: "Show" }, "2026-12-03")).toMatchObject({
      title: "Show",
      date: "2026-12-03",
    });
  });
});

describe("applyTaskChanges", () => {
  it("changes only what was said and keeps the length when only the start moves", () => {
    const t = task({ title: "Dentista", time: "09:00", duration: 60, priority: "low" });
    const next = applyTaskChanges(t, { ...noFields, date: "2026-12-05", time: "10:00" });
    expect(next).toMatchObject({ title: "Dentista", date: "2026-12-05", time: "10:00", duration: 60, priority: "low" });
  });
});

describe("encodeWav", () => {
  it("writes a valid 16-bit mono PCM header", () => {
    const wav = encodeWav(new Float32Array([0, 1, -1]), 16000);
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(6);
    expect(view.getInt16(46, true)).toBe(0x7fff);
    expect(view.getInt16(48, true)).toBe(-0x8000);
  });
});

describe("collapseSameSeries", () => {
  const today = "2026-12-03";
  it("keeps only the next upcoming occurrence of one repeating task", () => {
    const tasks = [
      task({ id: "past", title: "Inglês", recurrence: "weekly", date: "2026-11-26" }),
      task({ id: "next", title: "Inglês", recurrence: "weekly", date: "2026-12-10" }),
      task({ id: "now", title: "Inglês", recurrence: "weekly", date: "2026-12-03" }),
    ];
    expect(collapseSameSeries(tasks, tasks, today).map((t) => t.id)).toEqual(["now"]);
  });
  it("leaves different items for the user to pick", () => {
    const tasks = [task({ id: "a", title: "A" }), task({ id: "b", title: "B" })];
    expect(collapseSameSeries(tasks, tasks, today)).toHaveLength(2);
  });
});

describe("ready-to-save items from voice", () => {
  it("fills the same defaults as the forms", () => {
    expect(newTaskFromVoice({ ...noFields, title: "Ligar pro banco" }, "2026-12-03")).toMatchObject({
      title: "Ligar pro banco",
      date: "2026-12-03",
      time: "—",
      tags: [],
    });
    expect(newEventFromVoice({ ...noFields, title: "Show", time: "20:00" }, "2026-12-03")).toMatchObject({
      color: "bg-primary",
      time: "20:00",
    });
  });
  it("summarises date, time and repetition", () => {
    expect(describeVoiceItem({ date: "2026-12-07", time: "07:00", recurrence: "weekdays" })).toBe("07/12 · 07:00 · repete");
    expect(describeVoiceItem({ date: "2026-12-07", time: "—" })).toBe("07/12");
  });
});
