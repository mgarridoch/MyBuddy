import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from '../services/supabase';
import {
  requestFreshGoogleAccessToken,
  saveGoogleRefreshToken,
} from '../services/googleAuthService';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

const GOOGLE_TOKEN_KEY = 'mybuddy_google_token';
const GOOGLE_TOKEN_EXPIRY_KEY = 'mybuddy_google_token_expiry';
let lastHandledOAuthUrl: string | null = null;

interface AuthContextType {
  session: Session | null;
  user: User | null;
  googleToken: string | null;
  loading: boolean;
  signOut: () => Promise<void>;
  clearGoogleToken: () => void;
  refreshGoogleToken: () => Promise<string | null>;
}

const AuthContext = createContext<AuthContextType>({
  session: null,
  user: null,
  googleToken: null,
  loading: true,
  signOut: async () => {},
  clearGoogleToken: () => {},
  refreshGoogleToken: async () => null,
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [googleToken, setGoogleToken] = useState<string | null>(() => {
    const savedToken = localStorage.getItem(GOOGLE_TOKEN_KEY);
    const expiry = localStorage.getItem(GOOGLE_TOKEN_EXPIRY_KEY);
    if (savedToken && expiry && Date.now() < parseInt(expiry, 10)) {
      return savedToken;
    }
    return null;
  });
  const [loading, setLoading] = useState(true);
  const hasAttemptedAutoRefreshRef = useRef(false);

  const cacheGoogleToken = useCallback((token: string, expiresInSeconds = 3600) => {
    // Guardamos con 5 min de margen (ej. 55 min para tokens de 60 min)
    const ttlMs = Math.max(60, expiresInSeconds - 300) * 1000;
    const expiryTime = Date.now() + ttlMs;
    localStorage.setItem(GOOGLE_TOKEN_KEY, token);
    localStorage.setItem(GOOGLE_TOKEN_EXPIRY_KEY, expiryTime.toString());
    setGoogleToken(token);
  }, []);

  const syncGoogleToken = useCallback(
    (currentSession: Session | null) => {
      if (currentSession?.provider_token) {
        cacheGoogleToken(currentSession.provider_token, 3600);

        // Limpiamos el hash feo (#access_token=...) de la URL sin recargar la página
        if (window.location.hash.includes('access_token')) {
          const cleanUrl = window.location.origin + window.location.pathname + window.location.search;
          window.history.replaceState(null, '', cleanUrl);
        }
      }

      if (currentSession?.provider_refresh_token && currentSession.user?.id) {
        void saveGoogleRefreshToken(currentSession.user.id, currentSession.provider_refresh_token);
      }
    },
    [cacheGoogleToken]
  );

  useEffect(() => {
    let mounted = true;

    const handleOAuthCallbackUrl = async (url: string) => {
      if (!url.includes('#') || url === lastHandledOAuthUrl) return;
      const hash = url.split('#')[1];
      if (!hash) return;

      const params = new URLSearchParams(hash);
      const access_token = params.get('access_token');
      const refresh_token = params.get('refresh_token');
      const provider_token = params.get('provider_token');
      const provider_refresh_token = params.get('provider_refresh_token');

      if (!provider_token && !provider_refresh_token && !(access_token && refresh_token)) return;
      lastHandledOAuthUrl = url;

      if (provider_token && mounted) {
        cacheGoogleToken(provider_token, 3600);
      }

      let resolvedUserId: string | null = null;
      if (access_token && refresh_token) {
        const { data } = await supabase.auth.setSession({ access_token, refresh_token });
        resolvedUserId = data.session?.user?.id ?? null;
      }

      if (provider_refresh_token && resolvedUserId) {
        void saveGoogleRefreshToken(resolvedUserId, provider_refresh_token);
      }
    };

    // En Supabase v2, onAuthStateChange emite INITIAL_SESSION inmediatamente.
    // Usamos un solo flujo para evitar el doble setSession al arrancar.
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, newSession) => {
      if (!mounted) return;

      setSession((prev) => {
        // Evitamos actualizar referencia si es exactamente el mismo access_token
        if (prev?.access_token === newSession?.access_token && prev !== null) {
          return prev;
        }
        return newSession;
      });
      setUser(newSession?.user ?? null);
      syncGoogleToken(newSession);
      setLoading(false);
    });

    // Listener nativo solo para el callback OAuth (#access_token=...).
    // La navegación de widgets (?path=...) se maneja exclusivamente en WidgetDeepLinkHandler (App.tsx).
    let appUrlListener: ReturnType<typeof CapApp.addListener> | null = null;
    if (Capacitor.isNativePlatform()) {
      CapApp.getLaunchUrl()
        .then((launch) => {
          if (launch?.url) void handleOAuthCallbackUrl(launch.url);
        })
        .catch(() => {});

      appUrlListener = CapApp.addListener('appUrlOpen', ({ url }) => {
        void handleOAuthCallbackUrl(url);
      });
    }

    return () => {
      mounted = false;
      subscription.unsubscribe();
      appUrlListener?.then((l) => l.remove());
    };
  }, [cacheGoogleToken, syncGoogleToken]);

  const clearGoogleToken = useCallback(() => {
    localStorage.removeItem(GOOGLE_TOKEN_KEY);
    localStorage.removeItem(GOOGLE_TOKEN_EXPIRY_KEY);
    setGoogleToken(null);
  }, []);

  const refreshGoogleToken = useCallback(async (): Promise<string | null> => {
    const refreshed = await requestFreshGoogleAccessToken();
    if (!refreshed) return null;
    cacheGoogleToken(refreshed.accessToken, refreshed.expiresInSeconds);
    return refreshed.accessToken;
  }, [cacheGoogleToken]);

  // Al cambiar de usuario o al conseguir un token válido, habilitamos un futuro auto-refresh
  useEffect(() => {
    hasAttemptedAutoRefreshRef.current = false;
  }, [user?.id]);

  // Si hay sesión activa pero el token de Google venció (>55 min), intentamos renovarlo en silencio 1 vez
  useEffect(() => {
    if (!user?.id || loading) return;
    if (googleToken) {
      hasAttemptedAutoRefreshRef.current = false;
      return;
    }
    if (hasAttemptedAutoRefreshRef.current) return;

    hasAttemptedAutoRefreshRef.current = true;
    void refreshGoogleToken();
  }, [user?.id, loading, googleToken, refreshGoogleToken]);

  const signOut = async () => {
    clearGoogleToken();
    await supabase.auth.signOut();
  };

  return (
    <AuthContext.Provider
      value={{
        session,
        user,
        googleToken,
        loading,
        signOut,
        clearGoogleToken,
        refreshGoogleToken,
      }}
    >
      {!loading && children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);