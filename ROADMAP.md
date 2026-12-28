# Roadmap: Integración Google Tasks + Gemini Nativo en MyBuddy

## Objetivo
Permitir que el asistente nativo de **Gemini** (voz en Android/Web + Acciones programadas matutinas) pueda leer, agregar y completar tus **Tareas** y **Rutinas diarias** de forma natural, manteniendo la UI optimista (`0ms`), el calendario mensual de hábitos y los widgets nativos de Android en **MyBuddy**.

---

## Decisiones de arquitectura acordadas

| Módulo | Fuente de verdad / Estrategia | Motivo |
|---|---|---|
| **Tareas puntuales** | **Google Tasks** (fuente activa) + **Supabase `tasks`** (espejo/caché rápida) | Lista por defecto (`@default` / *"Mis tareas"*) ↔ carpeta `Inbox` para dictar rápido a Gemini sin nombrar listas. Otras listas ↔ carpetas en `TasksPage`. |
| **Rutinas diarias** | **Supabase `habits` + `habit_logs`** (reglas de frecuencia e historial mensual) ↔ Lista **`"Rutinas"`** en Google Tasks (tablero interactivo de HOY) | Google Tasks API v1 no expone recurrencias (`RRULE`). El nombre corto `"Rutinas"` facilita comandos de voz en Gemini. |
| **Tokens y Reset diario (Camino B)** | **Supabase Edge Functions** + **`pg_cron`** (`05:00 AM` Chile) | Renueva el `access_token` de Google automáticamente usando `provider_refresh_token` (adiós vencimiento cada 55 min en Calendar y Tasks) y reinicia `"Rutinas"` cada madrugada antes de las Acciones programadas de Gemini. |
| **Notas diarias** | **Supabase `day_notes`** (sin cambios) | Google Keep API es exclusiva de Workspace Enterprise (no disponible en cuentas `@gmail.com`). |
| **Deporte y Métricas** | **Supabase** (sin cambios) | Ejercicios, rutinas de gym, pesos, historial y gráficos permanecen intactos. |
| **Widgets Android** | **`widgetBridge.ts` → `CapacitorStorage` → Java** (sin HTTP en Java) | Se agrega refresco automático al volver a primer plano (`appStateChange`) tras usar Gemini. |

> **Nota sobre Google Cloud OAuth (Camino B):**
> Si tu app en Google Cloud está en modo **Testing (Pruebas)**, Google caduca los `refresh_token` cada **7 días**. Para que el refresh automático y el cron de las 05:00 AM funcionen de forma indefinida, conviene pasar el estado de publicación a **In Production (En producción)** (aunque no esté verificada; solo aparecerá la pantalla *"Avanzado → Ir a MyBuddy"* la primera vez que inicies sesión).

---

## Fases de implementación

### Fase 1: Google Cloud, OAuth y renovación automática de tokens (Camino B)
- [x] Habilitar **Google Tasks API** en Google Cloud Console.
- [x] Agregar scope `https://www.googleapis.com/auth/tasks` en OAuth Consent Screen.
- [x] Verificar estado de publicación en Google Cloud (**In Production** confirmado: los `refresh_token` no caducan a los 7 días).
- [x] Actualizar `scopes` (Calendar + Tasks) y `prompt: 'consent'` en `src/pages/LoginPage.tsx` y `src/context/DataContext.tsx`.
- [x] Preparar SQL de tabla `user_google_tokens` con RLS (`supabase/migrations/20261227_user_google_tokens.sql`).
- [x] Capturar `session.provider_refresh_token` en `src/context/AuthContext.tsx` (Web + Android Deep Link) y guardarlo en Supabase.
- [x] Crear Supabase Edge Function `google-refresh-token` (`supabase/functions/google-refresh-token/index.ts`) + renovación silenciosa en frontend (`src/services/googleAuthService.ts`, `AuthContext.tsx`, `DataContext.tsx`).
- [x] **Paso manual en Supabase:** Ejecutar el SQL de `user_google_tokens`, cargar secrets (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) y desplegar la Edge Function `google-refresh-token`.
- [x] **Verificación:** Reconectar Google en Web, confirmar fila creada en `user_google_tokens`, confirmar que Calendar sigue funcionando y que el token se renueva automáticamente. *(Pendiente validar en Android en Fase 5).*

### Fase 2: Capa de servicio en TypeScript (`Google Tasks API`)
- [x] Definir tipos estrictos (`GoogleTaskList`, `GoogleTask`, campos opcionales de sync en `Task`/`Habit`) en `src/types/index.ts`.
- [x] Crear `src/services/googleTasksService.ts` con:
  - `getGoogleTaskLists`, `getDefaultGoogleTaskList`, `createGoogleTaskList` y `ensureRoutinesTaskList` (busca o crea la lista `"Rutinas"` y guarda `tasks_routine_list_id`).
  - CRUD completo con paginación: `getGoogleTasks`, `createGoogleTask`, `updateGoogleTask`, `toggleGoogleTask`, `deleteGoogleTask`, `moveGoogleTaskToList`.
  - Parseo seguro de fechas `due` en hora local de Chile (`due.split('T')[0]`, evitando desfase UTC).
  - Manejo uniforme de `401 TOKEN_EXPIRED` con helper `withGoogleTokenRetry`.
- [x] **Verificación:** `npm run build` (`tsc -b`) y ESLint limpios.

### Fase 3: Migración SQL, sincronización bidireccional y Cron matutino (05:00 AM)
- [ ] Migración SQL en Supabase:
  - `tasks`: agregar columnas `google_task_id TEXT`, `google_list_id TEXT`, `google_updated_at TIMESTAMPTZ`.
  - `habits`: agregar columnas `google_task_id TEXT`, `google_synced_date DATE`.
- [ ] Crear `src/services/googleSyncService.ts` con lógica de sincronización bidireccional sin duplicados:
  - **Tareas:** merge entre Google Tasks (`@default` ↔ `Inbox` + otras listas ↔ carpetas) y caché en Supabase `tasks`.
  - **Rutinas:** consolidar en `habit_logs` cualquier rutina completada en Google Tasks y reflejar en `"Rutinas"` las rutinas que tocan hoy.
- [ ] Flujo único de migración inicial para subir tus tareas **pendientes** actuales de Supabase a Google Tasks (dejando las completadas antiguas solo como historial en Supabase).
- [ ] Crear Supabase Edge Function `daily-routines-reset` + tarea `pg_cron` (05:00 AM Chile / `08:00` o `09:00 UTC` según horario de invierno/verano):
  - Lee `"Rutinas"` en Google Tasks → guarda en `habit_logs` lo que marcaste ayer desde Gemini → reinicia `"Rutinas"` (`status: "needsAction"`, `due: hoy`) con las rutinas que tocan hoy según `habits.frequency`.
- [ ] **Verificación:** Probar sync sin duplicados creando/completando en Google Tasks web y confirmar que el calendario mensual (`CalendarGrid`) conserva el historial diario.

### Fase 4: Integración en UI Web (`DataContext`, `DayPanel`, `TasksPage`, `HabitsPage`)
- [ ] Conectar `googleSyncService` en `src/context/DataContext.tsx` manteniendo carga instantánea desde Supabase + sync en segundo plano con Google Tasks.
- [ ] Conectar acciones optimistas (`0ms`) en:
  - `src/components/DayPanel/DayPanel.tsx` (crear/completar/borrar tareas y marcar rutinas).
  - `src/pages/Tasks/TasksPage.tsx` y `src/components/Tasks/TaskDetailModal.tsx` (tareas, carpetas y fechas).
  - `src/pages/HabitsPage.tsx` (crear, renombrar, cambiar frecuencia o eliminar rutinas reflejado en la lista `"Rutinas"`).
- [ ] Actualizar indicadores de conexión/estado en `src/components/Settings/SettingsModal.tsx` (mostrar estado de sincronización Google Calendar + Google Tasks).
- [ ] **Verificación:** Flujo completo en Web y despliegue preview en Vercel sin romper el OAuth ni el modo claro/oscuro.

### Fase 5: Sincronización fluida con Widgets de Android
- [ ] Agregar listener `appStateChange` (`isActive: true`) en `src/context/DataContext.tsx` para refrescar desde Google Tasks automáticamente al volver a MyBuddy después de usar Gemini.
- [ ] Verificar que `src/services/widgetBridge.ts` actualice `mybuddy_widget_snapshot` con el nuevo estado y `MainActivity` repinte `MyBuddyDayWidget`.
- [ ] **Verificación en celular:** `npm run build && npx cap sync android` → recompilar en Android Studio → marcar una rutina/tarea fuera de MyBuddy → abrir y minimizar MyBuddy → confirmar actualización del widget **Mi Día**.

### Fase 6: Pruebas end-to-end con Gemini nativo y Acciones Programadas
- [ ] Conectar extensión **Google Workspace / Google Tasks** en la app de Gemini (misma cuenta Google).
- [ ] Probar por voz:
  - *"¿Qué me falta hoy en Rutinas y en mis tareas?"*
  - *"Agrega comprar café mañana a mis tareas"* → verificar que aparece en `Inbox` de MyBuddy.
  - *"Marca Pasear a Zowie como completada en Rutinas"* → verificar que sube el contador `X/4` en MyBuddy y su widget.
- [ ] Configurar **Acción programada** matutina en Gemini (ej. 08:30 AM) leyendo Calendar + Google Tasks (`Mis tareas` + `Rutinas`) y validar al día siguiente que el cron de las 05:00 AM reinició `"Rutinas"` antes del resumen.

---

## Estado actual
- **Rama de trabajo:** `re-google`
- **Fase activa:** Fase 2 completada → siguiente: Fase 3 (Migración SQL, sincronización bidireccional y Cron matutino)
- **Última actualización:** 2026-12-28 — Fase 1 verificada en Web (refresh token silencioso operativo) y Fase 2 implementada (`googleTasksService.ts`).
