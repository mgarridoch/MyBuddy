-- Fase 3: Columnas de sincronización bidireccional con Google Tasks
-- y protección contra duplicados en tasks, habits y habit_logs.
-- Ejecutar en Supabase SQL Editor.

-- 1. Columnas de vínculo con Google Tasks en public.tasks
ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS google_task_id TEXT,
  ADD COLUMN IF NOT EXISTS google_list_id TEXT,
  ADD COLUMN IF NOT EXISTS google_updated_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_user_google_task_id
  ON public.tasks (user_id, google_task_id)
  WHERE google_task_id IS NOT NULL;

-- 2. Columnas de vínculo con la lista "Rutinas" en public.habits
ALTER TABLE public.habits
  ADD COLUMN IF NOT EXISTS google_task_id TEXT,
  ADD COLUMN IF NOT EXISTS google_synced_date DATE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_habits_user_google_task_id
  ON public.habits (user_id, google_task_id)
  WHERE google_task_id IS NOT NULL;

-- 3. Asegurar unicidad en public.habit_logs (habit_id, date) para consolidar checks
-- provenientes de Gemini/cron sin generar duplicados
DELETE FROM public.habit_logs a
USING public.habit_logs b
WHERE a.id > b.id
  AND a.habit_id = b.habit_id
  AND a.date = b.date;

CREATE UNIQUE INDEX IF NOT EXISTS idx_habit_logs_habit_date
  ON public.habit_logs (habit_id, date);
