import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { startOfMonth, endOfMonth, startOfWeek, endOfWeek, format } from 'date-fns';
import { Capacitor } from '@capacitor/core';
import { useAuth } from './AuthContext';
import { getMyHabits, getRangeLogs } from '../services/habitService';
import { getTasksRange, getNotesRange, getAllTasks } from '../services/dailyService';
import { getGoogleEventsForMonth } from '../services/googleService';
import { getAppSettings, saveAppSettings } from '../services/settingsService';
import { syncWidgetsData } from '../services/widgetBridge';
import type { Habit, Task, DayNote, AppSettings } from '../types';
import { supabase } from '../services/supabase';

const THEME_CACHE_KEY = 'mybuddy_theme_cache';
const GOOGLE_EVENTS_CACHE_KEY = 'mybuddy_google_events_cache';

interface DataContextType {
  habits: Habit[];
  habitLogs: { habit_id: number; date: string }[];
  tasks: Task[];
  allTasks: Task[];
  notes: DayNote[];
  googleEvents: any[];
  appSettings: AppSettings;
  updateAppSettings: (newSettings: AppSettings) => Promise<void>;
  loading: boolean;
  googleConnected: boolean;
  reconnectGoogleCalendar: () => Promise<void>;
  refreshData: () => Promise<void>;
  currentMonthView: Date;
  setCurrentMonthView: (date: Date) => void;
}

const DataContext = createContext<DataContextType | undefined>(undefined);

export const DataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { session, user, googleToken, clearGoogleToken } = useAuth();
  const [currentMonthView, setCurrentMonthView] = useState(new Date());
  const [loading, setLoading] = useState(false);

  const [habits, setHabits] = useState<Habit[]>([]);
  const [habitLogs, setHabitLogs] = useState<any[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [allTasks, setAllTasks] = useState<Task[]>([]);
  const [notes, setNotes] = useState<DayNote[]>([]);

  // Inicializamos los eventos desde caché para que nunca aparezcan vacíos aunque expire el token de 1h de Google
  const [googleEvents, setGoogleEvents] = useState<any[]>(() => {
    try {
      const cached = localStorage.getItem(GOOGLE_EVENTS_CACHE_KEY);
      return cached ? JSON.parse(cached) : [];
    } catch {
      return [];
    }
  });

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

  // Reconexión manual (En Android usa mybuddy://auth-callback para volver directo a la app)
  const reconnectGoogleCalendar = useCallback(async () => {
    if (!user) return;
    const redirectUrl = Capacitor.isNativePlatform()
      ? 'mybuddy://auth-callback'
      : window.location.origin + window.location.pathname;

    await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: redirectUrl,
        scopes: 'https://www.googleapis.com/auth/calendar',
        queryParams: {
          access_type: 'offline',
          login_hint: user.email || '',
        },
      },
    });
  }, [user]);

  const loadMonthData = useCallback(async () => {
    if (!user?.id || isFetchingRef.current) return;
    isFetchingRef.current = true;
    setLoading(true);

    const monthStart = startOfMonth(currentMonthView);
    const monthEnd = endOfMonth(currentMonthView);
    const start = startOfWeek(monthStart, { weekStartsOn: 1 });
    const end = endOfWeek(monthEnd, { weekStartsOn: 1 });

    const activeGoogleToken = session?.provider_token || googleToken;

    try {
      const [
        fetchedHabits,
        fetchedLogs,
        fetchedTasks,
        fetchedNotes,
        fetchedSettings,
        fetchedAllTasks,
      ] = await Promise.all([
        getMyHabits(),
        getRangeLogs(start, end),
        getTasksRange(start, end),
        getNotesRange(start, end),
        getAppSettings(),
        getAllTasks(),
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

      // Si el token de Google está activo, refrescamos eventos y los guardamos en caché.
      // Si expiró, mantenemos los eventos cacheados sin abrir el navegador a la fuerza.
      if (activeGoogleToken) {
        try {
          const events = await getGoogleEventsForMonth(activeGoogleToken, start, end);
          const safeEvents = events || [];
          setGoogleEvents(safeEvents);
          localStorage.setItem(GOOGLE_EVENTS_CACHE_KEY, JSON.stringify(safeEvents));
        } catch (gError: any) {
          console.warn('⚠️ Token de Google vencido, usando eventos en caché:', gError.message);
          clearGoogleToken();
        }
      }
    } catch (error) {
      console.error('Error cargando datos de Supabase:', error);
    } finally {
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, [
    user?.id,
    format(currentMonthView, 'yyyy-MM'),
    session?.provider_token,
    googleToken,
    clearGoogleToken,
  ]);

  useEffect(() => {
    loadMonthData();
  }, [loadMonthData]);

  useEffect(() => {
    if (appSettings.theme === 'dark') {
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
    }
  }, [appSettings.theme]);

  // Sincronizar con los Widgets de Android
  useEffect(() => {
    if (!user?.id || loading) return;
    syncWidgetsData({
      habits,
      habitLogs,
      tasks,
      googleEvents,
      accessToken: session?.access_token || null,
      userId: user.id,
    });
  }, [habits, habitLogs, tasks, googleEvents, session?.access_token, user?.id, loading]);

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
        appSettings,
        updateAppSettings,
        allTasks,
        loading,
        googleConnected: Boolean(session?.provider_token || googleToken),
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