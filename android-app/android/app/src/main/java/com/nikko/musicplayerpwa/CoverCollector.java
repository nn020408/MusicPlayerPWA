package com.nikko.musicplayerpwa;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

// "Download all covers" (Settings > Downloads): goes through the whole library
// and keeps every song's cover in CoverStore, so it's there before the song is
// ever played. Android starts it only while the phone is charging on Wi-Fi, and
// it steps aside whenever music is playing. It works in short runs;
// each run carries on where the last one ended.
//
// Works without the app's page: the page hands over the list of songs
// (setSongs) whenever the library is loaded or changes.
public class CoverCollector extends JobService {
    private static final String TAG = "CoverCollector";
    private static final int JOB_ID = 4712;
    private static final long RUN_MS = 8 * 60 * 1000; // Android allows a job about 10 minutes
    private static final long AFTER_RUN_MS = 2000;
    private static final long AFTER_MUSIC_MS = 2 * 60 * 1000;
    private static final long AFTER_TROUBLE_MS = 30 * 60 * 1000;
    private static final int MAX_TRIES = 3; // per unreadable song, each in a different run
    private static final long MIN_FREE_BYTES = 1024L * 1024 * 1024;

    private static final class Run {
        volatile boolean stopped;
    }

    private static volatile Run current;

    // ---------- What's left to do ----------

    // Songs with nothing to keep: itemId -> tries (MAX_TRIES: don't ask again).
    private static Map<String, Integer> tries;

    private static File songsFile(Context context) {
        return new File(context.getNoBackupFilesDir(), "cover-songs.txt");
    }

    private static File triesFile(Context context) {
        return new File(context.getNoBackupFilesDir(), "cover-tries.txt");
    }

    private static synchronized List<String> songs(Context context) {
        return readLines(songsFile(context));
    }

    private static synchronized Map<String, Integer> tries(Context context) {
        if (tries == null) {
            tries = new HashMap<>();
            for (String line : readLines(triesFile(context))) {
                int space = line.indexOf(' ');
                if (space > 0) tries.put(line.substring(space + 1), "1".equals(line.substring(0, space)) ? 1 : "2".equals(line.substring(0, space)) ? 2 : MAX_TRIES);
            }
        }
        return tries;
    }

    private static synchronized boolean isSettled(Context context, String itemId) {
        Integer n = tries(context).get(itemId);
        return n != null && n >= MAX_TRIES;
    }

    // Added at the end of the file (the last line about a song counts).
    private static synchronized void noteTries(Context context, String itemId, int n) {
        tries(context).put(itemId, n);
        try (FileOutputStream out = new FileOutputStream(triesFile(context), true)) {
            out.write((n + " " + itemId + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            Log.w(TAG, "Couldn't note " + itemId, e);
        }
    }

    private static synchronized void noteOneMoreTry(Context context, String itemId) {
        Integer n = tries(context).get(itemId);
        noteTries(context, itemId, n == null ? 1 : n + 1);
    }

    // These songs changed in OneDrive: look at them again.
    static synchronized void forget(Context context, Collection<String> itemIds) {
        boolean changed = false;
        for (String id : itemIds) changed |= tries(context).remove(id) != null;
        if (!changed) return;
        StringBuilder text = new StringBuilder();
        for (Map.Entry<String, Integer> e : tries(context).entrySet()) text.append(e.getValue()).append(' ').append(e.getKey()).append('\n');
        writeFile(triesFile(context), text.toString());
    }

    // ids: one per line; empty when signed out.
    static void setSongs(Context context, String ids) {
        synchronized (CoverCollector.class) {
            writeFile(songsFile(context), ids);
        }
        if (ids.isEmpty()) stop(context);
        else startWhenPossible(context);
    }

    private static List<String> readLines(File file) {
        List<String> lines = new ArrayList<>();
        if (!file.exists()) return lines;
        try (BufferedReader in = new BufferedReader(new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8))) {
            String line;
            while ((line = in.readLine()) != null) if (!line.isEmpty()) lines.add(line);
        } catch (IOException e) {
            Log.w(TAG, "Couldn't read " + file.getName(), e);
        }
        return lines;
    }

    private static void writeFile(File file, String text) {
        File temp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            Log.w(TAG, "Couldn't write " + file.getName(), e);
            return;
        }
        if (!temp.renameTo(file)) Log.w(TAG, "Couldn't replace " + file.getName());
    }

    static final class Progress {
        int total;   // songs in the library
        int covers;  // of those, with a cover on the phone
        int checked; // covers, plus songs found to have none
        long bytes;  // all covers on the phone
        boolean full;
        final List<String> left = new ArrayList<>();
    }

    // Reads the covers folder once instead of asking about each song.
    static Progress progress(Context context) {
        Progress p = new Progress();
        Set<String> kept = new HashSet<>();
        File[] files = CoverStore.folder(context).listFiles();
        if (files != null) {
            for (File f : files) {
                long size = f.length();
                p.bytes += size;
                if (size > 0) kept.add(f.getName());
            }
        }
        for (String id : songs(context)) {
            p.total++;
            if (kept.contains(CoverStore.fileName(id))) p.covers++;
            else if (!isSettled(context, id)) p.left.add(id);
        }
        p.checked = p.total - p.left.size();
        p.full = p.bytes >= CoverStore.MAX_TOTAL_BYTES * 9 / 10 || context.getFilesDir().getUsableSpace() < MIN_FREE_BYTES;
        return p;
    }

    static boolean isRunning() {
        Run run = current;
        return run != null && !run.stopped;
    }

    // ---------- When it runs ----------

    private static JobScheduler scheduler(Context context) {
        return (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
    }

    static void stop(Context context) {
        Run run = current;
        if (run != null) run.stopped = true;
        scheduler(context).cancel(JOB_ID);
    }

    // Leaves one that's already waiting or running alone.
    static void startWhenPossible(Context context) {
        if (!DownloadSettings.allCovers(context)) return;
        for (JobInfo job : scheduler(context).getAllPendingJobs()) if (job.getId() == JOB_ID) return;
        schedule(context, 0);
    }

    private static void schedule(Context context, long delayMs) {
        if (!DownloadSettings.allCovers(context)) return;
        try {
            JobInfo.Builder job = new JobInfo.Builder(JOB_ID, new ComponentName(context, CoverCollector.class))
                    .setRequiresCharging(true)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
                    .setBackoffCriteria(5 * 60 * 1000, JobInfo.BACKOFF_POLICY_LINEAR);
            if (delayMs > 0) job.setMinimumLatency(delayMs);
            scheduler(context).schedule(job.build());
        } catch (RuntimeException e) {
            Log.w(TAG, "Couldn't schedule", e);
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        if (!DownloadSettings.allCovers(this)) return false;
        Run previous = current;
        if (previous != null) previous.stopped = true;
        Run run = new Run();
        current = run;
        Thread thread = new Thread(() -> {
            android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
            long again = -1;
            try {
                again = collect(run);
            } catch (RuntimeException e) {
                Log.w(TAG, "Run failed", e);
                again = AFTER_TROUBLE_MS;
            }
            if (run.stopped) return; // Android or the switch ended it
            run.stopped = true;
            jobFinished(params, false);
            if (again >= 0) schedule(getApplicationContext(), again);
        }, "cover-collector");
        thread.start();
        return true;
    }

    // Unplugged, off Wi-Fi, or out of time: Android starts it again later.
    @Override
    public boolean onStopJob(JobParameters params) {
        Run run = current;
        if (run != null) run.stopped = true;
        return DownloadSettings.allCovers(this);
    }

    // Several songs at once, their starts spaced by a gap that adapts: OneDrive
    // takes a steady pace but refuses bursts (measured for js/data/indexer.js,
    // which paces itself the same way). It doubles when reads fail in a row and
    // shrinks again while they succeed.
    private static final int WORKERS = 5;
    private static final long GAP_START_MS = 250;
    private static final long GAP_MIN_MS = 120;
    private static final long GAP_MAX_MS = 2500;
    private static final int TOO_FAST_AFTER = 3; // failures in a row
    private static final int GIVE_UP_AFTER = 15; // failures in a row: no connection, or a long refusal
    private static final long BREATHER_MS = 5000;
    private static long gapMs = GAP_START_MS; // kept between runs

    private static final class Round {
        final java.util.Iterator<String> songs;
        final long end = SystemClock.elapsedRealtime() + RUN_MS;
        final List<String> troubled = new ArrayList<>(); // couldn't be reached
        long nextStart;
        int failures;
        int successes;
        int done;
        final long receivedBefore = android.net.TrafficStats.getUidRxBytes(android.os.Process.myUid());
        Long result; // set once: the round is over, for this reason

        Round(List<String> left) {
            songs = left.iterator();
        }

        synchronized void finish(long again) {
            if (result == null) result = again;
        }

        // The next song and, in waitMs[0], how long to wait before starting it.
        synchronized String next(long[] waitMs) {
            if (result != null || !songs.hasNext()) return null;
            long now = SystemClock.elapsedRealtime();
            if (now > end) {
                finish(AFTER_RUN_MS);
                return null;
            }
            long start = Math.max(now, nextStart);
            nextStart = start + gapMs;
            waitMs[0] = start - now;
            return songs.next();
        }

        synchronized boolean isOver() {
            return result != null;
        }

        synchronized void worked() {
            failures = 0;
            if (++done % 100 == 0) {
                long received = android.net.TrafficStats.getUidRxBytes(android.os.Process.myUid()) - receivedBefore;
                Log.i(TAG, done + " songs this run, " + (received >> 10) / done + " KB each, one every " + gapMs + " ms");
            }
            if (++successes % 30 == 0) gapMs = Math.max(GAP_MIN_MS, gapMs * 85 / 100);
        }

        synchronized void failed(String id) {
            troubled.add(id);
            successes = 0;
            failures++;
            if (failures >= GIVE_UP_AFTER) finish(AFTER_TROUBLE_MS);
            else if (failures % TOO_FAST_AFTER == 0) {
                gapMs = Math.min(GAP_MAX_MS, gapMs * 2);
                nextStart = SystemClock.elapsedRealtime() + BREATHER_MS;
                Log.i(TAG, "Easing off: one every " + gapMs + " ms");
            }
        }
    }

    // Returns how long to wait before the next run, or -1 when there's nothing
    // more to do (until the library changes or the app is opened again).
    private long collect(Run run) {
        Context context = getApplicationContext();
        if (musicIsPlaying()) return AFTER_MUSIC_MS;
        Progress p = progress(context);
        Log.i(TAG, p.checked + " of " + p.total + " songs checked, " + p.covers + " covers, " + (p.bytes >> 20) + " MB, one every " + gapMs + " ms");
        if (p.full) return -1;
        Round round = new Round(p.left);
        Thread[] workers = new Thread[WORKERS];
        for (int i = 0; i < WORKERS; i++) {
            workers[i] = new Thread(() -> {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND);
                try {
                    work(context, run, round);
                } catch (RuntimeException e) {
                    Log.w(TAG, "Worker failed", e);
                    round.finish(AFTER_TROUBLE_MS);
                }
            }, "cover-collector-" + i);
            workers[i].start();
        }
        for (Thread worker : workers) {
            try {
                worker.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return AFTER_TROUBLE_MS;
            }
        }
        if (run.stopped) return -1;
        if (round.result != null) return round.result;
        // Went through them all with a working connection: the few that failed
        // anyway are those songs' own trouble. Another look later, up to MAX_TRIES.
        for (String id : round.troubled) noteOneMoreTry(context, id);
        return progress(context).left.isEmpty() ? -1 : AFTER_TROUBLE_MS;
    }

    private static void work(Context context, Run run, Round round) {
        long[] waitMs = new long[1];
        String id;
        while (!run.stopped && (id = round.next(waitMs)) != null) {
            SystemClock.sleep(waitMs[0]);
            if (run.stopped || round.isOver()) return;
            if (musicIsPlaying()) {
                round.finish(AFTER_MUSIC_MS);
                return;
            }
            try {
                CoverStore.Found found = CoverStore.collect(context, id);
                round.worked();
                if (found == CoverStore.Found.NO_PICTURE) noteTries(context, id, MAX_TRIES);
                else if (found == CoverStore.Found.UNREADABLE) noteOneMoreTry(context, id);
            } catch (NativeGraphClient.ItemGoneException e) {
                noteTries(context, id, MAX_TRIES);
            } catch (NativeAuthClient.TokenRejectedException e) {
                // Never press on with a refused sign-in (see NativeAuthClient).
                round.finish(NativeAuthClient.getInstance(context).hasTokens() ? AFTER_TROUBLE_MS : -1);
            } catch (IOException e) {
                Log.w(TAG, "Couldn't reach " + id + ": " + e);
                round.failed(id);
            }
        }
    }

    // Playing, or about to (still loading). Not the main thread.
    static boolean musicIsPlaying() {
        boolean[] playing = { false };
        CountDownLatch checked = new CountDownLatch(1);
        new Handler(Looper.getMainLooper()).post(() -> {
            PlaybackService service = PlaybackService.getInstance();
            ExoPlayer player = service != null ? service.getPlayer() : null;
            if (player != null) {
                int state = player.getPlaybackState();
                playing[0] = player.getPlayWhenReady() && (state == Player.STATE_BUFFERING || state == Player.STATE_READY);
            }
            checked.countDown();
        });
        try {
            return !checked.await(5, TimeUnit.SECONDS) || playing[0];
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return true;
        }
    }
}
