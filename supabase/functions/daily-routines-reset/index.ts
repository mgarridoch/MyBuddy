// Supabase Edge Function: daily-routines-reset
// Se ejecuta diariamente vía pg_cron (~05:00 AM Chile) para:
// 1. Consolidar en public.habit_logs cualquier rutina completada ayer en Google Tasks / Gemini.
// 2. Reiniciar la lista "Rutinas" en Google Tasks para HOY (status: needsAction, due: hoy)
//    y mover al próximo día programado las rutinas que no tocan hoy.
//
// Secrets requeridos en Supabase Dashboard -> Edge Functions -> Secrets:
//   - GOOGLE_CLIENT_ID
//   - GOOGLE_CLIENT_SECRET
//   - CRON_SECRET

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const GOOGLE_TASKS_BASE = 'https://tasks.googleapis.com/tasks/v1';
const ROUTINES_LIST_TITLE = 'Rutinas';
const CHILE_TIMEZONE = 'America/Santiago';

interface TokenRow {
  user_id: string;
  refresh_token: string;
  tasks_routine_list_id: string | null;
}

interface HabitRow {
  id: number;
  user_id: string;
  name: string;
  frequency: number[];
  created_at?: string;
  google_task_id: string | null;
  google_synced_date: string | null;
}

interface RawGoogleTask {
  id: string;
  title?: string;
  status?: 'needsAction' | 'completed';
  due?: string;
  completed?: string;
  deleted?: boolean;
}

const jsonResponse = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const formatDateInTimeZone = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

const getIsoWeekdayFromDateStr = (dateStr: string): number => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
};

const addDaysToDateStr = (dateStr: string, days: number): string => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
};

const getNextScheduledDateStr = (frequency: number[], todayStr: string): string => {
  if (Array.isArray(frequency) && frequency.length > 0) {
    for (let offset = 1; offset <= 7; offset++) {
      const candidate = addDaysToDateStr(todayStr, offset);
      if (frequency.includes(getIsoWeekdayFromDateStr(candidate))) {
        return candidate;
      }
    }
  }
  return addDaysToDateStr(todayStr, 1);
};

const normalizeKey = (s: string) => s.trim().toLowerCase();

async function refreshAccessToken(
  clientId: string,
  clientSecret: string,
  refreshToken: string
): Promise<string | null> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    console.warn('Error renovando token en daily-routines-reset:', data);
    return null;
  }
  return data.access_token as string;
}

async function googleFetch<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${GOOGLE_TASKS_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Google Tasks API ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

async function resolveRoutinesListId(
  accessToken: string,
  cachedId: string | null
): Promise<string> {
  if (cachedId) {
    try {
      const existing = await googleFetch<{ id?: string }>(
        accessToken,
        `/users/@me/lists/${encodeURIComponent(cachedId)}`
      );
      if (existing?.id) return existing.id;
    } catch {
      // Lista eliminada o inválida -> buscamos por nombre
    }
  }

  const listsRes = await googleFetch<{ items?: { id: string; title?: string }[] }>(
    accessToken,
    '/users/@me/lists?maxResults=100'
  );
  const found = (listsRes.items || []).find(
    (l) => normalizeKey(l.title || '') === normalizeKey(ROUTINES_LIST_TITLE)
  );
  if (found) return found.id;

  const created = await googleFetch<{ id: string }>(accessToken, '/users/@me/lists', {
    method: 'POST',
    body: JSON.stringify({ title: ROUTINES_LIST_TITLE }),
  });
  return created.id;
}

Deno.serve(async (req: Request) => {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const googleClientId = Deno.env.get('GOOGLE_CLIENT_ID');
    const googleClientSecret = Deno.env.get('GOOGLE_CLIENT_SECRET');
    const cronSecret = Deno.env.get('CRON_SECRET');

    if (!supabaseUrl || !supabaseServiceRoleKey || !googleClientId || !googleClientSecret) {
      return jsonResponse({ error: 'MISSING_ENV_SECRETS' }, 500);
    }

    // Autenticación del cron: x-cron-secret o Authorization con Service Role
    const reqCronSecret = req.headers.get('x-cron-secret');
    const reqAuth = req.headers.get('Authorization');
    const isAuthorized =
      (cronSecret && reqCronSecret === cronSecret) ||
      reqAuth === `Bearer ${supabaseServiceRoleKey}`;

    if (!isAuthorized) {
      return jsonResponse({ error: 'UNAUTHORIZED' }, 401);
    }

    const admin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const todayStr = formatDateInTimeZone(new Date(), CHILE_TIMEZONE);
    const todayDow = getIsoWeekdayFromDateStr(todayStr);

    const { data: tokenRows, error: tokensError } = await admin
      .from('user_google_tokens')
      .select('user_id, refresh_token, tasks_routine_list_id');

    if (tokensError) {
      console.error('Error leyendo user_google_tokens:', tokensError);
      return jsonResponse({ error: 'DB_TOKENS_ERROR' }, 500);
    }

    let usersProcessed = 0;
    let logsConsolidated = 0;
    let tasksReset = 0;
    let tasksCreated = 0;

    for (const row of (tokenRows || []) as TokenRow[]) {
      try {
        const accessToken = await refreshAccessToken(
          googleClientId,
          googleClientSecret,
          row.refresh_token
        );
        if (!accessToken) continue;

        const routineListId = await resolveRoutinesListId(
          accessToken,
          row.tasks_routine_list_id
        );

        if (routineListId !== row.tasks_routine_list_id) {
          await admin
            .from('user_google_tokens')
            .update({
              tasks_routine_list_id: routineListId,
              updated_at: new Date().toISOString(),
            })
            .eq('user_id', row.user_id);
        }

        const [{ data: habitsData }, { data: todayLogsData }] = await Promise.all([
          admin
            .from('habits')
            .select('id, user_id, name, frequency, created_at, google_task_id, google_synced_date')
            .eq('user_id', row.user_id),
          admin
            .from('habit_logs')
            .select('habit_id')
            .eq('date', todayStr),
        ]);

        const habits = (habitsData || []) as HabitRow[];
        const todayCompletedIds = new Set(
          (todayLogsData || []).map((l: { habit_id: number }) => l.habit_id)
        );

        const gTasksRes = await googleFetch<{ items?: RawGoogleTask[] }>(
          accessToken,
          `/lists/${encodeURIComponent(routineListId)}/tasks?maxResults=100&showCompleted=true&showHidden=true`
        );
        const gTasks = (gTasksRes.items || []).filter((t) => !t.deleted);

        const gTaskById = new Map<string, RawGoogleTask>();
        const gTaskByTitle = new Map<string, RawGoogleTask>();
        for (const t of gTasks) {
          gTaskById.set(t.id, t);
          const norm = normalizeKey(t.title || '');
          if (norm && !gTaskByTitle.has(norm)) {
            gTaskByTitle.set(norm, t);
          }
        }

        for (const habit of habits) {
          const scheduledToday =
            Array.isArray(habit.frequency) && habit.frequency.includes(todayDow);
          const targetDueDate = scheduledToday
            ? todayStr
            : getNextScheduledDateStr(habit.frequency, todayStr);
          const targetDueIso = `${targetDueDate}T00:00:00.000Z`;

          const matched =
            (habit.google_task_id ? gTaskById.get(habit.google_task_id) : undefined) ??
            gTaskByTitle.get(normalizeKey(habit.name));

          if (!matched) {
            const doneToday = scheduledToday && todayCompletedIds.has(habit.id);
            const created = await googleFetch<{ id: string }>(
              accessToken,
              `/lists/${encodeURIComponent(routineListId)}/tasks`,
              {
                method: 'POST',
                body: JSON.stringify({
                  title: habit.name,
                  due: targetDueIso,
                  status: doneToday ? 'completed' : 'needsAction',
                }),
              }
            );

            await admin
              .from('habits')
              .update({
                google_task_id: created.id,
                google_synced_date: todayStr,
              })
              .eq('id', habit.id);

            tasksCreated++;
            continue;
          }

          // 1. Consolidar en habit_logs si fue completada en Gemini/Google Tasks
          let completedTodayInGoogle = false;
          if (matched.status === 'completed') {
            const completedDateStr = matched.completed
              ? formatDateInTimeZone(new Date(matched.completed), CHILE_TIMEZONE)
              : matched.due?.split('T')[0] || todayStr;

            if (completedDateStr === todayStr) {
              completedTodayInGoogle = true;
            }

            const { error: logErr } = await admin
              .from('habit_logs')
              .upsert(
                [{ habit_id: habit.id, date: completedDateStr, completed: true }],
                { onConflict: 'habit_id,date', ignoreDuplicates: true }
              );

            if (!logErr) {
              logsConsolidated++;
              if (completedDateStr === todayStr) {
                todayCompletedIds.add(habit.id);
              }
            }
          }

          // 2. Reiniciar para hoy (o mover al próximo día programado)
          const doneToday =
            scheduledToday && (todayCompletedIds.has(habit.id) || completedTodayInGoogle);
          const desiredStatus = doneToday ? 'completed' : 'needsAction';
          const currentDueDate = matched.due ? matched.due.split('T')[0] : null;

          if (
            matched.title !== habit.name ||
            currentDueDate !== targetDueDate ||
            matched.status !== desiredStatus
          ) {
            const patchBody: Record<string, unknown> = {
              title: habit.name,
              due: targetDueIso,
              status: desiredStatus,
            };
            if (desiredStatus === 'needsAction') {
              patchBody.completed = null;
            }

            await googleFetch(
              accessToken,
              `/lists/${encodeURIComponent(routineListId)}/tasks/${encodeURIComponent(matched.id)}`,
              {
                method: 'PATCH',
                body: JSON.stringify(patchBody),
              }
            );
            tasksReset++;
          }

          await admin
            .from('habits')
            .update({
              google_task_id: matched.id,
              google_synced_date: todayStr,
            })
            .eq('id', habit.id);
        }

        usersProcessed++;
      } catch (userErr) {
        console.error(`Error procesando usuario ${row.user_id}:`, userErr);
      }
    }

    return jsonResponse({
      ok: true,
      dateChile: todayStr,
      usersProcessed,
      logsConsolidated,
      tasksReset,
      tasksCreated,
    });
  } catch (err) {
    console.error('Error inesperado en daily-routines-reset:', err);
    return jsonResponse({ error: 'INTERNAL_ERROR' }, 500);
  }
});
