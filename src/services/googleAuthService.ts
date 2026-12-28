import { supabase } from './supabase';

export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/tasks',
].join(' ');

export interface RefreshedGoogleToken {
  accessToken: string;
  expiresInSeconds: number;
}

// Evita múltiples llamadas simultáneas a la Edge Function si Calendar y Tasks vencen al mismo tiempo
let inFlightRefreshPromise: Promise<RefreshedGoogleToken | null> | null = null;

export const saveGoogleRefreshToken = async (
  userId: string,
  refreshToken: string
): Promise<void> => {
  if (!userId || !refreshToken) return;

  const { error } = await supabase.from('user_google_tokens').upsert(
    {
      user_id: userId,
      refresh_token: refreshToken,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' }
  );

  if (error) {
    console.warn('No se pudo guardar refresh_token de Google en Supabase:', error.message);
  }
};

export const requestFreshGoogleAccessToken = async (): Promise<RefreshedGoogleToken | null> => {
  if (inFlightRefreshPromise) {
    return inFlightRefreshPromise;
  }

  inFlightRefreshPromise = (async () => {
    try {
      const { data, error } = await supabase.functions.invoke<{
        access_token?: string;
        expires_in?: number;
        error?: string;
      }>('google-refresh-token', {
        method: 'POST',
      });

      if (error || !data?.access_token) {
        return null;
      }

      return {
        accessToken: data.access_token,
        expiresInSeconds: Number(data.expires_in) || 3600,
      };
    } catch {
      return null;
    } finally {
      inFlightRefreshPromise = null;
    }
  })();

  return inFlightRefreshPromise;
};

export const getStoredRoutineListId = async (userId: string): Promise<string | null> => {
  if (!userId) return null;

  const { data, error } = await supabase
    .from('user_google_tokens')
    .select('tasks_routine_list_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    console.warn('No se pudo leer tasks_routine_list_id:', error.message);
    return null;
  }

  return data?.tasks_routine_list_id ?? null;
};

export const saveStoredRoutineListId = async (
  userId: string,
  listId: string
): Promise<void> => {
  if (!userId || !listId) return;

  const { error } = await supabase
    .from('user_google_tokens')
    .update({
      tasks_routine_list_id: listId,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId);

  if (error) {
    console.warn('No se pudo guardar tasks_routine_list_id:', error.message);
  }
};
