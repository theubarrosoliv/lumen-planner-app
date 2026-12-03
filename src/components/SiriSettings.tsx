import { useEffect, useState } from "react";
import { Check, Copy, KeyRound, Loader2, Mic } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { useAppStore } from "@/store/useAppStore";

const SIRI_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/siri-command`;

/** 32 random bytes as URL-safe base64 — the personal code the Shortcut sends. */
function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-1">
      <p className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs">
          {value}
        </code>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={`Copiar ${label}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch {
              toast.error("Não consegui copiar. Toque e segure no texto para copiar.");
            }
          }}
        >
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

/**
 * Settings card for "E aí Siri, Lumen": generates the personal code an iOS
 * Shortcut sends to the siri-command Edge Function, and explains how to
 * build that Shortcut (Apple doesn't allow distributing a ready-made one
 * without iCloud, so the steps are spelled out with copy buttons).
 *
 * Only a SHA-256 hash of the code is stored (table siri_tokens); the code
 * itself is shown once, right after it's generated.
 */
export function SiriSettings() {
  const userId = useAppStore((s) => s.currentUserId);
  const [activeSince, setActiveSince] = useState<string | null | undefined>(undefined);
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!userId) return;
    supabase
      .from("siri_tokens")
      .select("created_at")
      .eq("user_id", userId)
      .maybeSingle()
      .then(({ data }) => setActiveSince(data?.created_at ?? null));
  }, [userId]);

  const generate = async () => {
    if (!userId) return;
    setBusy(true);
    const fresh = newCode();
    const { error } = await supabase
      .from("siri_tokens")
      .upsert(
        { user_id: userId, token_hash: await sha256Hex(fresh), created_at: new Date().toISOString() },
        { onConflict: "user_id" },
      );
    setBusy(false);
    if (error) {
      console.error(error);
      toast.error("Não consegui gerar o código. Tente de novo.");
      return;
    }
    setCode(fresh);
    setActiveSince(new Date().toISOString());
  };

  const revoke = async () => {
    if (!userId) return;
    setBusy(true);
    const { error } = await supabase.from("siri_tokens").delete().eq("user_id", userId);
    setBusy(false);
    if (error) {
      toast.error("Não consegui desativar. Tente de novo.");
      return;
    }
    setCode(null);
    setActiveSince(null);
    toast.success("Código desativado. O atalho da Siri parou de funcionar.");
  };

  const since = activeSince ? new Date(activeSince).toLocaleDateString("pt-BR") : null;

  return (
    <div className="rounded-2xl border border-border bg-gradient-card p-6">
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border bg-secondary/40">
          <Mic className="h-5 w-5 text-primary-glow" />
        </div>
        <div className="min-w-0">
          <h2 className="font-display text-xl">Siri</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Diga “E aí Siri, Lumen” para criar ou concluir tarefas sem abrir o app.
          </p>
        </div>
      </div>

      <div className="mt-5 space-y-3">
        {activeSince === undefined ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : code ? (
          <div className="space-y-3 rounded-xl border border-primary/40 bg-primary/5 p-4">
            <p className="text-sm">
              Este é o seu código. <strong>Ele só aparece agora</strong>: copie e cole no atalho (passo 4 abaixo). Não
              compartilhe com ninguém.
            </p>
            <CopyField label="Código da Siri" value={code} />
          </div>
        ) : since ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <KeyRound className="h-4 w-4" /> Código ativo desde {since}.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">Nenhum código ativo ainda.</p>
        )}

        <div className="flex flex-wrap gap-2">
          <Button onClick={generate} disabled={busy} className="bg-gradient-primary">
            {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {since ? "Gerar novo código" : "Gerar código da Siri"}
          </Button>
          {since && (
            <Button variant="outline" onClick={revoke} disabled={busy} className="text-destructive hover:text-destructive">
              Desativar
            </Button>
          )}
        </div>
        {since && !code && (
          <p className="text-[11px] text-muted-foreground">
            Gerar um novo código desativa o anterior: atualize o atalho com o novo.
          </p>
        )}
      </div>

      <details className="group mt-6 rounded-xl border border-border bg-secondary/20 p-4" open={!!code}>
        <summary className="cursor-pointer text-sm font-medium">Como criar o atalho no iPhone</summary>
        <ol className="mt-4 list-decimal space-y-4 pl-5 text-sm text-muted-foreground marker:text-primary-glow">
          <li>
            Abra o app <strong className="text-foreground">Atalhos</strong> e toque em{" "}
            <strong className="text-foreground">+</strong>. Toque no nome lá em cima e chame o atalho de{" "}
            <strong className="text-foreground">Lumen</strong> — é o que você vai falar para a Siri.
          </li>
          <li>
            Adicione a ação <strong className="text-foreground">Pedir Entrada</strong>. Deixe o tipo como Texto e, na
            pergunta, escreva <em>O que você quer fazer?</em>
          </li>
          <li>
            Adicione a ação <strong className="text-foreground">Obter Conteúdo do URL</strong> e cole este endereço:
            <div className="mt-2">
              <CopyField label="Endereço" value={SIRI_URL} />
            </div>
          </li>
          <li>
            Na mesma ação, toque na setinha para mostrar mais opções:
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                <strong className="text-foreground">Método:</strong> POST
              </li>
              <li>
                <strong className="text-foreground">Corpo da Solicitação:</strong> JSON
              </li>
              <li>
                Toque em <em>Adicionar novo campo</em> → <em>Texto</em>. Chave: <code>codigo</code>. Valor: cole o seu
                código da Siri.
              </li>
              <li>
                Adicione outro campo <em>Texto</em>. Chave: <code>texto</code>. Valor: toque e escolha a variável{" "}
                <strong className="text-foreground">Entrada Fornecida</strong>.
              </li>
            </ul>
          </li>
          <li>
            Adicione a ação <strong className="text-foreground">Mostrar Resultado</strong> com{" "}
            <em>Conteúdo do URL</em>. É a resposta que a Siri vai falar.
          </li>
          <li>
            Pronto. Diga <strong className="text-foreground">“E aí Siri, Lumen”</strong> e fale o pedido, por exemplo:
            “academia toda segunda e quarta às 7”, “dentista amanhã às 10h”, “evento show sábado às 20h” ou “marca
            inglês como feito”.
          </li>
        </ol>
        <p className="mt-4 text-[11px] text-muted-foreground">
          Pela Siri dá para criar tarefas e eventos e concluir tarefas. Para excluir ou alterar, use o microfone
          dentro do app.
        </p>
      </details>
    </div>
  );
}
