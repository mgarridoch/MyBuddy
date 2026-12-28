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
- [x] Migración SQL preparada en `supabase/migrations/20261228_google_tasks_sync.sql`:
  - `tasks`: columnas `google_task_id`, `google_list_id`, `google_updated_at` + índice único anti-duplicados.
  - `habits`: columnas `google_task_id`, `google_synced_date` + índice único anti-duplicados.
  - `habit_logs`: deduplicación + índice único `(habit_id, date)` y `upsert` seguro en `src/services/habitService.ts`.
- [x] Creado `src/services/googleSyncService.ts` con sincronización bidireccional sin duplicados:
  - **Tareas:** merge entre Google Tasks (`@default` ↔ `Inbox` + otras listas ↔ carpetas) y espejo/caché en Supabase `tasks`, más migración de tareas pendientes locales (`migratePendingLocalTasksToGoogle`).
  - **Rutinas:** consolida en `habit_logs` checks hechos en Gemini/Google Tasks, reinicia las rutinas de HOY y mueve las que no tocan hoy a su próximo día programado.
  - Helpers de escritura directa (`pushNewTaskToGoogle`, `pushTaskToggleToGoogle`, `pushHabitToggleToGoogle`, etc.) listos para la Fase 4.
- [x] Creada Supabase Edge Function `daily-routines-reset` (`supabase/functions/daily-routines-reset/index.ts`) en horario `America/Santiago` + plantilla `pg_cron` (`supabase/migrations/20261228_daily_routines_cron.sql`).
- [x] **Paso manual en Supabase:** Ejecutar `20261228_google_tasks_sync.sql`, agregar secret `CRON_SECRET`, desplegar `daily-routines-reset` y programar `20261228_daily_routines_cron.sql`.
- [x] **Verificación:** `daily-routines-reset` ejecutado con `200 OK` (`dateChile: "2026-12-28"`, `usersProcessed: 1`, `tasksCreated: 9` en la lista `"Rutinas"`).

### Fase 4: Integración en UI Web (`DataContext`, `DayPanel`, `TasksPage`, `HabitsPage`)
- [x] Conectar `googleSyncService` en `src/context/DataContext.tsx` manteniendo carga instantánea desde Supabase + sync automático al iniciar (migrando pendientes locales una vez) y al volver a la pestaña (`visibilitychange`).
- [x] Conectar acciones optimistas (`0ms`) en:
  - `src/components/DayPanel/DayPanel.tsx` (crear/completar/borrar tareas y marcar rutinas de hoy).
  - `src/pages/Tasks/TasksPage.tsx` y `src/components/Tasks/TaskDetailModal.tsx` (tareas, carpetas/listas, fechas y borrado).
  - `src/pages/HabitsPage.tsx` (crear, renombrar, cambiar frecuencia o eliminar rutinas reflejado en la lista `"Rutinas"`).
- [x] Actualizar indicadores de conexión/estado y botón de sincronización manual en `src/components/Settings/SettingsModal.tsx` (pestaña `Google`).
- [x] **Verificación:** Flujo bidireccional probado y validado en Web (MyBuddy ↔ Google Tasks casi instantáneo).

### Fase 5: Sincronización fluida con Widgets de Android
- [x] Agregar listener `appStateChange` (`isActive: true`) en `src/context/DataContext.tsx` (cooldown 5s + detección de cambio de día en RAM + polling suave cada 2 min en primer plano) para refrescar desde Google Tasks automáticamente al volver a MyBuddy tras usar Gemini.
- [x] Verificado el flujo `DataContext` → `widgetBridge.ts` (`mybuddy_widget_snapshot`) → `MainActivity.onPause()` / `onResume()` → `MyBuddyDayWidget`.
- [x] **Verificación en celular:** Validado en Android (widgets + sync al volver desde Gemini funcionando correctamente).

### Fase 6: Pruebas end-to-end con Gemini nativo y Acciones Programadas
- [x] Conectar extensión **Google Workspace / Google Tasks** en la app de Gemini (misma cuenta Google).
- [x] Probar por voz / chat con Gemini (leer pendientes, crear tarea y completar rutina en `"Rutinas"` reflejado en MyBuddy y widget **Mi Día**).
- [x] Configurar las 3 **Acciones programadas** en Gemini integradas con Calendar + Google Tasks (`Mis tareas` + `"Rutinas"`): matutina (`8:30 AM`), cierre nocturno (`9:30 PM`) y semanal (`Domingo 7:00 PM`).
- [ ] **Validación mañana (tras 05:00 AM Chile):** Confirmar en `cron.job_run_details` (y en el resumen de Gemini de las `8:30 AM`) que `daily-routines-reset` consolidó `habit_logs` de hoy y reinició `"Rutinas"` automáticamente.
- [ ] **Salida a producción:** Mergear `re-google` → `main` para publicar en Vercel (`www.mybuddy.cl`).

---

## Estado actual
- **Rama de trabajo:** `re-google`
- **Fase activa:** Fase 6 casi completa (solo falta validar la primera corrida automática del cron a las 05:00 AM y mergear a `main`)
- **Última actualización:** 2026-12-28 — Fases 1 a 5 y pruebas de voz con Gemini validadas en Web y Android; prompts de las 3 Acciones Programadas actualizados.
