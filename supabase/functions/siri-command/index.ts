// "Siri": endpoint for an iOS Shortcut ("E aí Siri, Lumen"). The Shortcut asks
// for a spoken sentence, POSTs it here with the user's personal code, and
// speaks back whatever text this returns — so EVERY answer, errors included,
// is a short plain-text sentence meant to be read aloud.
//
// Body (JSON): { "codigo": "<personal code>", "texto": "<what was said>" }
//
// Flow: code -> user (SHA-256 lookup in siri_tokens, service role) -> load
// that user's user_data blob -> ask the voice-command function to interpret
// the sentence (same model/prompt as the in-app mic) -> apply it here ->
// save the blob back (optimistic check on updated_at) -> reply.
//
// Only CREATE (task/event) and COMPLETE/UNCOMPLETE run from Siri. Deleting
// and changing need the user to SEE what's affected, so those answer with a
// pointer to the in-app mic instead.
//
// verify_jwt is OFF for this function on purpose: a Shortcut can't hold a
// Supabase session. Auth is the personal code, checked below.
//
// Mirrors, server-side, client logic that lives in src/: recurrence dates
// (src/lib/date.ts), pre-creating occurrences (materializeRecurringTask in
// src/lib/tasks.ts) and completing a recurring task (toggleTask in
// src/store/slices/tasksSlice.ts). Keep them in step if those change.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { Command, Json, apply, contextItems, sha256Hex, todayInBrazil } from "./logic.ts";

const say = (text: string, status = 200) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

// ---------- handler ----------

Deno.serve(async (req) => {
  if (req.method !== "POST") return say("Use POST.", 405);

  let body: Json;
  try {
    body = await req.json();
  } catch {
    return say("O atalho enviou um pedido inválido. Confira o passo do corpo JSON no atalho.");
  }
  const code = typeof body?.codigo === "string" ? body.codigo.trim() : "";
  const text = typeof body?.texto === "string" ? body.texto.trim().slice(0, 500) : "";
  if (!code) return say("Falta o código da Siri no atalho. Gere um nas Configurações do Lumen.");
  if (!text) return say("Não ouvi nenhum pedido.");

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { data: tokenRow } = await admin
    .from("siri_tokens")
    .select("user_id")
    .eq("token_hash", await sha256Hex(code))
    .maybeSingle();
  if (!tokenRow) return say("Esse código da Siri não vale mais. Gere um novo nas Configurações do Lumen e atualize o atalho.");
  const userId = tokenRow.user_id as string;
  const today = todayInBrazil();

  // Two tries: if the app saved in between our read and write, re-read and
  // apply again rather than overwrite the user's change.
  let cmd: Command | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: row } = await admin.from("user_data").select("data, updated_at").eq("user_id", userId).maybeSingle();
    const data: Json = row?.data && typeof row.data === "object" ? structuredClone(row.data) : {};

    const knownTags: string[] = [
      ...new Set(["Foco", "Trabalho", "Reunião", "Hábito", "Saúde", "Pessoal", ...(data.tasks ?? []).flatMap((t: Json) => t.tags ?? [])]),
    ].filter((t) => typeof t === "string");

    if (!cmd) {
      // Interpret once; reuse on the retry.
      const res = await fetch(`${url}/functions/v1/voice-command`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${Deno.env.get("SUPABASE_ANON_KEY")}`,
        },
        body: JSON.stringify({ transcript: text, today, knownTags, items: contextItems(data, today) }),
      });
      if (!res.ok) {
        console.error("voice-command failed", res.status, await res.text());
        return say("O Lumen não conseguiu entender agora. Tente de novo daqui a pouco.");
      }
      cmd = (await res.json()) as Command;
    }

    const { reply, changed } = apply(cmd, data, today);
    if (!changed) return say(reply);

    const now = new Date().toISOString();
    const query = row
      ? admin.from("user_data").update({ data, updated_at: now }).eq("user_id", userId).eq("updated_at", row.updated_at)
      : admin.from("user_data").insert({ user_id: userId, data, updated_at: now });
    const { data: saved, error } = await query.select("user_id");
    if (!error && saved && saved.length > 0) return say(reply);
    console.warn("save conflict/error, retrying", error);
  }
  return say("Não consegui salvar agora. Tente de novo.");
});
