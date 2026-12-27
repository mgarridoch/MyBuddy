import { useEffect } from 'react';
import { BrowserRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { ProtectedRoute } from './components/ProtectedRoute';
import { Dashboard } from './pages/Dashboard';
import { HabitsPage } from './pages/HabitsPage';
import { LoginPage } from './pages/LoginPage';
import { MobileDayPage } from './pages/MobileDayPage';
import { DataProvider } from './context/DataContext';
import { PrivacyPage } from './pages/PrivacyPage';
import { ExercisesPage } from './pages/Sports/ExercisesPage';
import { RoutinesPage } from './pages/Sports/RoutinesPage';
import { SportsHub } from './pages/Sports/SportsHub';
import { WorkoutSessionPage } from './pages/Sports/WorkoutSessionPage';
import { WorkoutProvider } from './context/WorkoutContext';
import { StatsPage } from './pages/Sports/StatsPage';
import { TasksPage } from './pages/Tasks/TasksPage';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

let lastHandledLaunchUrl: string | null = null;

function extractWidgetDeepLinkPath(url: string): string | null {
  try {
    const parsed = new URL(url);
    const path = parsed.searchParams.get('path');
    if (path && path.startsWith('/') && !path.startsWith('//')) {
      return path;
    }
    return null;
  } catch {
    return null;
  }
}

// Escucha cuando tocas un Widget (tanto en frío vía getLaunchUrl como en caliente vía appUrlOpen)
const WidgetDeepLinkHandler = () => {
  const navigate = useNavigate();

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    let active = true;

    const navigateFromUrl = (url: string, replace = false) => {
      const path = extractWidgetDeepLinkPath(url);
      if (path && active) {
        navigate(path, { replace });
      }
    };

    CapApp.getLaunchUrl()
      .then((launch) => {
        if (launch?.url && launch.url !== lastHandledLaunchUrl) {
          lastHandledLaunchUrl = launch.url;
          navigateFromUrl(launch.url, true);
        }
      })
      .catch(() => {});

    const sub = CapApp.addListener('appUrlOpen', ({ url }) => {
      navigateFromUrl(url);
    });

    return () => {
      active = false;
      sub.then((s) => s.remove());
    };
  }, [navigate]);

  return null;
};

function App() {
  return (
    <AuthProvider>
      <DataProvider>
        <WorkoutProvider>
          <BrowserRouter>
            <WidgetDeepLinkHandler />
            <Routes>
              {/* Ruta pública */}
              <Route path="/login" element={<LoginPage />} />

              {/* Rutas Protegidas */}
              <Route path="/" element={
                <ProtectedRoute>
                  <Dashboard />
                </ProtectedRoute>
              } />

              <Route path="/day" element={
                <ProtectedRoute>
                  <MobileDayPage />
                </ProtectedRoute>
              } />
              
              <Route path="/habits" element={
                <ProtectedRoute>
                  <HabitsPage />
                </ProtectedRoute>
              } />

              <Route path="/exercises" element={
              <ProtectedRoute>
                <ExercisesPage />
              </ProtectedRoute>
              } />

              <Route path="/routines" element={
              <ProtectedRoute>
                <RoutinesPage />
              </ProtectedRoute>
              } />

              <Route path="/sports" element={
              <ProtectedRoute>
                <SportsHub />
              </ProtectedRoute>
              } />

              <Route path="/workout-session" element={
              <ProtectedRoute>
                <WorkoutSessionPage />
              </ProtectedRoute>
              } />

              <Route path="/sportstats" element={
              <ProtectedRoute>
                <StatsPage />
              </ProtectedRoute>
              } />

              <Route path="/tasks" element={
              <ProtectedRoute>
                <TasksPage />
              </ProtectedRoute>
              } />

              <Route path="/privacy" element={<PrivacyPage />} />
            </Routes>
          </BrowserRouter>
        </WorkoutProvider>
      </DataProvider>
    </AuthProvider>
  )
}

export default App