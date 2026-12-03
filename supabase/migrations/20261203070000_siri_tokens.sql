-- "Siri" integration: one personal code per user, used by an iOS Shortcut to
-- call the siri-command Edge Function without the user's session.
-- Only a SHA-256 hash of the code is stored (the client generates the code,
-- shows it once, and saves just the hash), so a database leak doesn't reveal
-- working codes. One row per user: generating a new code replaces the old.
CREATE TABLE IF NOT EXISTS public.siri_tokens (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.siri_tokens ENABLE ROW LEVEL SECURITY;

-- Users manage only their own row. The Edge Function looks codes up with the
-- service role, which bypasses RLS.
CREATE POLICY "siri_tokens_select_own" ON public.siri_tokens
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "siri_tokens_insert_own" ON public.siri_tokens
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
CREATE POLICY "siri_tokens_update_own" ON public.siri_tokens
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "siri_tokens_delete_own" ON public.siri_tokens
  FOR DELETE TO authenticated USING (auth.uid() = user_id);
