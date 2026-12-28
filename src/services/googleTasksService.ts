import type { GoogleTask, GoogleTaskList, GoogleTaskStatus } from '../types';
import { getStoredRoutineListId, saveStoredRoutineListId } from './googleAuthService';

const GOOGLE_TASKS_BASE_URL = 'https://tasks.googleapis.com/tasks/v1';

export const ROUTINES_LIST_TITLE = 'Rutinas';
export const DEFAULT_GOOGLE_LIST_ID = '@default';

interface RawGoogleTaskList {
  id: string;
  title?: string;
  updated?: string;
}

interface RawGoogleTaskListCollection {
  items?: RawGoogleTaskList[];
  nextPageToken?: string;
}

interface RawGoogleTask {
  id: string;
  title?: string;
  notes?: string;
  status?: GoogleTaskStatus;
  due?: string;
  completed?: string;
  updated?: string;
  parent?: string;
  position?: string;
  hidden?: boolean;
  deleted?: boolean;
}

interface RawGoogleTaskCollection {
  items?: RawGoogleTask[];
  nextPageToken?: string;
}

export interface GetGoogleTasksOptions {
  listTitle?: string;
  showCompleted?: boolean;
  showHidden?: boolean;
  showDeleted?: boolean;
  dueMin?: string;
  dueMax?: string;
  updatedMin?: string;
}

export interface CreateGoogleTaskInput {
  title: string;
  notes?: string | null;
  dueDate?: string | null; // YYYY-MM-DD
  status?: GoogleTaskStatus;
}

export interface UpdateGoogleTaskInput {
  title?: string;
  notes?: string | null;
  dueDate?: string | null; // YYYY-MM-DD o null para limpiar fecha
  status?: GoogleTaskStatus;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Google Tasks API almacena `due` siempre como YYYY-MM-DDT00:00:00.000Z (sin hora).
 * Extraemos el prefijo literal YYYY-MM-DD sin pasar por Date() para evitar desfases en Chile (UTC-3/UTC-4).
 */
export const parseGoogleTaskDueDate = (due?: string | null): string | null => {
  if (!due) return null;
  const datePart = due.split('T')[0];
  return DATE_ONLY_REGEX.test(datePart) ? datePart : null;
};

/**
 * Convierte un YYYY-MM-DD local al formato RFC 3339 esperado por Google Tasks API.
 */
export const formatDateForGoogleTaskDue = (dateStr?: string | null): string | null => {
  if (!dateStr) return null;
  const clean = dateStr.trim();
  if (!DATE_ONLY_REGEX.test(clean)) return null;
  return `${clean}T00:00:00.000Z`;
};

const mapRawTask = (raw: RawGoogleTask, listId: string, listTitle = ''): GoogleTask => ({
  id: raw.id,
  listId,
  listTitle,
  title: raw.title || '(Sin título)',
  notes: raw.notes ?? null,
  status: raw.status === 'completed' ? 'completed' : 'needsAction',
  dueDate: parseGoogleTaskDueDate(raw.due),
  completedAt: raw.completed ?? null,
  updatedAt: raw.updated || new Date().toISOString(),
  parent: raw.parent ?? null,
  position: raw.position,
  hidden: Boolean(raw.hidden),
  deleted: Boolean(raw.deleted),
});

async function tasksFetch<T>(
  accessToken: string,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(`${GOOGLE_TASKS_BASE_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  if (response.status === 401) {
    throw new Error('TOKEN_EXPIRED');
  }

  if (response.status === 204) {
    return undefined as T;
  }

  if (!response.ok) {
    let errorMessage = `Google Tasks API error (${response.status})`;
    try {
      const errBody = (await response.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) {
        errorMessage = errBody.error.message;
      }
    } catch {
      // Cuerpo no JSON
    }
    throw new Error(errorMessage);
  }

  return (await response.json()) as T;
}

/**
 * Ejecuta una operación de Google Tasks y, si recibe 401 TOKEN_EXPIRED,
 * intenta renovar el access_token silenciosamente 1 vez antes de propagar el error.
 */
export async function withGoogleTokenRetry<T>(
  accessToken: string,
  refreshGoogleToken: () => Promise<string | null>,
  operation: (token: string) => Promise<T>
): Promise<T> {
  try {
    return await operation(accessToken);
  } catch (err: unknown) {
    if (err instanceof Error && err.message === 'TOKEN_EXPIRED') {
      const freshToken = await refreshGoogleToken();
      if (freshToken) {
        return await operation(freshToken);
      }
    }
    throw err;
  }
}

// --- LISTAS DE TAREAS (TASK LISTS) ---

export const getDefaultGoogleTaskList = async (
  accessToken: string
): Promise<GoogleTaskList> => {
  const raw = await tasksFetch<RawGoogleTaskList>(
    accessToken,
    `/users/@me/lists/${encodeURIComponent(DEFAULT_GOOGLE_LIST_ID)}`
  );
  return {
    id: raw.id,
    title: raw.title || 'Mis tareas',
    updated: raw.updated,
    isDefault: true,
  };
};

export const getGoogleTaskLists = async (
  accessToken: string
): Promise<GoogleTaskList[]> => {
  const [defaultList, allRawLists] = await Promise.all([
    getDefaultGoogleTaskList(accessToken).catch(() => null),
    (async () => {
      const collected: RawGoogleTaskList[] = [];
      let pageToken: string | undefined;

      do {
        const params = new URLSearchParams({ maxResults: '100' });
        if (pageToken) params.set('pageToken', pageToken);

        const page = await tasksFetch<RawGoogleTaskListCollection>(
          accessToken,
          `/users/@me/lists?${params.toString()}`
        );
        if (page.items?.length) {
          collected.push(...page.items);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);

      return collected;
    })(),
  ]);

  const defaultId = defaultList?.id ?? allRawLists[0]?.id ?? null;

  return allRawLists.map((list) => ({
    id: list.id,
    title: list.title || 'Sin nombre',
    updated: list.updated,
    isDefault: list.id === defaultId,
  }));
};

export const createGoogleTaskList = async (
  accessToken: string,
  title: string
): Promise<GoogleTaskList> => {
  const raw = await tasksFetch<RawGoogleTaskList>(accessToken, '/users/@me/lists', {
    method: 'POST',
    body: JSON.stringify({ title: title.trim() }),
  });

  return {
    id: raw.id,
    title: raw.title || title.trim(),
    updated: raw.updated,
    isDefault: false,
  };
};

/**
 * Busca la lista dedicada "Rutinas" (o la crea si aún no existe) y guarda su ID en
 * public.user_google_tokens.tasks_routine_list_id cuando se proporciona userId.
 */
export const ensureRoutinesTaskList = async (
  accessToken: string,
  options?: { userId?: string; cachedListId?: string | null }
): Promise<GoogleTaskList> => {
  const storedId =
    options?.cachedListId ??
    (options?.userId ? await getStoredRoutineListId(options.userId) : null);

  if (storedId) {
    try {
      const existing = await tasksFetch<RawGoogleTaskList>(
        accessToken,
        `/users/@me/lists/${encodeURIComponent(storedId)}`
      );
      if (existing?.id) {
        return {
          id: existing.id,
          title: existing.title || ROUTINES_LIST_TITLE,
          updated: existing.updated,
          isDefault: false,
        };
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'TOKEN_EXPIRED') {
        throw err;
      }
      // Si el ID guardado ya no existe (lista eliminada manualmente), seguimos buscando por nombre
    }
  }

  const lists = await getGoogleTaskLists(accessToken);
  const normalizedTarget = ROUTINES_LIST_TITLE.toLowerCase();
  const matched = lists.find(
    (list) => !list.isDefault && list.title.trim().toLowerCase() === normalizedTarget
  );

  const routineList =
    matched ?? (await createGoogleTaskList(accessToken, ROUTINES_LIST_TITLE));

  if (options?.userId) {
    await saveStoredRoutineListId(options.userId, routineList.id);
  }

  return routineList;
};

// --- TAREAS (TASKS CRUD) ---

export const getGoogleTasks = async (
  accessToken: string,
  listId: string,
  options: GetGoogleTasksOptions = {}
): Promise<GoogleTask[]> => {
  const {
    listTitle = '',
    showCompleted = true,
    showHidden = true,
    showDeleted = false,
    dueMin,
    dueMax,
    updatedMin,
  } = options;

  const collected: GoogleTask[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      maxResults: '100',
      showCompleted: String(showCompleted),
      showHidden: String(showHidden),
      showDeleted: String(showDeleted),
    });
    if (dueMin) params.set('dueMin', dueMin);
    if (dueMax) params.set('dueMax', dueMax);
    if (updatedMin) params.set('updatedMin', updatedMin);
    if (pageToken) params.set('pageToken', pageToken);

    const page = await tasksFetch<RawGoogleTaskCollection>(
      accessToken,
      `/lists/${encodeURIComponent(listId)}/tasks?${params.toString()}`
    );

    if (page.items?.length) {
      for (const raw of page.items) {
        if (!showDeleted && raw.deleted) continue;
        collected.push(mapRawTask(raw, listId, listTitle));
      }
    }
    pageToken = page.nextPageToken;
  } while (pageToken);

  return collected;
};

export const createGoogleTask = async (
  accessToken: string,
  listId: string,
  input: CreateGoogleTaskInput,
  listTitle = ''
): Promise<GoogleTask> => {
  const payload: Record<string, unknown> = {
    title: input.title.trim(),
    status: input.status ?? 'needsAction',
  };

  if (input.notes !== undefined && input.notes !== null && input.notes.trim() !== '') {
    payload.notes = input.notes;
  }

  const dueFormatted = formatDateForGoogleTaskDue(input.dueDate);
  if (dueFormatted) {
    payload.due = dueFormatted;
  }

  const raw = await tasksFetch<RawGoogleTask>(
    accessToken,
    `/lists/${encodeURIComponent(listId)}/tasks`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );

  return mapRawTask(raw, listId, listTitle);
};

export const updateGoogleTask = async (
  accessToken: string,
  listId: string,
  taskId: string,
  updates: UpdateGoogleTaskInput,
  listTitle = ''
): Promise<GoogleTask> => {
  const payload: Record<string, unknown> = {};

  if (updates.title !== undefined) {
    payload.title = updates.title.trim();
  }
  if (updates.notes !== undefined) {
    payload.notes = updates.notes ?? '';
  }
  if (updates.dueDate !== undefined) {
    payload.due = updates.dueDate ? formatDateForGoogleTaskDue(updates.dueDate) : null;
  }
  if (updates.status !== undefined) {
    payload.status = updates.status;
    // Al reabrir una tarea en Google Tasks API es obligatorio limpiar `completed`
    if (updates.status === 'needsAction') {
      payload.completed = null;
    }
  }

  const raw = await tasksFetch<RawGoogleTask>(
    accessToken,
    `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );

  return mapRawTask(raw, listId, listTitle);
};

export const toggleGoogleTask = async (
  accessToken: string,
  listId: string,
  taskId: string,
  completed: boolean,
  listTitle = ''
): Promise<GoogleTask> =>
  updateGoogleTask(
    accessToken,
    listId,
    taskId,
    { status: completed ? 'completed' : 'needsAction' },
    listTitle
  );

export const deleteGoogleTask = async (
  accessToken: string,
  listId: string,
  taskId: string
): Promise<void> => {
  await tasksFetch<void>(
    accessToken,
    `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'DELETE',
    }
  );
};

/**
 * Mueve una tarea de una lista (carpeta) a otra creando una copia en la lista destino
 * y eliminando la original, manteniendo compatibilidad con todas las tareas.
 */
export const moveGoogleTaskToList = async (
  accessToken: string,
  sourceListId: string,
  targetListId: string,
  task: {
    id: string;
    title: string;
    notes?: string | null;
    dueDate?: string | null;
    status?: GoogleTaskStatus;
  },
  targetListTitle = ''
): Promise<GoogleTask> => {
  if (sourceListId === targetListId) {
    return updateGoogleTask(
      accessToken,
      sourceListId,
      task.id,
      {
        title: task.title,
        notes: task.notes,
        dueDate: task.dueDate,
        status: task.status,
      },
      targetListTitle
    );
  }

  const created = await createGoogleTask(
    accessToken,
    targetListId,
    {
      title: task.title,
      notes: task.notes,
      dueDate: task.dueDate,
      status: task.status,
    },
    targetListTitle
  );

  await deleteGoogleTask(accessToken, sourceListId, task.id);
  return created;
};
