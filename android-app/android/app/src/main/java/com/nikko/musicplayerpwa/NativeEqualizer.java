package com.nikko.musicplayerpwa;

import android.content.Context;
import android.content.SharedPreferences;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;

// The equalizer's settings: saved here (not in the WebView) and pushed into
// EqualizerAudioProcessor, which does the actual processing inside the
// player. See that class for why the phone's own Equalizer effect isn't used.
class NativeEqualizer {
    private static final String PREFS = "equalizer";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_PRESET = "preset"; // -1 = custom (hand-set bands)
    private static final String KEY_LEVELS = "levels"; // comma-separated millibels, one per band
    private static final String KEY_USER_LEVELS = "userLevels"; // the hand-set curve, kept while a preset is picked

    // +/-12 dB, the same range as Amazon Music's equalizer.
    static final int MIN_LEVEL_MB = -1200;
    static final int MAX_LEVEL_MB = 1200;

    // Same names and order as the presets the phone's built-in equalizer
    // offered (and the same dB values as Android's own), so settings saved
    // with the old equalizer, including a preset index, carry over unchanged.
    private static final String[] PRESET_NAMES = {"Normal", "Classical", "Dance", "Flat", "Folk", "Heavy Metal", "Hip Hop", "Jazz", "Pop", "Rock"};
    private static final int[][] PRESET_DB = {
            {3, 0, 0, 0, 3},
            {5, 3, -2, 4, 4},
            {6, 0, 2, 4, 1},
            {0, 0, 0, 0, 0},
            {3, 0, 0, 2, -1},
            {4, 1, 9, 3, 0},
            {5, 3, 0, 1, 3},
            {4, 2, -2, 2, 5},
            {-1, 2, 5, 1, -2},
            {5, 3, -1, 3, 5},
    };

    private static final EqualizerAudioProcessor processor = new EqualizerAudioProcessor();
    private static SharedPreferences prefs;
    private static boolean enabled;
    private static int preset = -1;
    private static final int[] levels = new int[EqualizerAudioProcessor.BAND_FREQS_HZ.length];
    private static final int[] userLevels = new int[EqualizerAudioProcessor.BAND_FREQS_HZ.length];

    // Loads the saved settings once and returns the processor to put in the player.
    static synchronized EqualizerAudioProcessor processor(Context context) {
        if (prefs == null) {
            prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            enabled = prefs.getBoolean(KEY_ENABLED, false);
            preset = prefs.getInt(KEY_PRESET, -1);
            parseLevels(prefs.getString(KEY_LEVELS, null), levels);
            // Before the User curve was stored separately, the levels of a
            // custom setting were the only copy of it.
            String savedUser = prefs.getString(KEY_USER_LEVELS, null);
            if (savedUser != null) parseLevels(savedUser, userLevels);
            else if (preset < 0) System.arraycopy(levels, 0, userLevels, 0, levels.length);
            apply();
        }
        return processor;
    }

    private static void parseLevels(String saved, int[] into) {
        if (saved == null) return;
        String[] parts = saved.split(",");
        for (int b = 0; b < into.length && b < parts.length; b++) {
            try {
                into[b] = clamp(Integer.parseInt(parts[b].trim()));
            } catch (NumberFormatException ignored) {
                into[b] = 0;
            }
        }
    }

    private static String joinLevels(int[] values) {
        StringBuilder sb = new StringBuilder();
        for (int b = 0; b < values.length; b++) {
            if (b > 0) sb.append(',');
            sb.append(values[b]);
        }
        return sb.toString();
    }

    private static int clamp(int level) {
        return Math.max(MIN_LEVEL_MB, Math.min(MAX_LEVEL_MB, level));
    }

    private static void apply() {
        processor.setSettings(enabled, levels);
    }

    private static void save() {
        prefs.edit()
                .putBoolean(KEY_ENABLED, enabled)
                .putInt(KEY_PRESET, preset)
                .putString(KEY_LEVELS, joinLevels(levels))
                .putString(KEY_USER_LEVELS, joinLevels(userLevels))
                .apply();
    }

    static synchronized JSObject getState(Context context) {
        processor(context);
        JSObject state = new JSObject();
        state.put("enabled", enabled);
        state.put("preset", preset);
        state.put("available", true);
        state.put("minLevel", MIN_LEVEL_MB);
        state.put("maxLevel", MAX_LEVEL_MB);
        JSArray bands = new JSArray();
        for (int b = 0; b < levels.length; b++) {
            JSObject band = new JSObject();
            band.put("freqHz", EqualizerAudioProcessor.BAND_FREQS_HZ[b]);
            band.put("level", levels[b]);
            bands.put(band);
        }
        state.put("bands", bands);
        JSArray presets = new JSArray();
        for (String name : PRESET_NAMES) presets.put(name);
        state.put("presets", presets);
        return state;
    }

    static synchronized void setEnabled(Context context, boolean value) {
        processor(context);
        enabled = value;
        apply();
        save();
    }

    static synchronized void setBandLevel(Context context, int band, int level) {
        processor(context);
        if (band < 0 || band >= levels.length) return;
        // Moving a slider starts from whatever is showing (a preset or the
        // User curve) and makes that the new User curve.
        System.arraycopy(levels, 0, userLevels, 0, levels.length);
        userLevels[band] = clamp(level);
        System.arraycopy(userLevels, 0, levels, 0, levels.length);
        preset = -1;
        apply();
        save();
    }

    // index -1 picks the User curve back.
    static synchronized void setPreset(Context context, int index) {
        processor(context);
        if (index < -1 || index >= PRESET_DB.length) return;
        if (index == -1) System.arraycopy(userLevels, 0, levels, 0, levels.length);
        else for (int b = 0; b < levels.length; b++) levels[b] = PRESET_DB[index][b] * 100;
        preset = index;
        apply();
        save();
    }
}
