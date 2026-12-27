// Supabase Edge Function: google-refresh-token
// Intercambia el refresh_token guardado en public.user_google_tokens por un access_token fresco de Google.
// Secrets requeridos en Supabase Dashboard -> Edge Functions -> Secrets:
//   - GOOGLE_CLIENT_ID
//   - GOOGLE_CLIENT_SECRET
// (SUPABASE_URL, SUPABASE_ANON_KEY y SUPABASE_SERVICE_ROLE_KEY los inyecta Supabase automáticamente)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const jsonResponse = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'MISSING_AUTH_HEADER' }, 401);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const googleClientId = Deno.env.get('GOOGLE_CLIENT_ID');
    const googleClientSecret = Deno.env.get('GOOGLE_CLIENT_SECRET');

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return jsonResponse({ error: 'SUPABASE_ENV_MISSING' }, 500);
    }
    if (!googleClientId || !googleClientSecret) {
      return jsonResponse({ error: 'GOOGLE_SECRETS_MISSING' }, 500);
    }

    // 1. Verificar JWT del usuario que llama a la función
    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
      error: userError,
    } = await userClient.auth.getUser();

    if (userError || !user) {
      return jsonResponse({ error: 'UNAUTHORIZED' }, 401);
    }

    // 2. Leer refresh_token guardado para ese usuario
    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey);
    const { data: tokenRow, error: dbError } = await adminClient
      .from('user_google_tokens')
      .select('refresh_token')
      .eq('user_id', user.id)
      .maybeSingle();

    if (dbError) {
      console.error('Error leyendo user_google_tokens:', dbError);
      return jsonResponse({ error: 'DB_ERROR' }, 500);
    }

    if (!tokenRow?.refresh_token) {
      return jsonResponse({ error: 'NO_REFRESH_TOKEN' }, 404);
    }

    // 3. Solicitar access_token fresco a Google OAuth
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: googleClientId,
        client_secret: googleClientSecret,
        refresh_token: tokenRow.refresh_token,
        grant_type: 'refresh_token',
      }),
    });

    const tokenPayload = await tokenRes.json();

    if (!tokenRes.ok || !tokenPayload.access_token) {
      console.warn('Google rechazó refresh_token:', tokenPayload);

      // Si el usuario revocó permisos o el refresh_token expiró, limpiamos la fila
      if (tokenPayload.error === 'invalid_grant') {
        await adminClient.from('user_google_tokens').delete().eq('user_id', user.id);
        return jsonResponse({ error: 'REFRESH_TOKEN_INVALID' }, 401);
      }

      return jsonResponse(
        { error: tokenPayload.error || 'GOOGLE_REFRESH_FAILED' },
        502
      );
    }

    return jsonResponse({
      access_token: tokenPayload.access_token,
      expires_in: Number(tokenPayload.expires_in) || 3600,
      scope: tokenPayload.scope || '',
    });
  } catch (err) {
    console.error('Error inesperado en google-refresh-token:', err);
    return jsonResponse({ error: 'INTERNAL_ERROR' }, 500);
  }
});
