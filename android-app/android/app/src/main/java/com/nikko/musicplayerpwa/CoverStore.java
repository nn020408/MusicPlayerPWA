package com.nikko.musicplayerpwa;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Log;

import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Metadata;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.exoplayer.MetadataRetriever;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.TrackGroupArray;
import androidx.media3.extractor.metadata.flac.PictureFrame;
import androidx.media3.extractor.metadata.id3.ApicFrame;

import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.SettableFuture;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

// Every song's cover, kept on the phone for good once it's been found, so it
// shows instantly from then on (with no signal too).
//
// Where a cover comes from, in order:
//   1. this store
//   2. the picture inside the song file. For the song that's playing, the
//      player has already read it (offerFromPlayer), so it costs nothing; for
//      others only the start of the file is read, or nothing at all when the
//      song is already in AudioCache.
//   3. OneDrive's thumbnail, only when the file couldn't be read. OneDrive
//      lists one for nearly every song but often can't actually produce it.
// A song with no picture inside gets an online cover from the app, which is
// handed back here to be kept as well (NativePlayerPlugin.setArtwork).
//
// Everything blocking here runs on a background thread, never main.
final class CoverStore {
    private static final String TAG = "CoverStore";
    private static final int MAX_SIDE = 800;
    private static final int JPEG_QUALITY = 88;
    static final long MAX_TOTAL_BYTES = 1024L * 1024 * 1024; // roughly 20,000 covers; the longest unused go first
    private static final int MAX_PICTURE_BYTES = 16 * 1024 * 1024;
    private static final long PLAYER_WAIT_MS = 8000;
    private static final long READ_TIMEOUT_MS = 12000;

    static final class Result {
        final byte[] bytes; // JPEG, or null
        final boolean none; // the file was read and really has no picture

        Result(byte[] bytes, boolean none) {
            this.bytes = bytes;
            this.none = none;
        }
    }

    private static final byte[] NO_PICTURE = new byte[0];
    // One lookup at a time per song: the notification, the app and the color
    // sample all ask at once, and the later ones then find it in the store.
    private static final Map<String, Object> locks = new ConcurrentHashMap<>();
    private static final Set<String> withoutPicture = java.util.Collections.newSetFromMap(new ConcurrentHashMap<>());
    private static boolean trimmed;

    private static volatile String playingId = "";
    private static volatile String playingUrl;
    private static volatile SettableFuture<byte[]> playingPicture = SettableFuture.create();

    private CoverStore() {}

    // ---------- The song being played ----------

    static void setPlaying(String itemId, String url) {
        SettableFuture<byte[]> previous = playingPicture;
        playingPicture = SettableFuture.create();
        playingUrl = url;
        playingId = itemId == null ? "" : itemId;
        previous.cancel(false); // skipped on: whoever waited for the old song stops waiting
    }

    // The player has read the song's header: its picture, if any, comes free.
    static void offerFromPlayer(String itemId, androidx.media3.common.Tracks tracks) {
        if (itemId == null || !itemId.equals(playingId) || tracks.isEmpty()) return;
        byte[] picture = null;
        for (androidx.media3.common.Tracks.Group group : tracks.getGroups()) {
            for (int i = 0; i < group.length && picture == null; i++) picture = pictureIn(group.getTrackFormat(i));
        }
        playingPicture.set(picture != null ? picture : NO_PICTURE);
    }

    // ---------- The files ----------

    static File folder(Context context) {
        return new File(context.getFilesDir(), "covers");
    }

    static String fileName(String itemId) {
        return itemId.replaceAll("[^A-Za-z0-9]", "_") + ".jpg";
    }

    static File fileFor(Context context, String itemId) {
        return new File(folder(context), fileName(itemId));
    }

    static boolean has(Context context, String itemId) {
        return fileFor(context, itemId).length() > 0;
    }

    static byte[] stored(Context context, String itemId) {
        File file = fileFor(context, itemId);
        if (file.length() <= 0) return null;
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream((int) file.length());
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            file.setLastModified(System.currentTimeMillis()); // "last used", for trim()
            return out.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    // Shrinks a picture to at most MAX_SIDE and keeps it. Returns the JPEG
    // (also when it couldn't be written), or null if it isn't a usable picture.
    static byte[] save(Context context, String itemId, byte[] picture) {
        byte[] jpeg = toJpeg(picture);
        if (jpeg == null) return null;
        File file = fileFor(context, itemId);
        File dir = file.getParentFile();
        File temp = null;
        try {
            if (dir != null) dir.mkdirs();
            temp = File.createTempFile("cover", ".tmp", dir);
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(jpeg);
            }
            if (!temp.renameTo(file)) throw new IOException("rename failed");
        } catch (IOException e) {
            Log.w(TAG, "Couldn't keep the cover of " + itemId, e);
            if (temp != null) temp.delete();
        }
        trimOnce(dir);
        return jpeg;
    }

    // The song changed in OneDrive, so its cover may have too.
    static void forget(Context context, String itemId) {
        withoutPicture.remove(itemId);
        fileFor(context, itemId).delete();
    }

    private static byte[] toJpeg(byte[] picture) {
        if (picture == null || picture.length == 0 || picture.length > MAX_PICTURE_BYTES) return null;
        try {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(picture, 0, picture.length, opts);
            int side = Math.max(opts.outWidth, opts.outHeight);
            if (side <= 0) return null;
            opts.inJustDecodeBounds = false;
            opts.inSampleSize = 1;
            while (side / (opts.inSampleSize * 2) >= MAX_SIDE) opts.inSampleSize *= 2;
            Bitmap bitmap = BitmapFactory.decodeByteArray(picture, 0, picture.length, opts);
            if (bitmap == null) return null;
            float scale = Math.min(1f, (float) MAX_SIDE / Math.max(bitmap.getWidth(), bitmap.getHeight()));
            Bitmap sized = scale < 1f
                    ? Bitmap.createScaledBitmap(bitmap, Math.max(1, Math.round(bitmap.getWidth() * scale)), Math.max(1, Math.round(bitmap.getHeight() * scale)), true)
                    : bitmap;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            sized.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out);
            if (sized != bitmap) sized.recycle();
            bitmap.recycle();
            return out.toByteArray();
        } catch (OutOfMemoryError | RuntimeException e) {
            Log.w(TAG, "Unusable cover picture", e);
            return null;
        }
    }

    // Once per app start, when a new cover is kept: drop the longest unused
    // covers if the store has grown past its limit.
    private static synchronized void trimOnce(File dir) {
        if (trimmed || dir == null) return;
        trimmed = true;
        File[] files = dir.listFiles();
        if (files == null) return;
        long total = 0;
        for (File f : files) total += f.length();
        if (total <= MAX_TOTAL_BYTES) return;
        long[] used = new long[files.length];
        Integer[] order = new Integer[files.length];
        for (int i = 0; i < files.length; i++) {
            used[i] = files[i].lastModified();
            order[i] = i;
        }
        Arrays.sort(order, (a, b) -> Long.compare(used[a], used[b]));
        for (int i : order) {
            if (total <= MAX_TOTAL_BYTES * 9 / 10) return;
            long size = files[i].length();
            if (files[i].delete()) total -= size;
        }
    }

    // ---------- Finding a cover ----------

    // Blocking. `url`: the song's download link if the caller already has one.
    static Result find(Context context, String itemId, String url) {
        Object lock = new Object();
        Object existing = locks.putIfAbsent(itemId, lock);
        synchronized (existing != null ? existing : lock) {
            byte[] bytes = stored(context, itemId);
            if (bytes != null) return new Result(bytes, false);
            if (withoutPicture.contains(itemId)) return new Result(null, true);
            byte[] picture = null;
            boolean wasPlaying = itemId.equals(playingId);
            try {
                if (wasPlaying) {
                    picture = waitForPlayer();
                    if (!itemId.equals(playingId)) return new Result(null, false); // skipped on
                    if (url == null) url = playingUrl;
                }
                if (picture == null) picture = readFromFile(context, itemId, url, new DefaultDataSource.Factory(context.getApplicationContext()));
            } catch (Exception e) {
                Log.w(TAG, "Couldn't read the cover inside " + itemId, e);
            }
            if (picture != null && picture.length > 0) bytes = save(context, itemId, picture);
            if (bytes != null) return new Result(bytes, false);
            if (picture != null) { // read fine: no picture, or not a usable one
                withoutPicture.add(itemId);
                return new Result(null, true);
            }
            try {
                return new Result(save(context, itemId, NativeGraphClient.downloadThumbnail(context, itemId)), false);
            } catch (Exception e) {
                return new Result(null, false); // probably no signal: asked again next time
            }
        }
    }

    enum Found { COVER, NO_PICTURE, UNREADABLE }

    // For CoverCollector, going through songs nobody is playing. Unlike find(),
    // it tells trouble with the connection or OneDrive (throws) from a song
    // that just can't be read (UNREADABLE).
    static Found collect(Context context, String itemId) throws IOException {
        String url = AudioCache.isFullyCached(context, itemId) ? null : NativeGraphClient.resolveDownloadUrlOnce(context, itemId);
        Object lock = new Object();
        Object existing = locks.putIfAbsent(itemId, lock);
        synchronized (existing != null ? existing : lock) {
            if (has(context, itemId)) return Found.COVER;
            try {
                byte[] picture = readFromFile(context, itemId, url, SmallPieceDataSource::new);
                return picture.length > 0 && save(context, itemId, picture) != null ? Found.COVER : Found.NO_PICTURE;
            } catch (Exception e) {
                if (isConnectionTrouble(e)) throw new IOException("Reading the file failed", e);
                Log.w(TAG, "Couldn't read the cover inside " + itemId + ": " + e);
            }
            return save(context, itemId, NativeGraphClient.downloadThumbnail(context, itemId)) != null ? Found.COVER : Found.UNREADABLE;
        }
    }

    private static boolean isConnectionTrouble(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof TimeoutException || t instanceof androidx.media3.datasource.HttpDataSource.HttpDataSourceException) return true;
        }
        return false;
    }

    private static byte[] waitForPlayer() throws Exception {
        try {
            return playingPicture.get(PLAYER_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException | java.util.concurrent.CancellationException e) {
            return null;
        }
    }

    // The picture in the song's header (NO_PICTURE if it has none), using the
    // player's own file readers. Reads what AudioCache already has from there,
    // and never writes to it, so it can't get in the way of the player.
    private static byte[] readFromFile(Context context, String itemId, String url, DataSource.Factory network) throws Exception {
        if (url == null) {
            url = AudioCache.isFullyCached(context, itemId)
                    ? "https://localhost/" // never contacted: the whole song is on the phone
                    : NativeGraphClient.resolveDownloadUrlOnce(context, itemId);
        }
        DataSource.Factory source = AudioCache.readOnlyDataSourceFactory(context, network);
        if (source == null) source = network;
        MediaItem item = new MediaItem.Builder().setUri(url).setCustomCacheKey(itemId).build();
        ListenableFuture<TrackGroupArray> reading = MetadataRetriever.retrieveMetadata(new DefaultMediaSourceFactory(source), item);
        TrackGroupArray groups;
        try {
            groups = reading.get(READ_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } finally {
            reading.cancel(true);
        }
        if (groups.length == 0) throw new IOException("No tracks found");
        for (int g = 0; g < groups.length; g++) {
            for (int i = 0; i < groups.get(g).length; i++) {
                byte[] picture = pictureIn(groups.get(g).getFormat(i));
                if (picture != null) return picture;
            }
        }
        return NO_PICTURE;
    }

    // The front cover if it's marked as such, else the first picture there is.
    private static byte[] pictureIn(Format format) {
        Metadata metadata = format.metadata;
        if (metadata == null) return null;
        byte[] first = null;
        for (int i = 0; i < metadata.length(); i++) {
            Metadata.Entry entry = metadata.get(i);
            byte[] data = null;
            int type = 0;
            if (entry instanceof ApicFrame) {
                data = ((ApicFrame) entry).pictureData;
                type = ((ApicFrame) entry).pictureType;
            } else if (entry instanceof PictureFrame) {
                data = ((PictureFrame) entry).pictureData;
                type = ((PictureFrame) entry).pictureType;
            }
            if (data == null || data.length == 0) continue;
            if (type == 3) return data;
            if (first == null) first = data;
        }
        return first;
    }
}
