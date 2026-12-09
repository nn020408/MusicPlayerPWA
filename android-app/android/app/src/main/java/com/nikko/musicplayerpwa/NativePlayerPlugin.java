package com.nikko.musicplayerpwa;

import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.core.content.ContextCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

// JS-facing surface for the native playback engine (feature/native-playback
// — see js/player/nativeAudioElement.js, which this exists to back). Events
// go through notifyListeners() rather than the setKeepAlive()+re-resolve
// trick @jofr/capacitor-media-session uses: that pattern is vendored
// third-party code, not this codebase's own convention, and notifyListeners()
// is Capacitor's ordinary mechanism for exactly this ("repeated events,
// possibly more than one listener") case.
@CapacitorPlugin(name = "NativePlayer")
public class NativePlayerPlugin extends Plugin {
    private static final String TAG = "NativePlayerPlugin";
    private static final long POSITION_TICK_MS = 500;
    // Bounds the 404-drop-and-retry loop in resolveAndLoad() so a fully-stale
    // queue can't spin forever.
    private static final int MAX_QUEUE_ADVANCE_RETRIES = 25;

    // Lets QueueAwarePlayer (owned by PlaybackService, a separate Android
    // component with no direct reference to this plugin instance) reach back
    // into native Next/Previous handling below -- the reverse direction of
    // PlaybackService.getInstance(). Also reached by NativeAuthClient to
    // report a token it rotated on its own back to JS.
    private static NativePlayerPlugin instance;

    private final Handler main = new Handler(Looper.getMainLooper());
    // Resolving a queue advance means a blocking Graph network call (see
    // NativeGraphClient) -- run off both main and Capacitor's own plugin
    // thread so neither is ever blocked waiting on it.
    private final ExecutorService queueExecutor = Executors.newSingleThreadExecutor();
    private Player.Listener playerListener;
    // Which ExoPlayer instance playerListener is currently attached to --
    // PlaybackService can be killed and recreated (onTaskRemoved, or the OS
    // reclaiming it under memory pressure) with a brand new ExoPlayer, and
    // "playerListener != null" alone can't tell the old, orphaned listener
    // apart from one that's actually attached to the current player.
    private ExoPlayer listenerAttachedTo;
    private final Runnable positionTicker = this::tickPosition;
    private boolean tickerRunning = false;

    // The load()/play() call waiting for playback to genuinely start (not
    // just "requested") -- mirrors the exact contract player.js already
    // depends on for the web <audio> element: loadedTrackId is set only once
    // audioEl.play() has actually resolved, not right after .src is
    // assigned, specifically so a load that's requested but never actually
    // starts (buffering failure, network drop) doesn't get treated as
    // "loaded" by resumePlayback()'s fast path. See player.js's comment on
    // loadedTrackId for the bug this guards against.
    private PluginCall pendingStartCall;

    @Override
    public void load() {
        instance = this;
        // Pre-warm both from SharedPreferences so a hardware key or a track
        // genuinely ending can be served immediately, even if this is the
        // very first thing to touch either class this process.
        NativeQueueManager.getInstance(getContext());
        NativeAuthClient.getInstance(getContext());
        watchForSignal();
    }

    // Leaving a dead zone: whatever couldn't be pre-loaded while there was no
    // signal (the next songs, their covers, the next song's link) is fetched
    // right away instead of waiting for the next song change.
    private void watchForSignal() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getContext().getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            android.net.NetworkRequest request = new android.net.NetworkRequest.Builder()
                    .addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
            cm.registerNetworkCallback(request, new android.net.ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(android.net.Network network) {
                    NativeGraphClient.wakeRetries(); // a skip waiting for signal goes first
                    main.post(() -> {
                        ExoPlayer player = currentPlayer();
                        if (player == null || player.getCurrentMediaItem() == null) return;
                        prefetchNext();
                        schedulePrecache();
                    });
                }
            });
        } catch (Exception e) {
            Log.w(TAG, "Couldn't watch for signal changes", e);
        }
    }

    public static NativePlayerPlugin getInstance() {
        return instance;
    }

    private ExoPlayer currentPlayer() {
        PlaybackService service = PlaybackService.getInstance();
        return service != null ? service.getPlayer() : null;
    }

    // startForegroundService() returning doesn't mean the Service has
    // actually run onCreate() yet -- this crude poll-with-timeout stands in
    // for a proper bind/ready callback; fine since PlaybackService.onCreate()
    // itself calls startForeground() synchronously (see its own comment), so
    // in practice this resolves on the very first or second poll.
    private void withPlayerReady(int attemptsLeft, Runnable onReady, Runnable onTimeout) {
        ExoPlayer player = currentPlayer();
        if (player != null) {
            onReady.run();
            return;
        }
        if (attemptsLeft <= 0) {
            onTimeout.run();
            return;
        }
        main.postDelayed(() -> withPlayerReady(attemptsLeft - 1, onReady, onTimeout), 50);
    }

    private void resolvePendingStart() {
        if (pendingStartCall != null) {
            pendingStartCall.resolve();
            pendingStartCall = null;
        }
    }

    private void rejectPendingStart(String message) {
        if (pendingStartCall != null) {
            pendingStartCall.reject(message);
            pendingStartCall = null;
        }
    }

    private void startPositionTicker() {
        if (tickerRunning) return;
        tickerRunning = true;
        main.post(positionTicker);
    }

    private void stopPositionTicker() {
        tickerRunning = false;
        main.removeCallbacks(positionTicker);
    }

    private void tickPosition() {
        if (!tickerRunning) return;
        ExoPlayer player = currentPlayer();
        if (player != null) {
            JSObject data = new JSObject();
            data.put("positionMs", player.getCurrentPosition());
            data.put("durationMs", player.getDuration());
            notifyListeners("positionUpdate", data);
        }
        main.postDelayed(positionTicker, POSITION_TICK_MS);
    }

    private void attachListenerIfNeeded(ExoPlayer player) {
        if (listenerAttachedTo == player) return;
        playerListener = new Player.Listener() {
            @Override
            public void onTracksChanged(androidx.media3.common.Tracks tracks) {
                MediaItem item = player.getCurrentMediaItem();
                if (item != null) CoverStore.offerFromPlayer(item.mediaId, tracks);
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                JSObject data = new JSObject();
                data.put("playing", isPlaying);
                data.put("positionMs", player.getCurrentPosition());
                data.put("durationMs", player.getDuration());
                notifyListeners("playbackState", data);
                if (isPlaying) {
                    startPositionTicker();
                    resolvePendingStart();
                } else {
                    stopPositionTicker();
                }
            }

            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_ENDED) {
                    stopPositionTicker();
                    // Fired only for UI/state fidelity now (see
                    // NativeAudioElement's "trackEnded" listener) -- nothing
                    // in JS treats this as a trigger anymore. What happens
                    // next is decided right here, unconditionally, since
                    // there's no reliable way to know from native code
                    // whether JS is even awake to react to it.
                    notifyListeners("trackEnded", new JSObject());
                    rejectPendingStart("Playback ended before it started");
                    NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
                    if ("one".equals(qm.getRepeatMode())) {
                        player.seekTo(0);
                        player.play();
                    } else if (advancesInProgress.get() == 0) {
                        // Otherwise a skip is already on its way (waiting for
                        // signal): one more would jump over the song it's getting.
                        requestNext();
                    }
                }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                rejectPendingStart(error.getMessage());
                MediaItem failed = player.getCurrentMediaItem();
                // See currentLoadUsedUnverifiedPrefetch's own comment. The link
                // was looked up ahead of time, so it may be old, the signal may
                // be gone, or the song really was deleted. Only OneDrive can
                // tell (resolveAndLoadAt drops a song on its 404, and waits for
                // signal otherwise), so it's asked for a fresh link and the song
                // carries on where it stopped. It used to be dropped right here,
                // which in a dead zone lost perfectly good songs.
                if (currentLoadUsedUnverifiedPrefetch && failed != null) {
                    currentLoadUsedUnverifiedPrefetch = false;
                    precachedUrls.remove(failed.mediaId);
                    if (prefetchedUrlFor(failed.mediaId) != null) prefetched = null;
                    boolean networkProblem = error.errorCode >= 2000 && error.errorCode < 3000; // PlaybackException's ERROR_CODE_IO_*
                    if (!networkProblem) {
                        advanceQueue(1); // a damaged file: on to the next song, and it stays in the library
                        return;
                    }
                    resumeAfterError = new ResumePoint(failed.mediaId, Math.max(0, player.getCurrentPosition()));
                    runAdvance(() -> {
                        NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
                        int failedPos = qm.getPosition();
                        NativeQueueManager.TrackDescriptor track = qm.getTrackAt(failedPos);
                        if (track == null || !track.id.equals(failed.mediaId)) return; // moved on already
                        resolveAndLoadAt(qm, failedPos, MAX_QUEUE_ADVANCE_RETRIES);
                    });
                    return;
                }
                // Anything else goes to JS's own reconnect/retry path.
                JSObject data = new JSObject();
                data.put("message", error.getMessage());
                notifyListeners("error", data);
            }
        };
        player.addListener(playerListener);
        listenerAttachedTo = player;
    }

    // Shared by QueueAwarePlayer (hardware/Bluetooth/notification presses)
    // and the next()/previous() plugin methods below (in-app taps) -- see
    // this class's own javadoc-style comment and QueueAwarePlayer's for why
    // there's exactly one implementation of each.
    void requestNext() {
        WaitingSkip waiting = waitingSkip;
        if (waiting != null && !waiting.isCurrent) {
            // Already waiting for signal to play the next song: pressing again
            // doesn't skip past the song the screen says is coming.
            notifyWaiting(waiting.track);
            return;
        }
        if (waiting != null) cancelWaiting(); // stuck on this song: the next one may be on the phone
        advanceQueue(1);
    }

    // ---------- A skip to a song that isn't on the phone, with no signal ----------
    // The current song simply keeps playing, the app says which song it's
    // waiting for ("advanceWaiting"), and that song starts when signal returns.
    // Given up if something else was chosen meanwhile, or playback was paused.
    private static final class WaitingSkip {
        final NativeQueueManager.TrackDescriptor track;
        final boolean wasPlaying;
        final boolean isCurrent; // the current song itself lost its connection, rather than a skip to another
        WaitingSkip(NativeQueueManager.TrackDescriptor track, boolean wasPlaying, boolean isCurrent) {
            this.track = track;
            this.wasPlaying = wasPlaying;
            this.isCurrent = isCurrent;
        }
    }

    private void cancelWaiting() {
        loadGeneration.incrementAndGet();
        NativeGraphClient.wakeRetries();
    }
    private volatile WaitingSkip waitingSkip;

    private static final class ResumePoint {
        final String itemId;
        final long positionMs;
        ResumePoint(String itemId, long positionMs) {
            this.itemId = itemId;
            this.positionMs = positionMs;
        }
    }
    private ResumePoint resumeAfterError; // main thread only
    private final java.util.concurrent.atomic.AtomicInteger advancesInProgress = new java.util.concurrent.atomic.AtomicInteger();
    private final java.util.concurrent.atomic.AtomicInteger loadGeneration = new java.util.concurrent.atomic.AtomicInteger();

    private void notifyWaiting(NativeQueueManager.TrackDescriptor track) {
        JSObject data = new JSObject();
        data.put("itemId", track.id);
        data.put("name", track.name);
        notifyListeners("advanceWaiting", data);
    }

    private boolean wantsToPlayBlocking() {
        CountDownLatch latch = new CountDownLatch(1);
        boolean[] result = {true};
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            result[0] = player != null && player.getPlayWhenReady();
            latch.countDown();
        });
        try {
            latch.await(2, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return result[0];
    }

    // On queueExecutor, around every wait between tries (see RetryGate).
    private boolean keepWaitingFor(NativeQueueManager.TrackDescriptor track, int generation) {
        if (generation != loadGeneration.get()) return false; // another song was chosen
        WaitingSkip waiting = waitingSkip;
        boolean playing = wantsToPlayBlocking();
        if (waiting == null) {
            NativeQueueManager.TrackDescriptor current = NativeQueueManager.getInstance(getContext()).getCurrentTrack();
            waitingSkip = new WaitingSkip(track, playing, current != null && current.id.equals(track.id));
            notifyWaiting(track);
            return true;
        }
        return playing || !waiting.wasPlaying; // paused meanwhile: don't start a song on its own later
    }

    // Reads position and decides restart-vs-go-back on queueExecutor, the
    // SAME single thread every advance runs on -- NOT a quick check on main
    // racing an in-flight Next's background network resolve. Confirmed
    // on-device that doing the check on main while a prior Next/Previous was
    // still resolving in the background could read a stale, pre-switch
    // position and make the wrong call; routing everything through one
    // single-thread executor makes rapid repeated presses process strictly
    // in order, each seeing the result of the one before it, instead of racing.
    void requestPrevious() {
        WaitingSkip waiting = waitingSkip;
        if (waiting != null) {
            cancelWaiting();
            // Changed their mind while waiting for the next song: stay on this
            // one. If this one is itself stuck, go back a song.
            if (waiting.isCurrent) advanceQueue(-1);
            return;
        }
        queueExecutor.execute(() -> {
            long pos = currentPositionBlocking();
            if (pos > 3000) {
                main.post(() -> {
                    ExoPlayer player = currentPlayer();
                    if (player != null) player.seekTo(0); // restart current track, like most players
                });
                // No trackChanged follows a same-track restart -- without this,
                // JS's armPendingAdvanceFeedback timer (see player.js) had
                // nothing to ever clear it, leaving a bogus "Connection
                // trouble" toast on screen until the next unrelated track change.
                notifyListeners("advanceSettled", new JSObject());
            } else {
                resolveAndLoad(-1, MAX_QUEUE_ADVANCE_RETRIES);
            }
        });
    }

    private void advanceQueue(int delta) {
        runAdvance(() -> resolveAndLoad(delta, MAX_QUEUE_ADVANCE_RETRIES));
    }

    private void runAdvance(Runnable advance) {
        advancesInProgress.incrementAndGet();
        queueExecutor.execute(() -> {
            try {
                advance.run();
            } finally {
                main.post(advancesInProgress::decrementAndGet); // after the new song's own load, posted just before
            }
        });
    }

    // ExoPlayer enforces same-thread (main) access -- called only from
    // queueExecutor, so this hops to main and blocks briefly waiting for the
    // answer rather than racing it.
    private long currentPositionBlocking() {
        CountDownLatch latch = new CountDownLatch(1);
        long[] result = {-1};
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            result[0] = player != null ? player.getCurrentPosition() : -1;
            latch.countDown();
        });
        try {
            latch.await(2, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return result[0];
    }

    // One-ahead prefetch cache: the next track's streaming URL, resolved in
    // the background while the current one plays -- without this, every
    // single Next does a cold Graph round-trip, which is what makes it feel
    // slow/inconsistent instead of the near-instant skip Spotify/YouTube
    // Music manage by having usually already resolved it ahead of time.
    // Only ever covers the immediate-next (delta +1) track, not Previous --
    // Previous's "restart vs go back" branching depends on live playback
    // position at the moment it's pressed, so there's nothing to prefetch for.
    //
    // The song and its link are kept together in one object, swapped in a
    // single write: the lookup runs on its own thread (see prefetchNext), so
    // two separate fields could be read mid-update and pair one song with
    // another song's link.
    private static final class Prefetched {
        final String trackId;
        final String url;
        Prefetched(String trackId, String url) {
            this.trackId = trackId;
            this.url = url;
        }
    }
    private volatile Prefetched prefetched;

    private String prefetchedUrlFor(String trackId) {
        Prefetched p = prefetched;
        return p != null && p.trackId.equals(trackId) ? p.url : null;
    }
    // True for whatever's currently loaded if its URL came from the
    // prefetch cache (see Prefetched's comment) rather than a fresh
    // NativeGraphClient.resolveDownloadUrl() call -- that fresh call is the
    // only thing that can ever surface an ItemGoneException, so a prefetched
    // URL for a track deleted in the window between prefetching it and
    // actually playing it skips that check entirely and only ever surfaces
    // as a generic ExoPlayer playback error. onPlayerError() uses this flag
    // to check with OneDrive again, instead of just stranding playback there.
    private volatile boolean currentLoadUsedUnverifiedPrefetch;

    // Runs on queueExecutor -- resolving a download URL is a blocking network
    // call. Handles both an explicit Next/Previous (delta=±1) and natural
    // track-end. The candidate position is only a peek (qm.peekAdvancePosition
    // doesn't mutate anything) until the resolve+load actually succeeds --
    // confirmed on-device as a real bug without this split: the old code
    // committed qm's position immediately via advance(), before knowing the
    // resolve would even work. Any transient failure (a Graph timeout, an
    // auth-refresh race with JS's own refresh -- both only ever retried
    // inside NativeGraphClient, not here) left qm's position permanently
    // pointing at a track that was never actually loaded, silently detached
    // from what ExoPlayer still had playing. getState() then reported a
    // position/itemId that didn't match reality, and every subsequent Next/
    // Previous press just advanced that already-detached pointer further
    // instead of retrying the track that actually needed loading --
    // indistinguishable, from the user's seat, from the buttons just not
    // working.
    private void resolveAndLoad(int delta, int attemptsLeft) {
        NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
        if (attemptsLeft <= 0) {
            notifyListeners("advanceSettled", new JSObject()); // see requestPrevious()'s own comment
            return;
        }
        int candidatePos = qm.peekAdvancePosition(delta);
        if (candidatePos < 0) {
            notifyListeners("advanceSettled", new JSObject()); // end of queue, repeat off -- nothing to advance to
            return;
        }
        resolveAndLoadAt(qm, candidatePos, attemptsLeft);
    }

    private void resolveAndLoadAt(NativeQueueManager qm, int candidatePos, int attemptsLeft) {
        // Re-checked on every recursive step (dropping a run of several
        // consecutive dead tracks), not just once at the top of
        // resolveAndLoad() -- without this, attemptsLeft went negative and
        // the documented 25-attempt cap on a fully-stale queue never
        // actually applied.
        if (attemptsLeft <= 0) return;
        NativeQueueManager.TrackDescriptor track = qm.getTrackAt(candidatePos);
        if (track == null) return;
        int generation = loadGeneration.get();
        try {
            String url;
            String prefetchedUrl = prefetchedUrlFor(track.id);
            boolean usedUnverifiedPrefetch = prefetchedUrl != null;
            String precachedUrl = precachedUrls.get(track.id);
            if (usedUnverifiedPrefetch) {
                url = prefetchedUrl;
            } else if (precachedUrl != null && AudioCache.isFullyCached(getContext(), track.id)) {
                // Already downloaded in full (see schedulePrecache): plays from
                // the phone without asking OneDrive, so it works with no signal.
                // The saved link is never actually used for downloading.
                url = precachedUrl;
                usedUnverifiedPrefetch = true;
            } else {
                url = NativeGraphClient.resolveDownloadUrl(getContext(), track.id, () -> keepWaitingFor(track, generation));
            }
            // While this was being looked up, another song was chosen, playback
            // was paused, or the queue was changed: leave things as they are.
            NativeQueueManager.TrackDescriptor still = qm.getTrackAt(candidatePos);
            if (generation != loadGeneration.get()
                    || (waitingSkip != null && !keepWaitingFor(track, generation))
                    || still == null || !still.id.equals(track.id)) {
                notifyListeners("advanceSettled", new JSObject());
                return;
            }
            prefetched = null;
            qm.commitPosition(candidatePos); // only now, having confirmed this track can actually be loaded
            boolean unverified = usedUnverifiedPrefetch;
            main.post(() -> loadResolvedTrack(track, url, candidatePos, unverified));
        } catch (NativeGraphClient.ItemGoneException e) {
            Log.w(TAG, "Dropping unavailable queue item " + track.id);
            JSObject data = new JSObject();
            data.put("itemId", track.id);
            notifyListeners("itemUnavailable", data);
            qm.removeAt(candidatePos);
            // Removing shifts everything after it down one slot, so whatever
            // should be tried next now lives at this same index.
            resolveAndLoadAt(qm, candidatePos, attemptsLeft - 1);
        } catch (Exception e) {
            WaitingSkip waiting = waitingSkip;
            if (waiting != null && !keepWaitingFor(track, generation)) {
                notifyListeners("advanceSettled", new JSObject()); // cancelled, not failed
                return;
            }
            Log.e(TAG, "Failed to resolve/load queue position " + candidatePos, e);
            JSObject data = new JSObject();
            data.put("message", e.getMessage());
            notifyListeners("error", data);
        } finally {
            waitingSkip = null;
        }
    }

    // Resolves and caches the upcoming track's URL ahead of time -- see
    // Prefetched's own comment. Runs on queueExecutor;
    // best-effort only, a failure here just means the next resolveAndLoad()
    // falls back to its normal cold fetch.
    //
    // On its own thread with a single try, NOT on queueExecutor with retries:
    // with no signal, the retrying version kept queueExecutor busy for up to
    // a couple of minutes, and every Next press waited in line behind it --
    // even for a song already downloaded to the phone. A song that's fully
    // downloaded (see schedulePrecache) needs no network at all.
    private final ExecutorService prefetchExecutor = Executors.newSingleThreadExecutor();

    private void prefetchNext() {
        prefetchExecutor.execute(() -> {
            NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
            NativeQueueManager.TrackDescriptor next = qm.peek(1);
            if (next == null || prefetchedUrlFor(next.id) != null) return;
            try {
                String saved = precachedUrls.get(next.id);
                String url = saved != null && AudioCache.isFullyCached(getContext(), next.id)
                        ? saved
                        : NativeGraphClient.resolveDownloadUrlOnce(getContext(), next.id);
                prefetched = new Prefetched(next.id, url);
            } catch (Exception ignored) {
                // Best-effort -- see method comment.
            }
        });
    }

    // Smart pre-loading for weak signal: the next songs (up to 6, chosen in
    // Settings > Downloads; see DownloadSettings) are
    // downloaded in full into AudioCache, one at a time on their own thread,
    // the very next one first. Never before the song being played has finished
    // loading itself (currentSongLoaded), so on a weak signal that one gets the
    // whole connection. A song change cancels whatever is still downloading and
    // starts over from the new position; songs already on the phone are
    // skipped. Network trouble just means it tries again at the next song
    // change, or when the signal is back (watchForSignal).
    // Stop looking further ahead past this much, so a few very long mixes can't
    // push the next songs back out of AudioCache. The next 2 always come.
    private static final long PRECACHE_MAX_BYTES = AudioCache.MAX_BYTES / 2;
    private static final long PRECACHE_DELAY_MS = 6000;
    private static final long PRECACHE_RECHECK_MS = 1000;
    private final ExecutorService precacheExecutor = Executors.newSingleThreadExecutor();
    private final java.util.concurrent.atomic.AtomicInteger precacheGeneration = new java.util.concurrent.atomic.AtomicInteger();
    private final java.util.Map<String, String> precachedUrls = new java.util.concurrent.ConcurrentHashMap<>();
    private volatile androidx.media3.datasource.cache.CacheWriter activePrecache;

    private void schedulePrecache() {
        int generation = precacheGeneration.incrementAndGet();
        androidx.media3.datasource.cache.CacheWriter running = activePrecache;
        if (running != null) running.cancel();
        main.postDelayed(() -> precacheWhenLoaded(generation), PRECACHE_DELAY_MS);
    }

    // Settings > Downloads: stop, or fetch more, right away.
    void songsAheadChanged() {
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player != null && player.getCurrentMediaItem() != null) schedulePrecache();
        });
    }

    private void precacheWhenLoaded(int generation) {
        if (generation != precacheGeneration.get()) return; // skipped on since
        if (currentSongLoaded()) precacheExecutor.execute(() -> precacheUpcoming(generation));
        else main.postDelayed(() -> precacheWhenLoaded(generation), PRECACHE_RECHECK_MS);
    }

    // Main thread. True when the song being played needs nothing more from the
    // network for now: loaded to the end, already on the phone, or (a very long
    // one) loaded as far ahead as the player ever goes. Also when nothing plays.
    private boolean currentSongLoaded() {
        ExoPlayer player = currentPlayer();
        MediaItem item = player != null ? player.getCurrentMediaItem() : null;
        if (item == null || player.getPlaybackState() == Player.STATE_IDLE || player.getPlaybackState() == Player.STATE_ENDED) return true;
        long duration = player.getDuration();
        if (duration > 0 && player.getBufferedPosition() >= duration - 1500) return true;
        if (!player.isLoading() && player.getTotalBufferedDuration() >= 60_000) return true;
        return AudioCache.isFullyCached(getContext(), item.mediaId);
    }

    // For a background thread about to download something that isn't urgent.
    private void waitForCurrentSong() {
        while (true) {
            boolean[] loaded = { true };
            CountDownLatch checked = new CountDownLatch(1);
            main.post(() -> {
                loaded[0] = currentSongLoaded();
                checked.countDown();
            });
            try {
                checked.await();
                if (loaded[0]) return;
                Thread.sleep(PRECACHE_RECHECK_MS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private void precacheUpcoming(int generation) {
        androidx.media3.datasource.cache.CacheDataSource.Factory factory = AudioCache.dataSourceFactory(getContext());
        if (factory == null) return;
        NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
        if ("one".equals(qm.getRepeatMode())) return; // the same song repeats: nothing else is coming up
        NativeQueueManager.TrackDescriptor current = qm.getCurrentTrack();
        long aheadBytes = 0;
        for (int ahead = 1; ahead <= DownloadSettings.songsAhead(getContext()); ahead++) {
            if (generation != precacheGeneration.get()) return;
            NativeQueueManager.TrackDescriptor next = qm.peek(ahead);
            if (next == null) return;
            if (current != null && next.id.equals(current.id)) continue; // a tiny queue wrapping around
            if (ahead > 2 && aheadBytes >= PRECACHE_MAX_BYTES) return;
            if (AudioCache.isFullyCached(getContext(), next.id)) {
                aheadBytes += AudioCache.sizeOf(getContext(), next.id);
                coverBytes(next.id, precachedUrls.get(next.id));
                continue;
            }
            try {
                String known = prefetchedUrlFor(next.id);
                String url = known != null ? known : NativeGraphClient.resolveDownloadUrlOnce(getContext(), next.id);
                if (generation != precacheGeneration.get()) return;
                androidx.media3.datasource.DataSpec spec = new androidx.media3.datasource.DataSpec.Builder()
                        .setUri(url)
                        .setKey(next.id)
                        .build();
                androidx.media3.datasource.cache.CacheWriter writer =
                        new androidx.media3.datasource.cache.CacheWriter(factory.createDataSource(), spec, null, null);
                activePrecache = writer;
                if (generation != precacheGeneration.get()) return;
                writer.cache();
                precachedUrls.put(next.id, url);
                aheadBytes += AudioCache.sizeOf(getContext(), next.id);
                // Its cover, straight from the song that's now on the phone: ready
                // for the notification even if the app's page is asleep.
                coverBytes(next.id, url);
            } catch (java.io.InterruptedIOException cancelled) {
                return; // the song changed; the new schedule takes over
            } catch (Exception e) {
                Log.w(TAG, "Pre-loading " + next.id + " didn't finish", e);
                return; // probably no signal right now; tried again at the next song change
            } finally {
                activePrecache = null;
            }
        }
    }

    private void loadResolvedTrack(NativeQueueManager.TrackDescriptor track, String url, int position, boolean usedUnverifiedPrefetch) {
        ExoPlayer player = currentPlayer();
        if (player == null) return;
        attachListenerIfNeeded(player);
        currentLoadUsedUnverifiedPrefetch = usedUnverifiedPrefetch;
        MediaMetadata metadata = new MediaMetadata.Builder()
                .setTitle(track.name)
                .setArtist(track.artist)
                .build();
        MediaItem item = new MediaItem.Builder().setUri(url).setMediaId(track.id).setCustomCacheKey(track.id).setMediaMetadata(metadata).build();
        CoverStore.setPlaying(track.id, url);
        ResumePoint resume = resumeAfterError;
        resumeAfterError = null;
        player.setMediaItem(item, resume != null && resume.itemId.equals(track.id) ? resume.positionMs : 0);
        player.prepare();
        prefetchNext();
        player.play();
        schedulePrecache();
        fetchArtworkAsync(track.id);
        // UI-sync only (see js/player/nativeQueueSync.js) -- never blocks the
        // actual swap above, which has already happened by the time this fires.
        // Includes the resolved `url` so JS can read embedded ID3 tags for the
        // real artist/album/title (see player.js's applyNativeTrackChange())
        // without a second Graph round-trip to re-resolve one it already has.
        JSObject data = new JSObject();
        data.put("itemId", track.id);
        data.put("position", position);
        data.put("name", track.name);
        data.put("artist", track.artist);
        data.put("url", url);
        notifyListeners("trackChanged", data);
        refreshRealTagsAsync(track, url);
    }

    // The song's cover for the notification card, lock screen and car display
    // (see CoverStore for where it comes from). Found here in native code (not
    // handed over by the WebView) so it also arrives for songs that change
    // while the app is in the background, and never delays playback.
    //
    // The song being played has its own threads, so covers being collected for
    // later (upcoming songs, playlist tiles) can never make it wait.
    private final ExecutorService artworkExecutor = Executors.newCachedThreadPool();
    private final ExecutorService laterCoversExecutor = Executors.newFixedThreadPool(2);
    private final android.util.LruCache<String, byte[]> artworkCache = new android.util.LruCache<>(12);

    // Blocking; null when there's no cover (or none right now).
    private byte[] coverBytes(String itemId, String url) {
        byte[] bytes = artworkCache.get(itemId);
        if (bytes != null) return bytes;
        bytes = CoverStore.find(getContext(), itemId, url).bytes;
        if (bytes != null) artworkCache.put(itemId, bytes);
        return bytes;
    }

    private void fetchArtworkAsync(String itemId) {
        if (itemId == null || itemId.isEmpty()) return;
        byte[] cached = artworkCache.get(itemId);
        if (cached != null) {
            applyArtwork(itemId, cached);
            return;
        }
        artworkExecutor.execute(() -> {
            byte[] bytes = coverBytes(itemId, null);
            if (bytes != null) applyArtwork(itemId, bytes); // no cover: the app icon stays
        });
    }

    // A song's cover as a file the page can show. { path, size } when there is
    // one, { none: true } when the song really has no picture inside, and
    // nothing when it couldn't be checked right now. now: it's for the song
    // being played, so it doesn't queue behind covers for later.
    @PluginMethod
    public void getCover(PluginCall call) {
        String itemId = call.getString("itemId");
        if (itemId == null || itemId.isEmpty()) {
            call.resolve(new JSObject());
            return;
        }
        if (CoverStore.has(getContext(), itemId)) {
            call.resolve(coverFile(itemId));
            return;
        }
        boolean now = Boolean.TRUE.equals(call.getBoolean("now", false));
        (now ? artworkExecutor : laterCoversExecutor).execute(() -> {
            if (!now && !AudioCache.isFullyCached(getContext(), itemId)) waitForCurrentSong();
            CoverStore.Result found = CoverStore.find(getContext(), itemId, null);
            JSObject data = new JSObject();
            if (CoverStore.has(getContext(), itemId)) data = coverFile(itemId);
            else if (found.none) data.put("none", true);
            call.resolve(data);
        });
    }

    private JSObject coverFile(String itemId) {
        java.io.File file = CoverStore.fileFor(getContext(), itemId);
        JSObject data = new JSObject();
        data.put("path", file.getAbsolutePath());
        data.put("size", file.length());
        return data;
    }

    // These songs changed in OneDrive: look their covers up again next time.
    @PluginMethod
    public void forgetCovers(PluginCall call) {
        JSArray ids = call.getArray("itemIds", new JSArray());
        java.util.List<String> changed = new java.util.ArrayList<>();
        for (int i = 0; i < ids.length(); i++) {
            String id = ids.optString(i, "");
            if (id.isEmpty()) continue;
            artworkCache.remove(id);
            CoverStore.forget(getContext(), id);
            changed.add(id);
        }
        CoverCollector.forget(getContext(), changed);
        call.resolve();
    }

    private void applyArtwork(String itemId, byte[] bytes) {
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player == null) return;
            MediaItem current = player.getCurrentMediaItem();
            // Only for the song that's still loaded -- a quick skip must not
            // put the previous song's cover on the next one.
            if (current == null || !itemId.equals(current.mediaId)) return;
            MediaMetadata updated = current.mediaMetadata.buildUpon()
                    .setArtworkData(bytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                    .build();
            player.replaceMediaItem(player.getCurrentMediaItemIndex(), current.buildUpon().setMediaMetadata(updated).build());
        });
    }

    // A cover the app found itself -- online (Apple's catalog) or inside the
    // song file -- for a song OneDrive has no thumbnail of, so the
    // notification/lock screen shows the same picture as the app. The app
    // also sends these ahead of time for the next songs, so they're already
    // here when a song changes with the screen off. JPEG, base64. save: keep it
    // in CoverStore for good (unless the song already has a cover there).
    @PluginMethod
    public void setArtwork(PluginCall call) {
        String itemId = call.getString("itemId");
        String data = call.getString("data");
        if (itemId == null || itemId.isEmpty() || data == null || data.isEmpty()) {
            call.resolve();
            return;
        }
        try {
            byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
            if (Boolean.TRUE.equals(call.getBoolean("save", false)) && !CoverStore.has(getContext(), itemId)) {
                byte[] kept = CoverStore.save(getContext(), itemId, bytes);
                if (kept != null) bytes = kept;
            }
            artworkCache.put(itemId, bytes);
            applyArtwork(itemId, bytes); // only takes effect if it's the song loaded now
        } catch (IllegalArgumentException e) {
            Log.w(TAG, "Bad artwork data for " + itemId, e);
        }
        call.resolve();
    }

    // A 12x12 shrunk copy of a song's cover for the mini player's color tint
    // (js/ui/artTint.js) -- the page can't read OneDrive's thumbnail pixels
    // itself. Runs on the artwork thread after the notification's own fetch
    // for this song, so it normally reuses that download from the cache.
    // Resolves with no pixels when the song has no cover.
    @PluginMethod
    public void getArtworkPixels(PluginCall call) {
        String itemId = call.getString("itemId");
        if (itemId == null || itemId.isEmpty()) {
            call.resolve(new JSObject());
            return;
        }
        artworkExecutor.execute(() -> {
            JSObject data = new JSObject();
            try {
                byte[] bytes = coverBytes(itemId, null);
                if (bytes != null) {
                    android.graphics.BitmapFactory.Options opts = new android.graphics.BitmapFactory.Options();
                    opts.inSampleSize = 8;
                    android.graphics.Bitmap full = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
                    if (full != null) {
                        android.graphics.Bitmap small = android.graphics.Bitmap.createScaledBitmap(full, 12, 12, true);
                        int[] px = new int[144];
                        small.getPixels(px, 0, 12, 0, 0, 12, 12);
                        JSArray pixels = new JSArray();
                        for (int p : px) pixels.put(p & 0xFFFFFF);
                        data.put("pixels", pixels);
                        if (small != full) small.recycle();
                        full.recycle();
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Couldn't read artwork colors for " + itemId, e);
            }
            call.resolve(data);
        });
    }

    // What the "Audio quality" row shows: the format of the file actually
    // playing, read from the player (OneDrive has one version per song, so
    // there's nothing to choose -- this only reports what it is).
    @PluginMethod
    public void getAudioInfo(PluginCall call) {
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            androidx.media3.common.Format format = player != null ? player.getAudioFormat() : null;
            JSObject data = new JSObject();
            if (format != null) {
                int bitrate = format.bitrate > 0 ? format.bitrate : format.averageBitrate > 0 ? format.averageBitrate : format.peakBitrate;
                data.put("mimeType", format.sampleMimeType);
                data.put("bitrate", bitrate > 0 ? bitrate : 0);
                data.put("sampleRate", format.sampleRate > 0 ? format.sampleRate : 0);
                data.put("channels", format.channelCount > 0 ? format.channelCount : 0);
            }
            call.resolve(data);
        });
    }

    // Best-effort real-tag correction for native auto-advance/Next/Previous --
    // never delays the play() call above, which has already started by the
    // time this even begins. Closes the one case player.js's own
    // readId3Tags()-based correction can't reach: a track native loaded
    // entirely on its own while the WebView was frozen the whole time (see
    // NativeId3Reader's own comment).
    private void refreshRealTagsAsync(NativeQueueManager.TrackDescriptor track, String url) {
        NativeId3Reader.readTagsAsync(url, (tags) -> {
            if (tags == null) return;
            String title = tags.title != null && !tags.title.isEmpty() ? tags.title : null;
            String artist = tags.artist != null && !tags.artist.isEmpty() ? tags.artist : null;
            if (title == null && artist == null) return;
            String finalTitle = title != null ? title : track.name;
            String finalArtist = artist != null ? artist : track.artist;
            // Persisted into the queue (not just ExoPlayer's own in-memory
            // metadata below) via updateMetadata() -- never setQueue(), which
            // also replaces `position` (see its own comment) -- so the
            // correction survives a repeat/shuffle revisit even if the
            // WebView stays frozen for this track's entire time playing and
            // never gets a chance to run its own equivalent correction.
            NativeQueueManager.getInstance(getContext()).updateMetadata(track.id, finalTitle, finalArtist);
            main.post(() -> {
                ExoPlayer player = currentPlayer();
                if (player == null) return;
                MediaItem current = player.getCurrentMediaItem();
                // Only this exact track/URL is still what's loaded -- a fast
                // skip away while this was in flight must not stomp whatever
                // is actually playing now.
                if (current == null || current.localConfiguration == null || !url.equals(current.localConfiguration.uri.toString())) return;
                // buildUpon(), not a fresh Builder: keeps the cover picture
                // (see fetchArtworkAsync) if it already arrived.
                MediaMetadata updated = current.mediaMetadata.buildUpon()
                        .setTitle(finalTitle)
                        .setArtist(finalArtist)
                        .setAlbumTitle(tags.album)
                        .build();
                // Same URI as `current` -- Media3 updates the session/
                // notification metadata without interrupting playback.
                player.replaceMediaItem(player.getCurrentMediaItemIndex(), current.buildUpon().setMediaMetadata(updated).build());
            });
        });
    }

    // Native rotated the refresh token on its own (a Graph call while the
    // WebView was frozen needed a refresh) -- keeps JS's own localStorage
    // copy in sync. See auth.js's "nativeAuthTokensUpdated" listener.
    void notifyAuthTokensUpdated(String accessToken, String refreshToken, long expiresAt) {
        JSObject data = new JSObject();
        data.put("accessToken", accessToken);
        data.put("refreshToken", refreshToken);
        data.put("expiresAt", (double) expiresAt);
        notifyListeners("nativeAuthTokensUpdated", data);
    }

    // Native gave up on the tokens entirely (Microsoft rejected a refresh --
    // see NativeAuthClient.TokenRejectedException). Without this, JS's own
    // localStorage cache kept trusting its copy until its own locally-cached
    // expiresAt elapsed (up to ~55 minutes), even though native had already
    // discarded the same tokens and would reject any further use of them.
    void notifyAuthTokensCleared() {
        notifyListeners("nativeAuthTokensCleared", new JSObject());
    }

    @PluginMethod
    public void load(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("No url given");
            return;
        }
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        String album = call.getString("album", "");
        String itemId = call.getString("itemId", "");
        long resumePositionMs = Math.round(call.getDouble("resumePositionMs", 0.0));

        // A new load is always something the user/app wants playing now --
        // clears any earlier deliberate pause so a later Bluetooth reconnect
        // isn't still held back by it (see PlaybackService.userRequestedPause).
        PlaybackService existing = PlaybackService.getInstance();
        if (existing != null) existing.setUserRequestedPause(false);

        Intent intent = new Intent(getContext(), PlaybackService.class);
        ContextCompat.startForegroundService(getContext(), intent);

        withPlayerReady(
                40, // ~2s worst case
                () -> main.post(() -> {
                    ExoPlayer player = currentPlayer();
                    if (player == null) {
                        call.reject("Playback service not available");
                        return;
                    }
                    attachListenerIfNeeded(player);
                    rejectPendingStart("Superseded by a newer load/play call");
                    pendingStartCall = call;
                    // This URL always came from JS's own (already-verified)
                    // resolve, never the native prefetch cache -- see
                    // currentLoadUsedUnverifiedPrefetch's comment. A failure
                    // here goes through JS's own existing reconnect/retry
                    // path, not the native drop-and-continue one.
                    currentLoadUsedUnverifiedPrefetch = false;
                    loadGeneration.incrementAndGet(); // a skip still waiting for signal is off
                    NativeGraphClient.wakeRetries();
                    MediaMetadata metadata = new MediaMetadata.Builder()
                            .setTitle(title)
                            .setArtist(artist)
                            .setAlbumTitle(album)
                            .build();
                    MediaItem.Builder itemBuilder = new MediaItem.Builder().setUri(url).setMediaId(itemId).setMediaMetadata(metadata);
                    if (!itemId.isEmpty()) itemBuilder.setCustomCacheKey(itemId); // see AudioCache
                    MediaItem item = itemBuilder.build();
                    CoverStore.setPlaying(itemId, url);
                    player.setMediaItem(item, resumePositionMs);
                    player.prepare();
                    player.play();
                    prefetchNext();
                    schedulePrecache();
                    fetchArtworkAsync(itemId);
                }),
                () -> call.reject("Playback service didn't start in time")
        );
    }

    @PluginMethod
    public void play(PluginCall call) {
        PlaybackService service = PlaybackService.getInstance();
        if (service != null) service.setUserRequestedPause(false);
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player == null) {
                call.reject("Playback service not available");
                return;
            }
            if (player.isPlaying()) {
                call.resolve();
                return;
            }
            rejectPendingStart("Superseded by a newer load/play call");
            pendingStartCall = call;
            // Stopped by a lost connection (and paused while waiting for it):
            // load again, or play() would do nothing.
            if (player.getPlaybackState() == Player.STATE_IDLE && player.getCurrentMediaItem() != null) player.prepare();
            player.play();
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        // A real user/app pause -- see PlaybackService.userRequestedPause's
        // own comment for why this has to be tracked separately from
        // ExoPlayer's own noisy-triggered pause.
        PlaybackService service = PlaybackService.getInstance();
        if (service != null) service.setUserRequestedPause(true);
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player != null) player.pause();
            if (waitingSkip != null) NativeGraphClient.wakeRetries(); // it notices the pause and gives up
            // playWhenReady=false means onIsPlayingChanged(true) will never
            // fire for whatever load()/play() call is still waiting -- left
            // unresolved otherwise, confirmed on-device to hang forever
            // (e.g. resetPlayer() pausing while a track is still buffering).
            rejectPendingStart("Paused before playback started");
        });
        call.resolve();
    }

    // Used by resetPlayer() (sign-out) to fully let go of whatever's loaded,
    // rather than leaving the previous (possibly now signed-out) account's
    // track sitting paused in the foreground notification/lock-screen
    // session indefinitely.
    @PluginMethod
    public void stop(PluginCall call) {
        PlaybackService stoppedService = PlaybackService.getInstance();
        if (stoppedService != null) stoppedService.setUserRequestedPause(true);
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            loadGeneration.incrementAndGet();
            NativeGraphClient.wakeRetries();
            if (player != null) {
                player.stop();
                player.clearMediaItems();
            }
            rejectPendingStart("Stopped");
        });
        call.resolve();
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        double positionMs = call.getDouble("positionMs", 0.0);
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player != null) player.seekTo(Math.round(positionMs));
        });
        call.resolve();
    }

    // In-app Next/Previous taps reach the exact same code (requestNext()/
    // requestPrevious()) hardware/notification presses do via
    // QueueAwarePlayer -- see this class's own comment on why.
    @PluginMethod
    public void next(PluginCall call) {
        requestNext();
        call.resolve();
    }

    @PluginMethod
    public void previous(PluginCall call) {
        requestPrevious();
        call.resolve();
    }

    // Pushed by js/player/nativeQueueSync.js on every queue mutation
    // (setQueue/addToQueue/toggleShuffle/playIndex/setUpcomingOrder) --
    // `tracks` is already the flattened play order, never raw shuffle state.
    @PluginMethod
    public void setQueue(PluginCall call) {
        JSArray tracksArray = call.getArray("tracks");
        int position = (int) Math.round(call.getDouble("position", -1.0));
        String repeatMode = call.getString("repeatMode", "off");
        List<NativeQueueManager.TrackDescriptor> tracks = new ArrayList<>();
        if (tracksArray != null) {
            try {
                for (int i = 0; i < tracksArray.length(); i++) {
                    JSONObject t = tracksArray.getJSONObject(i);
                    tracks.add(new NativeQueueManager.TrackDescriptor(
                            t.getString("id"),
                            t.optString("name", ""),
                            t.optString("artist", "")
                    ));
                }
            } catch (JSONException e) {
                call.reject("Invalid tracks array", e);
                return;
            }
        }
        NativeQueueManager.getInstance(getContext()).setQueue(tracks, position, repeatMode);
        call.resolve();
    }

    // The ONLY path a real-tag correction should use to reach native's queue
    // -- see NativeQueueManager.updateMetadata()'s own comment for why
    // setQueue() (which also replaces `position`) isn't safe for this.
    @PluginMethod
    public void updateQueueItemMetadata(PluginCall call) {
        String itemId = call.getString("itemId");
        String name = call.getString("name", "");
        String artist = call.getString("artist", "");
        if (itemId == null) {
            call.reject("itemId is required");
            return;
        }
        NativeQueueManager.getInstance(getContext()).updateMetadata(itemId, name, artist);
        call.resolve();
    }

    @PluginMethod
    public void setRepeatMode(PluginCall call) {
        NativeQueueManager.getInstance(getContext()).setRepeatMode(call.getString("repeatMode", "off"));
        call.resolve();
    }

    // Pushed by js/data/auth.js at sign-in, after a JS-side refresh, and once
    // at startup -- see NativeAuthClient's javadoc-style comment.
    @PluginMethod
    public void setAuthTokens(PluginCall call) {
        String accessToken = call.getString("accessToken");
        String refreshToken = call.getString("refreshToken");
        // optDouble, not call.getDouble(): Capacitor's getDouble() only accepts
        // Double/Float/Integer and silently returns the default for a Long --
        // which is what a millisecond timestamp arrives as. Confirmed on-device
        // (native_auth.xml held expiresAt=0 right after a fresh sign-in): every
        // token JS handed over was stored as already expired, forcing a refresh
        // against Microsoft on the very next use, i.e. on every app launch.
        long expiresAt = Math.round(call.getData().optDouble("expiresAt", 0.0));
        NativeAuthClient.getInstance(getContext()).setTokens(accessToken, refreshToken, expiresAt);
        call.resolve();
    }

    // Equalizer settings (see NativeEqualizer / EqualizerAudioProcessor).
    @PluginMethod
    public void getEqualizer(PluginCall call) {
        call.resolve(NativeEqualizer.getState(getContext()));
    }

    @PluginMethod
    public void setEqualizerEnabled(PluginCall call) {
        NativeEqualizer.setEnabled(getContext(), Boolean.TRUE.equals(call.getBoolean("enabled", false)));
        call.resolve();
    }

    @PluginMethod
    public void setEqualizerBand(PluginCall call) {
        NativeEqualizer.setBandLevel(getContext(), call.getInt("band", -1), call.getInt("level", 0));
        call.resolve();
    }

    @PluginMethod
    public void setEqualizerPreset(PluginCall call) {
        NativeEqualizer.setPreset(getContext(), call.getInt("preset", -1));
        call.resolve(NativeEqualizer.getState(getContext()));
    }

    // Lets auth.js leave native's own tokens alone at startup when it already
    // has some -- native's copy is the newer one whenever they differ.
    @PluginMethod
    public void hasAuthTokens(PluginCall call) {
        JSObject data = new JSObject();
        data.put("value", NativeAuthClient.getInstance(getContext()).hasTokens());
        call.resolve(data);
    }

    @PluginMethod
    public void clearAuthTokens(PluginCall call) {
        NativeAuthClient.getInstance(getContext()).clearTokens();
        call.resolve();
    }

    // The ONLY path JS uses to get/refresh an access token on native (see
    // js/data/auth.js's nativeGetAccessToken()) -- JS used to run its own
    // separate refresh-token POST here too, and that second, uncoordinated
    // copy racing this class's own is what got this account's login flagged
    // by Microsoft as a "client request loop" (AADSTS50196), confirmed
    // on-device. Blocking network call -- safe here since @PluginMethod calls
    // already run on Capacitor's own plugin thread, not main (same as
    // getState() below).
    @PluginMethod
    public void getAccessToken(PluginCall call) {
        try {
            boolean force = call.getBoolean("force", false);
            String[] snapshot = NativeAuthClient.getInstance(getContext()).getTokenSnapshot(force);
            JSObject data = new JSObject();
            data.put("accessToken", snapshot[0]);
            data.put("refreshToken", snapshot[1]);
            data.put("expiresAt", Double.parseDouble(snapshot[2]));
            call.resolve(data);
        } catch (NativeAuthClient.TokenRejectedException e) {
            // The code is what auth.js acts on: only TOKEN_DEAD (Microsoft
            // rejected the sign-in for good) or NO_TOKENS (native has none)
            // may end the session there. Anything else -- including the
            // generic rejection below for a plain network failure -- must
            // leave the user signed in.
            String code = e.tokenDead ? "TOKEN_DEAD" : !NativeAuthClient.getInstance(getContext()).hasTokens() ? "NO_TOKENS" : "TEMPORARY";
            call.reject(e.getMessage(), code, e);
        } catch (Exception e) {
            call.reject(e.getMessage(), "TEMPORARY", e);
        }
    }

    // Updates the currently-loaded item's metadata (title/artist/album) once
    // the real ID3 tags resolve, without restarting playback or losing
    // position -- ExoPlayer's replaceMediaItem() is specifically designed to
    // preserve both across a metadata-only change. See player.js's
    // updateMediaSessionMetadata()/the id3Promise .then() block, which call
    // this the same way they already call the (now-redundant but harmless)
    // old native plugin's setMetadata().
    @PluginMethod
    public void setMetadata(PluginCall call) {
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        String album = call.getString("album", "");
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            if (player == null || player.getCurrentMediaItem() == null) {
                call.resolve();
                return;
            }
            MediaItem current = player.getCurrentMediaItem();
            // buildUpon() keeps the cover picture (see fetchArtworkAsync).
            MediaMetadata metadata = current.mediaMetadata.buildUpon()
                    .setTitle(title)
                    .setArtist(artist)
                    .setAlbumTitle(album)
                    .build();
            MediaItem updated = current.buildUpon().setMediaMetadata(metadata).build();
            player.replaceMediaItem(player.getCurrentMediaItemIndex(), updated);
            call.resolve();
        });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        // ExoPlayer enforces same-thread access (it was built on the main
        // thread in PlaybackService.onCreate()) -- @PluginMethod calls run on
        // Capacitor's own "CapacitorPlugins" thread, not main, so every read
        // has to hop over via main.post() same as the write methods above.
        // Confirmed on-device: calling player.isPlaying() directly from here
        // crashed the app outright (IllegalStateException, wrong thread).
        main.post(() -> {
            ExoPlayer player = currentPlayer();
            JSObject data = new JSObject();
            data.put("playing", player != null && player.isPlaying());
            data.put("positionMs", player != null ? player.getCurrentPosition() : 0);
            data.put("durationMs", player != null ? player.getDuration() : 0);
            NativeQueueManager qm = NativeQueueManager.getInstance(getContext());
            NativeQueueManager.TrackDescriptor track = qm.getCurrentTrack();
            data.put("queuePosition", qm.getPosition());
            if (track != null) data.put("itemId", track.id);
            // Lets js/player/nativeQueueSync.js's reconcile() (called when the
            // WebView wakes up after being frozen while backgrounded -- the
            // same case Next/Previous/auto-advance already run natively for)
            // re-fetch the real ID3 title/artist, the same way a live
            // trackChanged event already does. Without this, reconcile() had
            // no URL to read tags from and could only ever show the filename
            // guess for whatever native had already moved on to while the
            // WebView was asleep -- confirmed as a real gap, not theoretical.
            MediaItem currentItem = player != null ? player.getCurrentMediaItem() : null;
            if (currentItem != null && currentItem.localConfiguration != null) {
                data.put("url", currentItem.localConfiguration.uri.toString());
            }
            call.resolve(data);
        });
    }
}
