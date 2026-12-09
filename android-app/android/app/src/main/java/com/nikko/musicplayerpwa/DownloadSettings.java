package com.nikko.musicplayerpwa;

import android.content.Context;
import android.content.SharedPreferences;

// What Settings > Downloads holds. Kept on the native side because the things
// it controls run without the app's page (screen off, or the app closed).
final class DownloadSettings {
    static final int MAX_AHEAD = 6;

    private DownloadSettings() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("downloads", Context.MODE_PRIVATE);
    }

    static boolean smart(Context context) {
        return prefs(context).getBoolean("smart", true);
    }

    static int ahead(Context context) {
        return Math.max(1, Math.min(MAX_AHEAD, prefs(context).getInt("ahead", MAX_AHEAD)));
    }

    static boolean allCovers(Context context) {
        return prefs(context).getBoolean("allCovers", true);
    }

    // How many upcoming songs to download in full right now.
    static int songsAhead(Context context) {
        return smart(context) ? ahead(context) : 0;
    }

    static void save(Context context, boolean smart, int ahead, boolean allCovers) {
        prefs(context).edit().putBoolean("smart", smart).putInt("ahead", ahead).putBoolean("allCovers", allCovers).apply();
    }
}
