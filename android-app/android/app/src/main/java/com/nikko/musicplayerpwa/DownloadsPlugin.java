package com.nikko.musicplayerpwa;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.os.BatteryManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// Settings > Downloads (js/data/downloads.js). Its own thread: these read and
// write files, and must never hold up the player's calls.
@CapacitorPlugin(name = "Downloads")
public class DownloadsPlugin extends Plugin {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void getStatus(PluginCall call) {
        executor.execute(() -> call.resolve(status()));
    }

    @PluginMethod
    public void saveSettings(PluginCall call) {
        executor.execute(() -> {
            Context context = getContext();
            int before = DownloadSettings.songsAhead(context);
            boolean covers = Boolean.TRUE.equals(call.getBoolean("allCovers", DownloadSettings.allCovers(context)));
            DownloadSettings.save(context,
                    Boolean.TRUE.equals(call.getBoolean("smart", DownloadSettings.smart(context))),
                    call.getInt("ahead", DownloadSettings.ahead(context)),
                    covers);
            if (covers) CoverCollector.startWhenPossible(context);
            else CoverCollector.stop(context);
            NativePlayerPlugin player = NativePlayerPlugin.getInstance();
            if (player != null && before != DownloadSettings.songsAhead(context)) player.songsAheadChanged();
            call.resolve(status());
        });
    }

    // The library's song ids, one per line; empty when signed out.
    @PluginMethod
    public void setSongs(PluginCall call) {
        executor.execute(() -> {
            CoverCollector.setSongs(getContext(), call.getString("ids", ""));
            call.resolve();
        });
    }

    private JSObject status() {
        Context context = getContext();
        CoverCollector.Progress p = CoverCollector.progress(context);
        JSObject data = new JSObject();
        data.put("smart", DownloadSettings.smart(context));
        data.put("ahead", DownloadSettings.ahead(context));
        data.put("allCovers", DownloadSettings.allCovers(context));
        data.put("total", p.total);
        data.put("checked", p.checked);
        data.put("covers", p.covers);
        data.put("bytes", p.bytes);
        data.put("full", p.full);
        data.put("running", CoverCollector.isRunning());
        data.put("playing", CoverCollector.musicIsPlaying());
        Intent battery = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        BatteryManager bm = (BatteryManager) context.getSystemService(Context.BATTERY_SERVICE);
        // Plugged in, but the battery isn't going up (a weak cable): Android doesn't count that as charging.
        data.put("weakCharger", android.os.Build.VERSION.SDK_INT >= 23 && bm != null && !bm.isCharging());
        data.put("charging", battery != null && battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0);
        ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkInfo network = cm != null ? cm.getActiveNetworkInfo() : null;
        data.put("wifi", network != null && network.isConnected() && !cm.isActiveNetworkMetered());
        return data;
    }
}
