import { useState } from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TaskDialog } from "@/components/TaskDialog";
import { EventDialog } from "@/pages/Calendar";
import { getData, useAppStore, useUserData, todayKey } from "@/store/useAppStore";
import { CalEvent, Task } from "@/store/types";
import { useCustomOptions } from "@/hooks/use-custom-options";
import { blobToWavBase64, useAudioRecorder } from "@/hooks/use-audio-recorder";
import { supabase } from "@/integrations/supabase/client";
import { materializeRecurringTask, recurringSiblings, splitWeekdayTask } from "@/lib/tasks";
import {
  VoiceCommand as Command,
  applyEventChanges,
  applyTaskChanges,
  buildVoiceContext,
  collapseSameSeries,
  describeVoiceItem,
  newEventFromVoice,
  newTaskFromVoice,
} from "@/lib/voiceCommand";
import { cn } from "@/lib/utils";

// Mirrors the TAGS list in TaskDialog.tsx / Calendar.tsx — the same
// pre-existing duplication pattern in this codebase.
const TAGS = ["Foco", "Trabalho", "Reunião", "Hábito", "Saúde", "Pessoal"];

type Phase = "idle" | "recording" | "processing";

/** What the result step is showing. Create/update flows end in the normal
 * Task/Event dialog, pre-filled, so the user always reviews before saving;
 * complete/delete end in a confirm. Nothing runs straight from the model. */
type Step =
  | { kind: "none" }
  | { kind: "message"; title: string; text: string }
  | { kind: "pick"; cmd: Command; options: (Task | CalEvent)[] }
  | { kind: "confirm-task"; cmd: Command; task: Task }
  | { kind: "confirm-event"; cmd: Command; event: CalEvent }
  | { kind: "task-form"; title: string; initial: Partial<Task>; editId?: string }
  | { kind: "event-form"; title: string; initial: Partial<CalEvent>; editId?: string };

const formatDate = (d: string) => {
  const [y, m, day] = d.split("-");
  return y && m && day ? `${day}/${m}` : d;
};

const label = (it: Task | CalEvent) =>
  `${it.title} · ${formatDate(it.date)}${it.time && it.time !== "—" ? ` ${it.time}` : ""}`;

const isTask = (it: Task | CalEvent): it is Task => "done" in it;

/**
 * "Comando por voz": the floating mic button (bottom-right, all screens). Tap to record, tap
 * again to send; the voice-command Edge Function transcribes and interprets
 * it (create / complete / delete / change a task or event), and this shows
 * the matching confirmation.
 */
export function VoiceCommand() {
  const data = useUserData();
  const addTask = useAppStore((s) => s.addTask);
  const updateTask = useAppStore((s) => s.updateTask);
  const toggleTask = useAppStore((s) => s.toggleTask);
  const removeTasks = useAppStore((s) => s.removeTasks);
  const addEvent = useAppStore((s) => s.addEvent);
  const updateEvent = useAppStore((s) => s.updateEvent);
  const removeEvent = useAppStore((s) => s.removeEvent);
  const { options: knownTags } = useCustomOptions("lumen-custom-tags", TAGS);
  const recorder = useAudioRecorder();

  const [phase, setPhase] = useState<Phase>("idle");
  const [step, setStep] = useState<Step>({ kind: "none" });
  const [formKey, setFormKey] = useState(0);

  if (recorder.status === "unsupported") return null;

  const close = () => setStep({ kind: "none" });

  const send = async (payload: { audio: string; mimeType: string }) => {
    const today = todayKey();
    const { data: cmd, error } = await supabase.functions.invoke<Command>("voice-command", {
      body: { ...payload, today, knownTags, items: buildVoiceContext(data, today) },
    });
    if (error || !cmd) {
      console.error("voice-command failed", error);
      toast.error("Não consegui processar o comando. Tente de novo.");
      return;
    }
    route(cmd);
  };

  const record = async () => {
    let clip: Blob;
    try {
      const pending = recorder.start();
      setPhase("recording");
      clip = await pending;
    } catch (e) {
      console.error(e);
      setPhase("idle");
      toast.error("Não consegui usar o microfone. Verifique a permissão de microfone para o app.");
      return;
    }
    if (clip.size === 0) {
      setPhase("idle");
      return;
    }
    setPhase("processing");
    try {
      const audio = await blobToWavBase64(clip);
      await send({ audio, mimeType: "audio/wav" });
    } catch (e) {
      console.error(e);
      toast.error("Não consegui ler o áudio gravado. Tente de novo.");
    } finally {
      setPhase("idle");
    }
  };

  /** Turns the model's answer into the next screen. */
  const route = (cmd: Command) => {
    const today = todayKey();
    const heard = cmd.transcript ? `Você disse: “${cmd.transcript}”` : "";

    if (cmd.action === "unknown") {
      setStep({ kind: "message", title: "Não entendi o comando", text: [heard, cmd.reply].filter(Boolean).join("\n\n") });
      return;
    }
    // Creating is saved straight away (asked for: no confirm step) — a
    // mis-heard item is one tap on "Desfazer" in the toast, instead of a form
    // to review every time. Changing/completing/deleting still confirm.
    if (cmd.action === "create_task") {
      const draft = newTaskFromVoice(cmd.fields, today);
      const before = new Set(getData(useAppStore.getState()).tasks.map((t) => t.id));
      materializeRecurringTask(draft).forEach(addTask);
      const createdTasks = getData(useAppStore.getState())
        .tasks.filter((t) => !before.has(t.id))
        .sort((a, b) => a.date.localeCompare(b.date));
      const created = createdTasks.map((t) => t.id);
      // The first real occurrence — a "toda segunda" task snaps forward to
      // the next Monday, which isn't necessarily the date that was said.
      toast.success(`Tarefa criada: ${draft.title}`, {
        description: describeVoiceItem(createdTasks[0] ?? draft),
        duration: 8000,
        action: { label: "Desfazer", onClick: () => removeTasks(created) },
      });
      return;
    }
    if (cmd.action === "create_event") {
      const draft = newEventFromVoice(cmd.fields, today);
      const before = new Set(getData(useAppStore.getState()).events.map((e) => e.id));
      addEvent(draft);
      const created = getData(useAppStore.getState())
        .events.filter((e) => !before.has(e.id))
        .map((e) => e.id);
      toast.success(`Evento criado: ${draft.title}`, {
        description: describeVoiceItem(draft),
        duration: 8000,
        action: { label: "Desfazer", onClick: () => created.forEach(removeEvent) },
      });
      return;
    }

    const isEventAction = cmd.action.endsWith("_event");
    const pool: (Task | CalEvent)[] = isEventAction ? data.events : data.tasks;
    const targets = cmd.targetIds
      .map((id) => pool.find((it) => it.id === id))
      .filter((it): it is Task | CalEvent => !!it);

    if (targets.length === 0) {
      setStep({
        kind: "message",
        title: isEventAction ? "Evento não encontrado" : "Tarefa não encontrada",
        text: `${heard}\n\nNão achei ${isEventAction ? "um evento" : "uma tarefa"} correspondente. Tente dizer o nome como está no app.`,
      });
      return;
    }
    const picked = collapseSameSeries(targets, data.tasks, today);
    if (picked.length > 1) {
      setStep({ kind: "pick", cmd, options: picked });
      return;
    }
    proceed(cmd, picked[0]);
  };

  const proceed = (cmd: Command, target: Task | CalEvent) => {
    if (cmd.action === "update_task" && isTask(target)) {
      setFormKey((k) => k + 1);
      setStep({ kind: "task-form", title: "Alterar tarefa", initial: applyTaskChanges(target, cmd.fields), editId: target.id });
    } else if (cmd.action === "update_event" && !isTask(target)) {
      setFormKey((k) => k + 1);
      setStep({ kind: "event-form", title: "Alterar evento", initial: applyEventChanges(target, cmd.fields), editId: target.id });
    } else if (isTask(target)) {
      setStep({ kind: "confirm-task", cmd, task: target });
    } else {
      setStep({ kind: "confirm-event", cmd, event: target });
    }
  };

  const finish = (msg: string) => {
    toast.success(msg);
    close();
  };

  const onMicClick = () => {
    if (phase === "recording") recorder.stop();
    else if (phase === "idle") void record();
  };

  const dangerOutline =
    "border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive";
  const danger = "bg-destructive text-destructive-foreground hover:bg-destructive/90";

  const renderConfirmTask = (cmd: Command, task: Task) => {
    if (cmd.action === "complete_task" || cmd.action === "uncomplete_task") {
      const complete = cmd.action === "complete_task";
      const already = task.done === complete;
      return (
        <>
          <DialogHeader>
            <DialogTitle>{complete ? "Concluir tarefa?" : "Desmarcar tarefa?"}</DialogTitle>
            <DialogDescription>{label(task)}</DialogDescription>
          </DialogHeader>
          {already && (
            <p className="text-sm text-muted-foreground">
              Ela já está {complete ? "concluída" : "pendente"}.
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={close}>
              Cancelar
            </Button>
            {!already && (
              <Button
                onClick={() => {
                  toggleTask(task.id);
                  finish(complete ? "Tarefa concluída." : "Tarefa desmarcada.");
                }}
              >
                {complete ? "Concluir" : "Desmarcar"}
              </Button>
            )}
          </DialogFooter>
        </>
      );
    }

    // delete_task
    const all = recurringSiblings(data.tasks, task);
    const fromHere = all.filter((t) => t.date >= task.date);
    const del = (ids: string[]) => {
      removeTasks(ids);
      finish(ids.length > 1 ? `${ids.length} tarefas excluídas.` : "Tarefa excluída.");
    };
    return (
      <>
        <DialogHeader>
          <DialogTitle>Excluir tarefa?</DialogTitle>
          <DialogDescription>
            {label(task)}
            {all.length > 1 && ` — se repete (${all.length} ocorrências no app).`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <Button
            className={cmd.scope === "one" || all.length === 1 ? danger : dangerOutline}
            variant={cmd.scope === "one" || all.length === 1 ? "default" : "outline"}
            onClick={() => del([task.id])}
          >
            {all.length > 1 ? "Só esta" : "Excluir"}
          </Button>
          {fromHere.length > 1 && fromHere.length < all.length && (
            <Button
              className={cmd.scope === "future" ? danger : dangerOutline}
              variant={cmd.scope === "future" ? "default" : "outline"}
              onClick={() => del(fromHere.map((t) => t.id))}
            >
              Esta e as próximas ({fromHere.length})
            </Button>
          )}
          {all.length > 1 && (
            <Button
              className={cmd.scope === "all" ? danger : dangerOutline}
              variant={cmd.scope === "all" ? "default" : "outline"}
              onClick={() => del(all.map((t) => t.id))}
            >
              Todas as repetições ({all.length})
            </Button>
          )}
          <Button variant="ghost" onClick={close}>
            Cancelar
          </Button>
        </div>
      </>
    );
  };

  const dialogOpen = step.kind === "message" || step.kind === "pick" || step.kind.startsWith("confirm");

  return (
    <>
      <button
        type="button"
        onClick={onMicClick}
        disabled={phase === "processing"}
        aria-label={phase === "recording" ? "Parar e enviar comando de voz" : "Comando por voz"}
        title={phase === "recording" ? "Toque para enviar" : "Comando por voz"}
        // Bottom-right floating bubble (the slot GlobalSearch used to hold),
        // above the mobile tab bar and clear of the home indicator.
        className={cn(
          "fixed bottom-[calc(5.5rem+theme(spacing.safe-bottom))] right-[calc(1.25rem+theme(spacing.safe-right))] z-40 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-primary text-primary-foreground shadow-elegant transition-transform hover:scale-105 active:scale-95 disabled:opacity-80 md:bottom-[calc(1.5rem+theme(spacing.safe-bottom))] md:right-[calc(1.5rem+theme(spacing.safe-right))]",
          phase === "recording" && "animate-pulse bg-destructive bg-none",
        )}
      >
        {phase === "processing" ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : phase === "recording" ? (
          <Square className="h-5 w-5" fill="currentColor" />
        ) : (
          <Mic className="h-6 w-6" />
        )}
      </button>

      {/* While recording: a clear "speak now" panel with a big send button,
          easier to hit on a phone than the small header icon. */}
      <Dialog open={phase === "recording"} onOpenChange={(o) => !o && recorder.cancel()}>
        <DialogContent className="border-border bg-card">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Mic className="h-5 w-5 animate-pulse text-destructive" /> Ouvindo…
            </DialogTitle>
            <DialogDescription>
              Fale seu comando. Ex.: “academia toda segunda e quarta às 7h”, “marca reunião como feita”, “apaga
              todas as repetições de inglês”, “muda o dentista pra sexta às 10h”.
            </DialogDescription>
          </DialogHeader>
          <Button onClick={() => recorder.stop()} className="bg-gradient-primary">
            Pronto, enviar
          </Button>
          <Button variant="ghost" onClick={() => recorder.cancel()}>
            Cancelar
          </Button>
          <p className="text-center text-[11px] text-muted-foreground">
            Para sozinho depois de {recorder.maxSeconds} segundos.
          </p>
        </DialogContent>
      </Dialog>

      <Dialog open={dialogOpen} onOpenChange={(o) => !o && close()}>
        <DialogContent className="border-border bg-card">
          {step.kind === "message" && (
            <>
              <DialogHeader>
                <DialogTitle>{step.title}</DialogTitle>
              </DialogHeader>
              <p className="whitespace-pre-line text-sm text-muted-foreground">{step.text}</p>
              <DialogFooter>
                <Button onClick={close}>Ok</Button>
              </DialogFooter>
            </>
          )}

          {step.kind === "pick" && (
            <>
              <DialogHeader>
                <DialogTitle>Qual delas?</DialogTitle>
                <DialogDescription>Você disse: “{step.cmd.transcript}”</DialogDescription>
              </DialogHeader>
              <div className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto">
                {step.options.map((it) => (
                  <Button
                    key={it.id}
                    variant="outline"
                    className="h-auto justify-start whitespace-normal py-2 text-left"
                    onClick={() => proceed(step.cmd, it)}
                  >
                    {label(it)}
                  </Button>
                ))}
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={close}>
                  Cancelar
                </Button>
              </DialogFooter>
            </>
          )}

          {step.kind === "confirm-task" && renderConfirmTask(step.cmd, step.task)}

          {step.kind === "confirm-event" && (
            <>
              <DialogHeader>
                <DialogTitle>Excluir evento?</DialogTitle>
                <DialogDescription>{label(step.event)}</DialogDescription>
              </DialogHeader>
              <DialogFooter className="gap-2">
                <Button variant="outline" onClick={close}>
                  Cancelar
                </Button>
                <Button
                  className={danger}
                  onClick={() => {
                    removeEvent(step.event.id);
                    finish("Evento excluído.");
                  }}
                >
                  Excluir
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {step.kind === "task-form" && (
        <TaskDialog
          key={`t-${formKey}`}
          title={step.title}
          initial={step.initial}
          open
          onOpenChange={(o) => !o && close()}
          onSave={(v) => {
            if (!step.editId) {
              materializeRecurringTask(v).forEach(addTask);
              toast.success("Tarefa criada.");
              return;
            }
            const original = data.tasks.find((t) => t.id === step.editId);
            const [first, ...rest] = splitWeekdayTask(v);
            const groupId =
              rest.length > 0 ? (original?.groupId ?? original?.seriesId ?? step.editId) : original?.groupId;
            updateTask(step.editId, groupId ? { ...first, groupId } : first);
            rest.forEach((r) => addTask({ ...r, groupId }));
            toast.success("Tarefa alterada.");
          }}
        />
      )}

      {step.kind === "event-form" && (
        <EventDialog
          key={`e-${formKey}`}
          title={step.title}
          initial={step.initial}
          open
          onOpenChange={(o) => !o && close()}
          onSave={(v) => {
            if (step.editId) {
              updateEvent(step.editId, v);
              toast.success("Evento alterado.");
            } else {
              addEvent(v);
              toast.success("Evento criado.");
            }
          }}
        />
      )}
    </>
  );
}
