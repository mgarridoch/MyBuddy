import { addDays, format, getDay, isBefore, startOfDay, subDays } from 'date-fns';
import { supabase } from './supabase';
import type { GoogleTask, GoogleTaskList, Habit, Task } from '../types';
import {
  createGoogleTask,
  createGoogleTaskList,
  deleteGoogleTask,
  ensureRoutinesTaskList,
  getGoogleTaskLists,
  getGoogleTasks,
  moveGoogleTaskToList,
  toggleGoogleTask,
  updateGoogleTask,
  withGoogleTokenRetry,
} from './googleTasksService';

export interface GoogleSyncSummary {
  tasksChanged: boolean;
  habitsChanged: boolean;
  logsChanged: boolean;
  tasksPulled: number;
  tasksUpdated: number;
  tasksDeleted: number;
  tasksMigrated: number;
  routineLogsConsolidated: number;
  defaultListId: string | null;
  routineListId: string | null;
  taskLists: GoogleTaskList[];
}

const normalizeKey = (value: string): string => value.trim().toLowerCase();

const getIsoWeekday = (date: Date): number => {
  const dow = getDay(date);
  return dow === 0 ? 7 : dow;
};

export const isHabitScheduledForDate = (habit: Habit, targetDate: Date): boolean => {
  const dow = getIsoWeekday(targetDate);
  if (!habit.frequency.includes(dow)) return false;
  if (habit.created_at) {
    const creationDate = startOfDay(new Date(habit.created_at));
    if (isBefore(startOfDay(targetDate), creationDate)) return false;
  }
  return true;
};

export const getNextScheduledDateStr = (frequency: number[], fromDate: Date): string => {
  if (frequency.length > 0) {
    for (let offset = 1; offset <= 7; offset++) {
      const candidate = addDays(fromDate, offset);
      if (frequency.includes(getIsoWeekday(candidate))) {
        return format(candidate, 'yyyy-MM-dd');
      }
    }
  }
  return format(addDays(fromDate, 1), 'yyyy-MM-dd');
};

const isRecentCompletedGoogleTask = (gTask: GoogleTask, cutoffDate: Date): boolean => {
  const refIso = gTask.completedAt || gTask.updatedAt;
  if (refIso) {
    const parsed = new Date(refIso);
    if (!Number.isNaN(parsed.getTime()) && parsed >= cutoffDate) {
      return true;
    }
  }
  if (gTask.dueDate) {
    const cutoffStr = format(cutoffDate, 'yyyy-MM-dd');
    if (gTask.dueDate >= cutoffStr) {
      return true;
    }
  }
  return false;
};

const resolveOrCreateListForCategory = async (
  accessToken: string,
  category: string,
  lists: GoogleTaskList[],
  routineListId: string
): Promise<GoogleTaskList> => {
  const cleanCat = (category || 'Inbox').trim();
  const defaultList = lists.find((l) => l.isDefault) ?? lists[0];

  if (!cleanCat || normalizeKey(cleanCat) === 'inbox') {
    if (!defaultList) {
      throw new Error('No se encontró la lista por defecto en Google Tasks');
    }
    return defaultList;
  }

  const existing = lists.find(
    (l) => l.id !== routineListId && !l.isDefault && normalizeKey(l.title) === normalizeKey(cleanCat)
  );
  if (existing) return existing;

  const created = await createGoogleTaskList(accessToken, cleanCat);
  lists.push(created);
  return created;
};

/**
 * Sube una sola vez las tareas PENDIENTES de Supabase que aún no tienen google_task_id.
 * Las tareas completadas antiguas se quedan en el historial de Supabase sin ensuciar Google Tasks.
 */
export const migratePendingLocalTasksToGoogle = async (
  accessToken: string,
  localTasks: Task[],
  lists: GoogleTaskList[],
  routineListId: string,
  existingGoogleTasksByList: Map<string, GoogleTask[]>
): Promise<number> => {
  const pendingUnlinked = localTasks.filter((t) => !t.google_task_id && !t.completed);
  if (pendingUnlinked.length === 0) return 0;

  let migratedCount = 0;

  for (const localTask of pendingUnlinked) {
    try {
      const targetList = await resolveOrCreateListForCategory(
        accessToken,
        localTask.category || 'Inbox',
        lists,
        routineListId
      );

      const listTasks = existingGoogleTasksByList.get(targetList.id) || [];
      const duplicateMatch = listTasks.find(
        (g) =>
          g.status === 'needsAction' &&
          normalizeKey(g.title) === normalizeKey(localTask.title) &&
          (g.dueDate ?? null) === (localTask.date ?? null)
      );

      const linkedGoogleTask =
        duplicateMatch ??
        (await createGoogleTask(
          accessToken,
          targetList.id,
          {
            title: localTask.title,
            notes: localTask.description ?? null,
            dueDate: localTask.date ?? null,
            status: 'needsAction',
          },
          targetList.title
        ));

      if (!duplicateMatch) {
        listTasks.push(linkedGoogleTask);
        existingGoogleTasksByList.set(targetList.id, listTasks);
      }

      const { error } = await supabase
        .from('tasks')
        .update({
          google_task_id: linkedGoogleTask.id,
          google_list_id: targetList.id,
          google_updated_at: linkedGoogleTask.updatedAt,
        })
        .eq('id', localTask.id);

      if (!error) {
        migratedCount++;
      }
    } catch (err) {
      console.warn(`No se pudo migrar tarea "${localTask.title}" a Google Tasks:`, err);
    }
  }

  return migratedCount;
};

/**
 * Sincroniza bidireccionalmente las Tareas puntuales entre Google Tasks (@default <-> Inbox +
 * listas adicionales <-> Carpetas) y el espejo/caché en Supabase `public.tasks`.
 */
export const syncTasksWithGoogle = async (
  accessToken: string,
  userId: string,
  localTasks: Task[],
  options?: { migrateUnlinkedPending?: boolean }
): Promise<{
  changed: boolean;
  pulled: number;
  updated: number;
  deleted: number;
  migrated: number;
  lists: GoogleTaskList[];
  defaultListId: string | null;
  routineListId: string;
}> => {
  const routineList = await ensureRoutinesTaskList(accessToken, { userId });
  const lists = await getGoogleTaskLists(accessToken);

  const defaultList = lists.find((l) => l.isDefault) ?? null;
  const nonRoutineLists = lists.filter((l) => l.id !== routineList.id);

  // Obtener todas las tareas de todas las listas excepto "Rutinas"
  const listFetchResults = await Promise.all(
    nonRoutineLists.map(async (list) => {
      const items = await getGoogleTasks(accessToken, list.id, {
        listTitle: list.title,
        showCompleted: true,
        showHidden: true,
      });
      return { list, items };
    })
  );

  const googleTasksByList = new Map<string, GoogleTask[]>();
  const googleById = new Map<string, { task: GoogleTask; category: string }>();

  for (const { list, items } of listFetchResults) {
    googleTasksByList.set(list.id, items);
    const category = list.isDefault ? 'Inbox' : list.title.trim() || 'Inbox';
    for (const gTask of items) {
      googleById.set(gTask.id, { task: gTask, category });
    }
  }

  const localByGoogleId = new Map<string, Task>();
  const unlinkedLocals: Task[] = [];
  for (const t of localTasks) {
    if (t.google_task_id) {
      localByGoogleId.set(t.google_task_id, t);
    } else {
      unlinkedLocals.push(t);
    }
  }

  const thirtyDaysAgo = subDays(new Date(), 30);
  let pulled = 0;
  let updated = 0;
  let deleted = 0;

  // 1. Google Tasks -> Supabase (crear/actualizar)
  for (const { task: gTask, category } of googleById.values()) {
    const existingLocal = localByGoogleId.get(gTask.id);
    const isCompleted = gTask.status === 'completed';
    const cleanDescription = gTask.notes && gTask.notes.trim() !== '' ? gTask.notes : null;

    if (existingLocal) {
      const nextCompletedAt = isCompleted
        ? gTask.completedAt || existingLocal.completed_at || new Date().toISOString()
        : null;

      const hasDiff =
        existingLocal.title !== gTask.title ||
        (existingLocal.description ?? null) !== cleanDescription ||
        (existingLocal.date ?? null) !== gTask.dueDate ||
        (existingLocal.category || 'Inbox') !== category ||
        existingLocal.completed !== isCompleted ||
        (existingLocal.google_list_id ?? null) !== gTask.listId;

      if (hasDiff) {
        const { error } = await supabase
          .from('tasks')
          .update({
            title: gTask.title,
            description: cleanDescription,
            date: gTask.dueDate,
            category,
            completed: isCompleted,
            completed_at: nextCompletedAt,
            google_list_id: gTask.listId,
            google_updated_at: gTask.updatedAt,
          })
          .eq('id', existingLocal.id);

        if (!error) updated++;
      }
      continue;
    }

    // Evitar duplicar si existe una tarea local aún sin vincular con mismo título/fecha/carpeta
    const unlinkedMatchIdx = unlinkedLocals.findIndex(
      (lt) =>
        normalizeKey(lt.title) === normalizeKey(gTask.title) &&
        (lt.date ?? null) === gTask.dueDate &&
        normalizeKey(lt.category || 'Inbox') === normalizeKey(category) &&
        lt.completed === isCompleted
    );

    if (unlinkedMatchIdx !== -1) {
      const [matched] = unlinkedLocals.splice(unlinkedMatchIdx, 1);
      const { error } = await supabase
        .from('tasks')
        .update({
          google_task_id: gTask.id,
          google_list_id: gTask.listId,
          google_updated_at: gTask.updatedAt,
          description: cleanDescription ?? matched.description ?? null,
        })
        .eq('id', matched.id);

      if (!error) updated++;
      continue;
    }

    // No importar tareas completadas muy antiguas (>30 días) que nunca estuvieron en MyBuddy
    if (isCompleted && !isRecentCompletedGoogleTask(gTask, thirtyDaysAgo)) {
      continue;
    }

    const { error } = await supabase.from('tasks').insert([
      {
        user_id: userId,
        title: gTask.title,
        description: cleanDescription,
        date: gTask.dueDate,
        category,
        completed: isCompleted,
        completed_at: isCompleted ? gTask.completedAt || new Date().toISOString() : null,
        google_task_id: gTask.id,
        google_list_id: gTask.listId,
        google_updated_at: gTask.updatedAt,
      },
    ]);

    if (!error) pulled++;
  }

  // 2. Eliminadas en Google Tasks -> eliminar del espejo en Supabase
  if (nonRoutineLists.length > 0) {
    const idsToDelete: number[] = [];
    for (const [gId, localTask] of localByGoogleId.entries()) {
      if (!googleById.has(gId)) {
        idsToDelete.push(localTask.id);
      }
    }

    if (idsToDelete.length > 0) {
      const { error } = await supabase.from('tasks').delete().in('id', idsToDelete);
      if (!error) deleted += idsToDelete.length;
    }
  }

  // 3. Migración opcional de tareas pendientes locales sin vincular -> Google Tasks
  let migrated = 0;
  if (options?.migrateUnlinkedPending && unlinkedLocals.length > 0) {
    migrated = await migratePendingLocalTasksToGoogle(
      accessToken,
      unlinkedLocals,
      lists,
      routineList.id,
      googleTasksByList
    );
  }

  return {
    changed: pulled > 0 || updated > 0 || deleted > 0 || migrated > 0,
    pulled,
    updated,
    deleted,
    migrated,
    lists,
    defaultListId: defaultList?.id ?? null,
    routineListId: routineList.id,
  };
};

/**
 * Sincroniza bidireccionalmente tus Rutinas de Supabase (`habits` + `habit_logs`) con la
 * lista dedicada "Rutinas" en Google Tasks:
 * - Consolida en `habit_logs` cualquier rutina completada en Gemini/Google Tasks (incluso ayer).
 * - Reinicia las rutinas que tocan HOY a `needsAction` con `due = hoy` si es un nuevo día.
 * - Mueve las rutinas que NO tocan hoy a su próximo día programado para no ensuciar "Hoy" en Gemini.
 */
export const syncRoutinesWithGoogle = async (
  accessToken: string,
  userId: string,
  habits: Habit[],
  todayHabitLogs: { habit_id: number; date: string }[],
  knownRoutineListId?: string | null
): Promise<{
  habitsChanged: boolean;
  logsChanged: boolean;
  logsConsolidated: number;
  routineListId: string;
}> => {
  const routineList = await ensureRoutinesTaskList(accessToken, {
    userId,
    cachedListId: knownRoutineListId,
  });

  const googleRoutineTasks = await getGoogleTasks(accessToken, routineList.id, {
    listTitle: routineList.title,
    showCompleted: true,
    showHidden: true,
  });

  const gTaskById = new Map<string, GoogleTask>();
  const gTaskByTitle = new Map<string, GoogleTask>();
  for (const gTask of googleRoutineTasks) {
    gTaskById.set(gTask.id, gTask);
    const norm = normalizeKey(gTask.title);
    if (!gTaskByTitle.has(norm)) {
      gTaskByTitle.set(norm, gTask);
    }
  }

  const now = new Date();
  const todayStr = format(now, 'yyyy-MM-dd');
  const todayCompletedHabitIds = new Set(
    todayHabitLogs.filter((l) => l.date === todayStr).map((l) => l.habit_id)
  );

  let habitsChanged = false;
  let logsConsolidated = 0;

  for (const habit of habits) {
    const scheduledToday = isHabitScheduledForDate(habit, now);
    const targetDueDate = scheduledToday
      ? todayStr
      : getNextScheduledDateStr(habit.frequency, now);

    const matchedTask =
      (habit.google_task_id ? gTaskById.get(habit.google_task_id) : undefined) ??
      gTaskByTitle.get(normalizeKey(habit.name));

    if (!matchedTask) {
      const doneToday = scheduledToday && todayCompletedHabitIds.has(habit.id);
      const created = await createGoogleTask(
        accessToken,
        routineList.id,
        {
          title: habit.name,
          dueDate: targetDueDate,
          status: doneToday ? 'completed' : 'needsAction',
        },
        routineList.title
      );

      const { error } = await supabase
        .from('habits')
        .update({
          google_task_id: created.id,
          google_synced_date: todayStr,
        })
        .eq('id', habit.id);

      if (!error) habitsChanged = true;
      continue;
    }

    // 1. Si estaba marcada como completada en Google Tasks / Gemini, consolidarla en habit_logs
    let completedTodayInGoogle = false;
    if (matchedTask.status === 'completed') {
      const completedDateStr = matchedTask.completedAt
        ? format(new Date(matchedTask.completedAt), 'yyyy-MM-dd')
        : matchedTask.dueDate || todayStr;

      if (completedDateStr === todayStr) {
        completedTodayInGoogle = true;
      }

      if (
        completedDateStr !== todayStr ||
        !todayCompletedHabitIds.has(habit.id)
      ) {
        const { error: logErr } = await supabase
          .from('habit_logs')
          .upsert(
            [{ habit_id: habit.id, date: completedDateStr, completed: true }],
            { onConflict: 'habit_id,date', ignoreDuplicates: true }
          );

        if (!logErr) {
          logsConsolidated++;
          if (completedDateStr === todayStr) {
            todayCompletedHabitIds.add(habit.id);
          }
        }
      }
    }

    // 2. Alinear estado en Google Tasks con el día de HOY
    const doneToday =
      scheduledToday && (todayCompletedHabitIds.has(habit.id) || completedTodayInGoogle);
    const desiredStatus = doneToday ? 'completed' : 'needsAction';

    const needsGooglePatch =
      matchedTask.title !== habit.name ||
      matchedTask.dueDate !== targetDueDate ||
      matchedTask.status !== desiredStatus;

    if (needsGooglePatch) {
      await updateGoogleTask(
        accessToken,
        routineList.id,
        matchedTask.id,
        {
          title: habit.name,
          dueDate: targetDueDate,
          status: desiredStatus,
        },
        routineList.title
      );
    }

    // 3. Actualizar metadatos de sync en Supabase `habits` si cambiaron
    if (habit.google_task_id !== matchedTask.id || habit.google_synced_date !== todayStr) {
      const { error } = await supabase
        .from('habits')
        .update({
          google_task_id: matchedTask.id,
          google_synced_date: todayStr,
        })
        .eq('id', habit.id);

      if (!error) habitsChanged = true;
    }
  }

  return {
    habitsChanged,
    logsChanged: logsConsolidated > 0,
    logsConsolidated,
    routineListId: routineList.id,
  };
};

// Evita corridas simultáneas de sincronización completa
let activeSyncPromise: Promise<GoogleSyncSummary> | null = null;

export const syncAllWithGoogle = async (params: {
  accessToken: string;
  refreshGoogleToken: () => Promise<string | null>;
  userId: string;
  localTasks: Task[];
  habits: Habit[];
  todayHabitLogs: { habit_id: number; date: string }[];
  migrateUnlinkedPending?: boolean;
}): Promise<GoogleSyncSummary> => {
  if (activeSyncPromise) {
    return activeSyncPromise;
  }

  activeSyncPromise = withGoogleTokenRetry(
    params.accessToken,
    params.refreshGoogleToken,
    async (validToken) => {
      const tasksResult = await syncTasksWithGoogle(
        validToken,
        params.userId,
        params.localTasks,
        { migrateUnlinkedPending: params.migrateUnlinkedPending }
      );

      const routinesResult = await syncRoutinesWithGoogle(
        validToken,
        params.userId,
        params.habits,
        params.todayHabitLogs,
        tasksResult.routineListId
      );

      return {
        tasksChanged: tasksResult.changed,
        habitsChanged: routinesResult.habitsChanged,
        logsChanged: routinesResult.logsChanged,
        tasksPulled: tasksResult.pulled,
        tasksUpdated: tasksResult.updated,
        tasksDeleted: tasksResult.deleted,
        tasksMigrated: tasksResult.migrated,
        routineLogsConsolidated: routinesResult.logsConsolidated,
        defaultListId: tasksResult.defaultListId,
        routineListId: routinesResult.routineListId,
        taskLists: tasksResult.lists,
      };
    }
  ).finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
};

// --- HELPERS DE ESCRITURA DIRECTA (Para UI optimista 0ms en Fase 4) ---

export const pushNewTaskToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  userId: string,
  task: Task
): Promise<void> => {
  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const [routineList, lists] = await Promise.all([
        ensureRoutinesTaskList(token, { userId }),
        getGoogleTaskLists(token),
      ]);
      const targetList = await resolveOrCreateListForCategory(
        token,
        task.category || 'Inbox',
        lists,
        routineList.id
      );

      const created = await createGoogleTask(
        token,
        targetList.id,
        {
          title: task.title,
          notes: task.description ?? null,
          dueDate: task.date ?? null,
          status: task.completed ? 'completed' : 'needsAction',
        },
        targetList.title
      );

      await supabase
        .from('tasks')
        .update({
          google_task_id: created.id,
          google_list_id: targetList.id,
          google_updated_at: created.updatedAt,
        })
        .eq('id', task.id);
    });
  } catch (err) {
    console.warn('Sync creación tarea a Google falló (se reintentará en próximo sync):', err);
  }
};

export const pushTaskToggleToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  task: Task,
  completed: boolean
): Promise<void> => {
  if (!task.google_task_id || !task.google_list_id) return;
  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const updated = await toggleGoogleTask(
        token,
        task.google_list_id!,
        task.google_task_id!,
        completed
      );

      await supabase
        .from('tasks')
        .update({ google_updated_at: updated.updatedAt })
        .eq('id', task.id);
    });
  } catch (err) {
    console.warn('Sync toggle tarea a Google falló:', err);
  }
};

export const pushTaskUpdateToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  userId: string,
  task: Task
): Promise<void> => {
  if (!task.google_task_id || !task.google_list_id) {
    await pushNewTaskToGoogle(accessToken, refreshGoogleToken, userId, task);
    return;
  }

  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const [routineList, lists] = await Promise.all([
        ensureRoutinesTaskList(token, { userId }),
        getGoogleTaskLists(token),
      ]);
      const targetList = await resolveOrCreateListForCategory(
        token,
        task.category || 'Inbox',
        lists,
        routineList.id
      );

      const updated = await moveGoogleTaskToList(
        token,
        task.google_list_id!,
        targetList.id,
        {
          id: task.google_task_id!,
          title: task.title,
          notes: task.description ?? null,
          dueDate: task.date ?? null,
          status: task.completed ? 'completed' : 'needsAction',
        },
        targetList.title
      );

      await supabase
        .from('tasks')
        .update({
          google_task_id: updated.id,
          google_list_id: targetList.id,
          google_updated_at: updated.updatedAt,
        })
        .eq('id', task.id);
    });
  } catch (err) {
    console.warn('Sync actualización tarea a Google falló:', err);
  }
};

export const pushTaskDeleteToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  task: Task
): Promise<void> => {
  if (!task.google_task_id || !task.google_list_id) return;
  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      await deleteGoogleTask(token, task.google_list_id!, task.google_task_id!);
    });
  } catch (err) {
    console.warn('Sync eliminación tarea en Google falló:', err);
  }
};

export const pushHabitToggleToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  userId: string,
  habit: Habit,
  dateStr: string,
  completed: boolean
): Promise<void> => {
  // Solo reflejamos en la lista "Rutinas" de Google Tasks si corresponde a HOY
  const todayStr = format(new Date(), 'yyyy-MM-dd');
  if (dateStr !== todayStr) return;

  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const routineList = await ensureRoutinesTaskList(token, { userId });
      if (habit.google_task_id) {
        await updateGoogleTask(
          token,
          routineList.id,
          habit.google_task_id,
          {
            title: habit.name,
            dueDate: todayStr,
            status: completed ? 'completed' : 'needsAction',
          },
          routineList.title
        );
      } else {
        const created = await createGoogleTask(
          token,
          routineList.id,
          {
            title: habit.name,
            dueDate: todayStr,
            status: completed ? 'completed' : 'needsAction',
          },
          routineList.title
        );
        await supabase
          .from('habits')
          .update({ google_task_id: created.id, google_synced_date: todayStr })
          .eq('id', habit.id);
      }
    });
  } catch (err) {
    console.warn('Sync toggle rutina a Google falló:', err);
  }
};

export const pushHabitUpsertToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  userId: string,
  habit: Habit,
  completedToday = false
): Promise<void> => {
  try {
    const now = new Date();
    const todayStr = format(now, 'yyyy-MM-dd');
    const scheduledToday = isHabitScheduledForDate(habit, now);
    const targetDueDate = scheduledToday
      ? todayStr
      : getNextScheduledDateStr(habit.frequency, now);
    const desiredStatus = scheduledToday && completedToday ? 'completed' : 'needsAction';

    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const routineList = await ensureRoutinesTaskList(token, { userId });
      if (habit.google_task_id) {
        await updateGoogleTask(
          token,
          routineList.id,
          habit.google_task_id,
          {
            title: habit.name,
            dueDate: targetDueDate,
            status: desiredStatus,
          },
          routineList.title
        );
        await supabase
          .from('habits')
          .update({ google_synced_date: todayStr })
          .eq('id', habit.id);
      } else {
        const created = await createGoogleTask(
          token,
          routineList.id,
          {
            title: habit.name,
            dueDate: targetDueDate,
            status: desiredStatus,
          },
          routineList.title
        );
        await supabase
          .from('habits')
          .update({ google_task_id: created.id, google_synced_date: todayStr })
          .eq('id', habit.id);
      }
    });
  } catch (err) {
    console.warn('Sync rutina a Google falló:', err);
  }
};

export const pushHabitDeleteToGoogle = async (
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  userId: string,
  habit: Habit
): Promise<void> => {
  if (!habit.google_task_id) return;
  try {
    await withGoogleTokenRetry(accessToken, refreshGoogleToken, async (token) => {
      const routineList = await ensureRoutinesTaskList(token, { userId });
      await deleteGoogleTask(token, routineList.id, habit.google_task_id!);
    });
  } catch (err) {
    console.warn('Sync eliminación rutina en Google falló:', err);
  }
};
