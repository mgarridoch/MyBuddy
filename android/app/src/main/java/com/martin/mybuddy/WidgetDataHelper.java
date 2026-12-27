package com.martin.mybuddy;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import org.json.JSONObject;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Map;

public class WidgetDataHelper {
    private static final String PREFS_NAME = "CapacitorStorage";
    private static final String SNAPSHOT_KEY = "mybuddy_widget_snapshot";
    public static final String ACTION_REFRESH_WIDGETS = "com.martin.mybuddy.ACTION_REFRESH_WIDGETS";

    public static String getTodayDateStr() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
    }

    public static String getCurrentMonthKey() {
        return new SimpleDateFormat("yyyy-MM", Locale.US).format(new Date());
    }

    public static boolean isSnapshotFromToday(JSONObject snapshot) {
        if (snapshot == null) return false;
        String dateStr = snapshot.optString("dateStr", "");
        return getTodayDateStr().equals(dateStr);
    }

    public static boolean isSnapshotFromCurrentMonth(JSONObject snapshot) {
        if (snapshot == null) return false;
        JSONObject gym = snapshot.optJSONObject("gymSummary");
        String monthKey = gym != null ? gym.optString("monthKey", "") : "";
        if (monthKey.isEmpty()) {
            String dateStr = snapshot.optString("dateStr", "");
            if (dateStr.length() >= 7) {
                monthKey = dateStr.substring(0, 7);
            }
        }
        return getCurrentMonthKey().equals(monthKey);
    }

    public static JSONObject getSnapshot(Context context) {
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(SNAPSHOT_KEY, null);
            if (raw != null) {
                return new JSONObject(raw);
            }
            for (Map.Entry<String, ?> entry : prefs.getAll().entrySet()) {
                Object val = entry.getValue();
                if (val instanceof String && ((String) val).contains("daySummary")) {
                    return new JSONObject((String) val);
                }
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    public static PendingIntent openRoutePendingIntent(Context context, String path, int requestCode) {
        Uri deepLinkUri = new Uri.Builder()
            .scheme("mybuddy")
            .authority("auth-callback")
            .appendQueryParameter("path", path)
            .build();
        Intent intent = new Intent(Intent.ACTION_VIEW, deepLinkUri);
        intent.setClass(context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static PendingIntent refreshPendingIntent(Context context, Class<?> providerClass, int requestCode) {
        Intent intent = new Intent(context, providerClass);
        intent.setAction(ACTION_REFRESH_WIDGETS);
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    public static void updateAllWidgets(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);

        int[] dayIds = manager.getAppWidgetIds(new ComponentName(context, MyBuddyDayWidget.class));
        if (dayIds != null && dayIds.length > 0) {
            new MyBuddyDayWidget().onUpdate(context, manager, dayIds);
        }

        int[] agendaIds = manager.getAppWidgetIds(new ComponentName(context, MyBuddyAgendaWidget.class));
        if (agendaIds != null && agendaIds.length > 0) {
            new MyBuddyAgendaWidget().onUpdate(context, manager, agendaIds);
        }

        int[] gymIds = manager.getAppWidgetIds(new ComponentName(context, MyBuddyGymWidget.class));
        if (gymIds != null && gymIds.length > 0) {
            new MyBuddyGymWidget().onUpdate(context, manager, gymIds);
        }
    }
}