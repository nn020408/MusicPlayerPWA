package com.nikko.musicplayerpwa;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.audiofx.Equalizer;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

// The equalizer: Android's own audio-effect engine attached to ExoPlayer's
// audio session, so the processing happens inside the system audio pipeline,
// not in the app. Settings are saved here (not in the WebView) and reapplied
// every time PlaybackService creates its player, so they hold even for songs
// that advance while the WebView is frozen.
class NativeEqualizer {
    private static final String TAG = "NativeEqualizer";
    private static final String PREFS = "equalizer";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_PRESET = "preset"; // -1 = custom (hand-set bands)
    private static final String KEY_LEVELS = "levels"; // comma-separated millibels, one per band

    private static Equalizer equalizer;
    private static SharedPreferences prefs;

    private static SharedPreferences prefs(Context context) {
        if (prefs == null) prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return prefs;
    }

    static synchronized void attach(Context context, int audioSessionId) {
        release();
        if (audioSessionId <= 0) return;
        try {
            equalizer = new Equalizer(0, audioSessionId);
        } catch (Exception e) {
            // Some devices refuse or lack the effect: playback must never depend on it.
            Log.w(TAG, "Equalizer unavailable", e);
            equalizer = null;
            return;
        }
        applySaved(context);
    }

    static synchronized void release() {
        if (equalizer != null) {
            try {
                equalizer.release();
            } catch (Exception ignored) {
                // Nothing useful to do about a failed release.
            }
            equalizer = null;
        }
    }

    private static void applySaved(Context context) {
        SharedPreferences p = prefs(context);
        try {
            int preset = p.getInt(KEY_PRESET, -1);
            if (preset >= 0 && preset < equalizer.getNumberOfPresets()) {
                equalizer.usePreset((short) preset);
            } else {
                String saved = p.getString(KEY_LEVELS, null);
                if (saved != null) {
                    String[] parts = saved.split(",");
                    short bands = equalizer.getNumberOfBands();
                    for (short b = 0; b < bands && b < parts.length; b++) {
                        equalizer.setBandLevel(b, clamp(Short.parseShort(parts[b].trim())));
                    }
                }
            }
            equalizer.setEnabled(p.getBoolean(KEY_ENABLED, false));
        } catch (Exception e) {
            Log.w(TAG, "Couldn't apply saved equalizer settings", e);
        }
    }

    private static short clamp(int level) {
        short[] range = equalizer.getBandLevelRange();
        return (short) Math.max(range[0], Math.min(range[1], level));
    }

    private static void saveLevels(Context context) {
        StringBuilder sb = new StringBuilder();
        short bands = equalizer.getNumberOfBands();
        for (short b = 0; b < bands; b++) {
            if (b > 0) sb.append(',');
            sb.append(equalizer.getBandLevel(b));
        }
        prefs(context).edit().putString(KEY_LEVELS, sb.toString()).apply();
    }

    static synchronized JSObject getState(Context context) {
        JSObject state = new JSObject();
        SharedPreferences p = prefs(context);
        state.put("enabled", p.getBoolean(KEY_ENABLED, false));
        state.put("preset", p.getInt(KEY_PRESET, -1));
        state.put("available", equalizer != null);
        if (equalizer == null) return state;
        try {
            short[] range = equalizer.getBandLevelRange();
            state.put("minLevel", range[0]);
            state.put("maxLevel", range[1]);
            JSArray bands = new JSArray();
            for (short b = 0; b < equalizer.getNumberOfBands(); b++) {
                JSObject band = new JSObject();
                band.put("freqHz", equalizer.getCenterFreq(b) / 1000);
                band.put("level", equalizer.getBandLevel(b));
                bands.put(band);
            }
            state.put("bands", bands);
            JSArray presets = new JSArray();
            for (short i = 0; i < equalizer.getNumberOfPresets(); i++) presets.put(equalizer.getPresetName(i).trim()); // Samsung pads names with NUL characters
            state.put("presets", presets);
        } catch (Exception e) {
            Log.w(TAG, "Couldn't read equalizer state", e);
            state.put("available", false);
        }
        return state;
    }

    static synchronized void setEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean(KEY_ENABLED, enabled).apply();
        if (equalizer != null) equalizer.setEnabled(enabled);
    }

    static synchronized void setBandLevel(Context context, int band, int level) {
        if (equalizer == null || band < 0 || band >= equalizer.getNumberOfBands()) return;
        equalizer.setBandLevel((short) band, clamp(level));
        prefs(context).edit().putInt(KEY_PRESET, -1).apply();
        saveLevels(context);
    }

    static synchronized void setPreset(Context context, int preset) {
        if (equalizer == null || preset < 0 || preset >= equalizer.getNumberOfPresets()) return;
        equalizer.usePreset((short) preset);
        prefs(context).edit().putInt(KEY_PRESET, preset).apply();
        saveLevels(context);
    }
}
