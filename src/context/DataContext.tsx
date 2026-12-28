import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { startOfMonth, endOfMonth, startOfWeek, endOfWeek, format, isSameMonth } from 'date-fns';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { useAuth } from './AuthContext';
import { getMyHabits, getRangeLogs } from '../services/habitService';
import { getTasksRange, getNotesRange, getAllTasks } from '../services/dailyService';
import { getGoogleEventsForMonth, type GoogleEventDisplay } from '../services/googleService';
import { GOOGLE_OAUTH_SCOPES } from '../services/googleAuthService';
import { getAppSettings, saveAppSettings } from '../services/settingsService';
import { getRecentWorkouts } from '../services/sportService';
import { syncAllWithGoogle } from '../services/googleSyncService';
import { syncWidgetsData } from '../services/widgetBridge';
import type { Habit, Task, DayNote, AppSettings, Workout } from '../types';
import { supabase } from '../services/supabase';

const THEME_CACHE_KEY = 'mybuddy_theme_cache';
const GOOGLE_EVENTS_CACHE_KEY = 'mybuddy_google_events_cache';
const GTASKS_MIGRATED_PREFIX = 'mybuddy_gtasks_migrated_';
const GTASKS_RESUME_COOLDOWN_MS = 5_000;
const GTASKS_FOREGROUND_POLL_MS = 120_000;

const readCachedGoogleEvents = (): GoogleEventDisplay[] => {
  try {
    const cached = localStorage.getItem(GOOGLE_EVENTS_CACHE_KEY);
    return cached ? (JSON.parse(cached) as GoogleEventDisplay[]) : [];
  } catch {
    return [];
  }
};

interface DataContextType {
  habits: Habit[];
  habitLogs: { habit_id: number; date: string }[];
  tasks: Task[];
  allTasks: Task[];
  notes: DayNote[];
  googleEvents: GoogleEventDisplay[];
  recentWorkouts: Workout[];
  appSettings: AppSettings;
  updateAppSettings: (newSettings: AppSettings) => Promise<void>;
  loading: boolean;
  googleConnected: boolean;
  isSyncingGoogleTasks: boolean;
  googleTasksSyncedAt: string | null;
  syncGoogleTasksNow: (options?: { migrateUnlinkedPending?: boolean }) => Promise<void>;
  reconnectGoogleCalendar: () => Promise<void>;
  refreshData: () => Promise<void>;
  currentMonthView: Date;
  setCurrentMonthView: (date: Date) => void;
}

const DataContext = createContext<DataContextType | undefined>(undefined);

export const DataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { session, user, googleToken, clearGoogleToken, refreshGoogleToken } = useAuth();
  const [currentMonthView, setCurrentMonthView] = useState(new Date());
  const [loading, setLoading] = useState(false);

  const [habits, setHabits] = useState<Habit[]>([]);
  const [habitLogs, setHabitLogs] = useState<{ habit_id: number; date: string }[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [allTasks, setAllTasks] = useState<Task[]>([]);
  const [notes, setNotes] = useState<DayNote[]>([]);
  const [recentWorkouts, setRecentWorkouts] = useState<Workout[]>([]);

  const [isSyncingGoogleTasks, setIsSyncingGoogleTasks] = useState(false);
  const [googleTasksSyncedAt, setGoogleTasksSyncedAt] = useState<string | null>(null);

  // Datos exclusivos de HOY para los widgets: nunca se borran al navegar a otro mes en el calendario
  const [todayHabitLogs, setTodayHabitLogs] = useState<{ habit_id: number; date: string }[]>([]);
  const [todayGoogleEvents, setTodayGoogleEvents] = useState<GoogleEventDisplay[]>(() => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    return readCachedGoogleEvents().filter((ev) => ev.date === todayStr);
  });
  const [hasLoadedTodayData, setHasLoadedTodayData] = useState(false);

  // Inicializamos los eventos desde caché para que nunca aparezcan vacíos aunque expire el token de 1h de Google
  const [googleEvents, setGoogleEvents] = useState<GoogleEventDisplay[]>(readCachedGoogleEvents);

  const [appSettings, setAppSettingsState] = useState<AppSettings>(() => {
    const cachedTheme = (localStorage.getItem(THEME_CACHE_KEY) as 'light' | 'dark') || 'dark';
    return {
      show_stats: true,
      show_calendar: true,
      show_sports: true,
      theme: cachedTheme,
    };
  });

  const isFetchingRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const latestLoadMonthDataRef = useRef<() => Promise<void>>(async () => {});
  const lastGoogleTasksSyncMsRef = useRef(0);
  const hasAutoSyncedOnBootRef = useRef(false);

  // Refs con el último estado para ejecutar sync sin recrear callbacks en cada cambio menor
  const latestSyncInputsRef = useRef({
    allTasks,
    habits,
    todayHabitLogs,
  });
  latestSyncInputsRef.current = { allTasks, habits, todayHabitLogs };

  const currentMonthKey = format(currentMonthView, 'yyyy-MM');

  // Reconexión manual (Calendar + Tasks; en Android usa mybuddy://auth-callback)
  const reconnectGoogleCalendar = useCallback(async () => {
    if (!user) return;
    const redirectUrl = Capacitor.isNativePlatform()
      ? 'mybuddy://auth-callback'
      : window.location.origin + window.location.pathname;

    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: redirectUrl,
        scopes: GOOGLE_OAUTH_SCOPES,
        queryParams: {
          access_type: 'offline',
          prompt: 'consent',
          login_hint: user.email || '',
        },
      },
    });
  }, [user]);

  const loadMonthData = useCallback(async () => {
    if (!user?.id) return;
    if (isFetchingRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    isFetchingRef.current = true;
    setLoading(true);

    const [yearStr, monthStr] = currentMonthKey.split('-');
    const viewMonthDate = new Date(Number(yearStr), Number(monthStr) - 1, 1);
    const monthStart = startOfMonth(viewMonthDate);
    const monthEnd = endOfMonth(viewMonthDate);
    const start = startOfWeek(monthStart, { weekStartsOn: 1 });
    const end = endOfWeek(monthEnd, { weekStartsOn: 1 });

    const today = new Date();
    const todayStr = format(today, 'yyyy-MM-dd');
    const startStr = format(start, 'yyyy-MM-dd');
    const endStr = format(end, 'yyyy-MM-dd');
    const rangeIncludesToday = todayStr >= startStr && todayStr <= endStr;
    const viewingCurrentMonth = isSameMonth(viewMonthDate, today);

    const activeGoogleToken = googleToken || session?.provider_token;

    try {
      const [
        fetchedHabits,
        fetchedLogs,
        fetchedTasks,
        fetchedNotes,
        fetchedSettings,
        fetchedAllTasks,
        fetchedWorkouts,
      ] = await Promise.all([
        getMyHabits(),
        getRangeLogs(start, end),
        getTasksRange(start, end),
        getNotesRange(start, end),
        getAppSettings(),
        getAllTasks(),
        getRecentWorkouts(40).catch((err) => {
          console.warn('No se pudieron cargar entrenamientos recientes:', err);
          return null;
        }),
      ]);

      setHabits(fetchedHabits);
      setHabitLogs(fetchedLogs);
      setTasks(fetchedTasks);
      setNotes(fetchedNotes);
      if (fetchedSettings) {
        setAppSettingsState(fetchedSettings);
        localStorage.setItem(THEME_CACHE_KEY, fetchedSettings.theme);
      }
      setAllTasks(fetchedAllTasks);
      if (fetchedWorkouts) {
        setRecentWorkouts(fetchedWorkouts);
      }

      if (rangeIncludesToday) {
        setTodayHabitLogs(fetchedLogs.filter((log) => log.date === todayStr));
        setHasLoadedTodayData(true);
      }

      // Si el token de Google está activo, refrescamos eventos y los guardamos en caché.
      // Si devuelve 401, intentamos renovar silenciosamente vía Edge Function antes de rendirnos.
      if (activeGoogleToken) {
        const applyGoogleEvents = (safeEvents: GoogleEventDisplay[]) => {
          setGoogleEvents(safeEvents);
          if (viewingCurrentMonth) {
            localStorage.setItem(GOOGLE_EVENTS_CACHE_KEY, JSON.stringify(safeEvents));
          }
          if (rangeIncludesToday) {
            setTodayGoogleEvents(safeEvents.filter((ev) => ev.date === todayStr));
          }
        };

        try {
          const events = await getGoogleEventsForMonth(activeGoogleToken, start, end);
          applyGoogleEvents(events || []);
        } catch (gError: unknown) {
          const msg = gError instanceof Error ? gError.message : String(gError);
          if (msg === 'TOKEN_EXPIRED') {
            const freshToken = await refreshGoogleToken();
            if (freshToken) {
              try {
                const retryEvents = await getGoogleEventsForMonth(freshToken, start, end);
                applyGoogleEvents(retryEvents || []);
              } catch {
                clearGoogleToken();
              }
            } else {
              console.warn('⚠️ Token de Google vencido, usando eventos en caché');
              clearGoogleToken();
            }
          } else {
            console.warn('⚠️ Error cargando Google Calendar, usando eventos en caché:', msg);
          }
        }
      }
    } catch (error) {
      console.error('Error cargando datos de Supabase:', error);
    } finally {
      isFetchingRef.current = false;
      if (pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        void latestLoadMonthDataRef.current();
      } else {
        setLoading(false);
      }
    }
  }, [
    user?.id,
    currentMonthKey,
    session?.provider_token,
    googleToken,
    clearGoogleToken,
    refreshGoogleToken,
  ]);

  latestLoadMonthDataRef.current = loadMonthData;

  const syncGoogleTasksNow = useCallback(
    async (options?: { migrateUnlinkedPending?: boolean }) => {
      const activeToken = googleToken || session?.provider_token;
      if (!user?.id || !activeToken) return;

      const migrationKey = `${GTASKS_MIGRATED_PREFIX}${user.id}`;
      const shouldMigrate =
        options?.migrateUnlinkedPending ?? !localStorage.getItem(migrationKey);

      setIsSyncingGoogleTasks(true);
      try {
        const {
          allTasks: currentAllTasks,
          habits: currentHabits,
          todayHabitLogs: currentTodayLogs,
        } = latestSyncInputsRef.current;

        const summary = await syncAllWithGoogle({
          accessToken: activeToken,
          refreshGoogleToken,
          userId: user.id,
          localTasks: currentAllTasks,
          habits: currentHabits,
          todayHabitLogs: currentTodayLogs,
          migrateUnlinkedPending: shouldMigrate,
        });

        if (shouldMigrate) {
          localStorage.setItem(migrationKey, new Date().toISOString());
        }

        lastGoogleTasksSyncMsRef.current = Date.now();
        setGoogleTasksSyncedAt(new Date().toISOString());

        if (summary.tasksChanged || summary.habitsChanged || summary.logsChanged) {
          await latestLoadMonthDataRef.current();
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === 'TOKEN_EXPIRED') {
          clearGoogleToken();
        } else {
          console.warn('⚠️ Error sincronizando Google Tasks:', msg);
        }
      } finally {
        setIsSyncingGoogleTasks(false);
      }
    },
    [user?.id, googleToken, session?.provider_token, refreshGoogleToken, clearGoogleToken]
  );

  useEffect(() => {
    hasAutoSyncedOnBootRef.current = false;
  }, [user?.id]);

  useEffect(() => {
    loadMonthData();
  }, [loadMonthData]);

  // Sync inicial automático con Google Tasks una vez que cargan los datos base de Supabase
  useEffect(() => {
    const activeToken = googleToken || session?.provider_token;
    if (!user?.id || !activeToken || loading || !hasLoadedTodayData) return;
    if (hasAutoSyncedOnBootRef.current) return;

    hasAutoSyncedOnBootRef.current = true;
    void syncGoogleTasksNow();
  }, [
    user?.id,
    googleToken,
    session?.provider_token,
    loading,
    hasLoadedTodayData,
    syncGoogleTasksNow,
  ]);

  const lastActiveDateStrRef = useRef(format(new Date(), 'yyyy-MM-dd'));

  // Al volver a la pestaña (Web) o a la app en primer plano (Android tras usar Gemini),
  // detecta cambio de día en RAM y sincroniza Google Tasks + Widgets automáticamente
  useEffect(() => {
    const handleForegroundResume = () => {
      if (!user?.id || !hasLoadedTodayData) return;

      const now = new Date();
      const currentTodayStr = format(now, 'yyyy-MM-dd');
      const dayChangedInRam = currentTodayStr !== lastActiveDateStrRef.current;

      if (dayChangedInRam) {
        lastActiveDateStrRef.current = currentTodayStr;
        setCurrentMonthView((prev) => (isSameMonth(prev, now) ? prev : now));
        void latestLoadMonthDataRef.current().then(() =>
          syncGoogleTasksNow({ migrateUnlinkedPending: false })
        );
        return;
      }

      const elapsed = Date.now() - lastGoogleTasksSyncMsRef.current;
      if (elapsed >= GTASKS_RESUME_COOLDOWN_MS) {
        void syncGoogleTasksNow({ migrateUnlinkedPending: false });
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleForegroundResume();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    let appStateListener: ReturnType<typeof CapApp.addListener> | null = null;
    if (Capacitor.isNativePlatform()) {
      appStateListener = CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) {
          handleForegroundResume();
        }
      });
    }

    // Polling suave cada 2 min solo mientras la app/pestaña está visible (ej. PC abierto + comando a Gemini en celular)
    const pollInterval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        handleForegroundResume();
      }
    }, GTASKS_FOREGROUND_POLL_MS);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      appStateListener?.then((l) => l.remove());
      clearInterval(pollInterval);
    };
  }, [user?.id, hasLoadedTodayData, syncGoogleTasksNow]);

  useEffect(() => {
    if (appSettings.theme === 'dark') {
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
    }
  }, [appSettings.theme]);

  // Sincronizar con los Widgets de Android usando SIEMPRE los datos de HOY (inmune a cambios de mes)
  useEffect(() => {
    if (!user?.id || loading || !hasLoadedTodayData) return;

    const monthStartMs = startOfMonth(new Date()).getTime();
    const workoutsThisMonth = recentWorkouts.filter(
      (w) => new Date(w.start_time).getTime() >= monthStartMs
    ).length;
    const lastRoutineName = recentWorkouts[0]?.routine_title || '';

    void syncWidgetsData({
      habits,
      habitLogs: todayHabitLogs,
      tasks: allTasks,
      googleEvents: todayGoogleEvents,
      accessToken: session?.access_token || null,
      userId: user.id,
      workoutsThisMonth,
      lastRoutineName,
    });
  }, [
    habits,
    todayHabitLogs,
    allTasks,
    todayGoogleEvents,
    recentWorkouts,
    session?.access_token,
    user?.id,
    loading,
    hasLoadedTodayData,
  ]);

  const updateAppSettings = async (newSettings: AppSettings) => {
    setAppSettingsState(newSettings);
    localStorage.setItem(THEME_CACHE_KEY, newSettings.theme);
    await saveAppSettings(newSettings);
  };

  return (
    <DataContext.Provider
      value={{
        habits,
        habitLogs,
        tasks,
        notes,
        googleEvents,
        recentWorkouts,
        appSettings,
        updateAppSettings,
        allTasks,
        loading,
        googleConnected: Boolean(googleToken || session?.provider_token),
        isSyncingGoogleTasks,
        googleTasksSyncedAt,
        syncGoogleTasksNow,
        reconnectGoogleCalendar,
        refreshData: loadMonthData,
        currentMonthView,
        setCurrentMonthView,
      }}
    >
      {children}
    </DataContext.Provider>
  );
};

export const useData = () => {
  const context = useContext(DataContext);
  if (!context) throw new Error('useData must be used within a DataProvider');
  return context;
};