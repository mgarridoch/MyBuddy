-- Fase 3 (Opcional / Camino B): Programar el reinicio diario de la lista "Rutinas"
-- todos los días a las 08:00 UTC (05:00 AM Chile en horario de verano / 04:00 AM en invierno),
-- antes de las Acciones Programadas matutinas de Gemini.
--
-- ANTES DE EJECUTAR ESTE SQL EN SUPABASE SQL EDITOR:
-- 1. Despliega la Edge Function `daily-routines-reset`.
-- 2. Agrega el secret `CRON_SECRET` (cualquier clave larga aleatoria) en:
--    Supabase Dashboard -> Edge Functions -> Secrets.
-- 3. Reemplaza <TU_PROJECT_REF> (ej: abcdefghijklmnop) y <TU_CRON_SECRET> abajo.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Si ya existía un job con el mismo nombre, lo reemplazamos limpiamente
SELECT cron.unschedule('mybuddy-daily-routines-reset')
WHERE EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'mybuddy-daily-routines-reset'
);

SELECT cron.schedule(
  'mybuddy-daily-routines-reset',
  '0 8 * * *',
  $$
  SELECT net.http_post(
    url := 'https://<TU_PROJECT_REF>.supabase.co/functions/v1/daily-routines-reset',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', '<TU_CRON_SECRET>'
    ),
    body := '{}'::jsonb
  );
  $$
);
