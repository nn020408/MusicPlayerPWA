package com.nikko.musicplayerpwa;

import android.content.Context;
import android.util.Log;

import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.ContentMetadata;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;

import java.io.File;

// Songs on the phone's storage, so a dead zone on the road doesn't stop the
// music: whatever the player streams is kept here as it plays, and
// NativePlayerPlugin.schedulePrecache() downloads the next songs into it ahead
// of time. Keyed by the OneDrive item id (MediaItem.setCustomCacheKey), not
// the download URL, which changes every time it's asked for.
//
// Capped at MAX_BYTES; the least recently played songs are dropped first.
// Lives in the app's cache folder, which Android may also clear when storage
// runs low. If the cache can't be opened at all, the player simply streams
// the way it always did (dataSourceFactory() returns null).
final class AudioCache {
    private static final String TAG = "AudioCache";
    static final long MAX_BYTES = 300L * 1024 * 1024;

    private static SimpleCache cache;
    private static CacheDataSource.Factory factory;
    private static boolean failed;

    private AudioCache() {}

    private static synchronized SimpleCache cache(Context context) {
        if (cache == null && !failed) {
            try {
                Context app = context.getApplicationContext();
                cache = new SimpleCache(
                        new File(app.getCacheDir(), "audio"),
                        new LeastRecentlyUsedCacheEvictor(MAX_BYTES),
                        new StandaloneDatabaseProvider(app));
            } catch (Exception e) {
                failed = true;
                Log.w(TAG, "Audio cache unavailable; streaming without it", e);
            }
        }
        return cache;
    }

    // Reads from storage when the song is there, from OneDrive otherwise
    // (keeping what it downloads). Same network source the player used before.
    static synchronized CacheDataSource.Factory dataSourceFactory(Context context) {
        if (factory == null) {
            SimpleCache c = cache(context);
            if (c == null) return null;
            factory = new CacheDataSource.Factory()
                    .setCache(c)
                    .setUpstreamDataSourceFactory(new DefaultDataSource.Factory(context.getApplicationContext()))
                    .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
        }
        return factory;
    }

    // For peeking into a song (its cover): uses what's stored, never adds to
    // it, so it can't hold a spot the player wants to write. null if no cache.
    static synchronized CacheDataSource.Factory readOnlyDataSourceFactory(Context context) {
        SimpleCache c = cache(context);
        if (c == null) return null;
        return new CacheDataSource.Factory()
                .setCache(c)
                .setCacheWriteDataSinkFactory(null)
                .setUpstreamDataSourceFactory(new DefaultDataSource.Factory(context.getApplicationContext()))
                .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
    }

    // The song's size in bytes, or 0 if it isn't known yet.
    static long sizeOf(Context context, String itemId) {
        SimpleCache c = cache(context);
        if (c == null || itemId == null || itemId.isEmpty()) return 0;
        return Math.max(0, ContentMetadata.getContentLength(c.getContentMetadata(itemId)));
    }

    // The whole song is on the phone (it can play with no signal at all).
    static boolean isFullyCached(Context context, String itemId) {
        SimpleCache c = cache(context);
        if (c == null || itemId == null || itemId.isEmpty()) return false;
        try {
            long length = ContentMetadata.getContentLength(c.getContentMetadata(itemId));
            return length > 0 && c.isCached(itemId, 0, length);
        } catch (Exception e) {
            return false;
        }
    }
}
