-- Fase 1 (Camino B): Almacenamiento seguro del refresh_token de Google OAuth
-- y metadata de sincronización con Google Tasks por usuario.
-- Ejecutar en Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS public.user_google_tokens (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  refresh_token TEXT NOT NULL,
  tasks_routine_list_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_google_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own google token row" ON public.user_google_tokens;
CREATE POLICY "Users can view own google token row"
  ON public.user_google_tokens
  FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own google token" ON public.user_google_tokens;
CREATE POLICY "Users can insert own google token"
  ON public.user_google_tokens
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own google token" ON public.user_google_tokens;
CREATE POLICY "Users can update own google token"
  ON public.user_google_tokens
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own google token" ON public.user_google_tokens;
CREATE POLICY "Users can delete own google token"
  ON public.user_google_tokens
  FOR DELETE
  USING (auth.uid() = user_id);
