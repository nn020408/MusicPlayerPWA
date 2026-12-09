package com.nikko.musicplayerpwa;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

// Mirrors js/data/graph.js's refreshDownloadUrl(): same endpoint, same "no
// $select" rule (selecting fields unreliably drops
// @microsoft.graph.downloadUrl on personal OneDrive accounts), same retry
// profile (retryWithBackoff: 8 attempts, exponential, 30s cap, 404
// excluded). Needed so Next/Previous/auto-advance can resolve a fresh
// streaming URL without the WebView/JS being awake at all.
class NativeGraphClient {
    private static final String GRAPH_ROOT = "https://graph.microsoft.com/v1.0";

    // Mirrors Graph returning 404 for a deleted/moved OneDrive item -- callers
    // drop that track from the queue rather than retrying it indefinitely.
    static class ItemGoneException extends IOException {
        ItemGoneException(String message) {
            super(message);
        }
    }

    // Asked around every wait between tries. Return false to give up (the skip
    // was cancelled).
    interface RetryGate {
        boolean keepTrying();
    }

    private static final Object retryWait = new Object();

    // Signal is back, or a waiting skip was cancelled: don't sit out the rest
    // of the pause before the next try.
    static void wakeRetries() {
        synchronized (retryWait) {
            retryWait.notifyAll();
        }
    }

    private static boolean isOffline(Context context) {
        android.net.ConnectivityManager cm = (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        android.net.NetworkInfo info = cm != null ? cm.getActiveNetworkInfo() : null;
        return cm != null && (info == null || !info.isConnected());
    }

    static String resolveDownloadUrl(Context context, String itemId, RetryGate gate) throws IOException {
        int maxAttempts = 8;
        long delay = 2000;
        final long maxDelay = 30000;
        IOException lastError = null;
        for (int attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                return resolveOnce(context, itemId);
            } catch (ItemGoneException e) {
                throw e; // not retryable, same as graph.js's shouldRetry
            } catch (NativeAuthClient.TokenRejectedException e) {
                // Not retryable, whether the token is dead (already cleared by
                // NativeAuthClient) or Microsoft only refused for now (kept,
                // behind a cooldown): a retry here would just send the identical
                // rejected request again -- precisely the pattern that got
                // this flagged as a "client request loop" by Microsoft's own
                // server (AADSTS50196) and made WORSE by retrying. Fail
                // immediately so JS's own nativeGetAccessToken() (which
                // already does this correctly -- clears its token and asks
                // for sign-in) gets a chance to recover instead of this loop
                // burning through all 8 attempts first.
                throw e;
            } catch (IOException e) {
                lastError = e;
                if (!gate.keepTrying()) throw e;
                // With no connection at all, waiting doesn't use up the tries:
                // the song is still wanted when the dead zone ends.
                // (Signal coming back wakes it at once; the first moments can
                // still fail, so the tries after that start close together.)
                boolean offline = isOffline(context);
                if (offline) {
                    attempt = -1;
                    delay = 500;
                } else if (attempt == maxAttempts - 1) break;
                try {
                    synchronized (retryWait) {
                        retryWait.wait(offline ? 10000 : delay);
                    }
                    if (!gate.keepTrying()) throw e;
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw e;
                }
                delay = Math.min(delay * 2, maxDelay);
            }
        }
        throw lastError != null ? lastError : new IOException("Couldn't resolve download URL");
    }

    // One try, no retries: for looking ahead in the background (the next
    // song's link, pre-loading), where waiting out a dead zone would only hold
    // things up -- it's simply tried again at the next song change.
    static String resolveDownloadUrlOnce(Context context, String itemId) throws IOException {
        return resolveOnce(context, itemId);
    }

    private static String resolveOnce(Context context, String itemId) throws IOException {
        String token = NativeAuthClient.getInstance(context).getAccessToken();
        HttpURLConnection conn = (HttpURLConnection) new URL(GRAPH_ROOT + "/me/drive/items/" + itemId).openConnection();
        try {
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
            int status = conn.getResponseCode();
            if (status == 404) throw new ItemGoneException("OneDrive item not found: " + itemId);
            String body = readAll(status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream());
            if (status < 200 || status >= 300) throw new IOException("Graph request failed: " + status);
            JSONObject json = new JSONObject(body);
            String url = json.optString("@microsoft.graph.downloadUrl", null);
            if (url == null) throw new IOException("OneDrive didn't provide a download link for this item");
            return url;
        } catch (JSONException e) {
            throw new IOException("Couldn't parse Graph response", e);
        } finally {
            conn.disconnect();
        }
    }

    // The song's cover as image bytes, for the notification / lock screen /
    // car display (see NativePlayerPlugin.fetchArtworkAsync). OneDrive builds
    // these from the file's embedded art. null when the song has none.
    // "large" because Android stretches it across the whole notification card.
    static byte[] downloadThumbnail(Context context, String itemId) throws IOException {
        String token = NativeAuthClient.getInstance(context).getAccessToken();
        HttpURLConnection conn = (HttpURLConnection) new URL(GRAPH_ROOT + "/me/drive/items/" + itemId + "/thumbnails").openConnection();
        String imageUrl;
        try {
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
            if (conn.getResponseCode() != 200) return null;
            JSONObject json = new JSONObject(readAll(conn.getInputStream()));
            JSONArray sets = json.optJSONArray("value");
            JSONObject set = sets != null && sets.length() > 0 ? sets.optJSONObject(0) : null;
            if (set == null) return null;
            JSONObject pick = set.optJSONObject("large");
            if (pick == null) pick = set.optJSONObject("medium");
            if (pick == null) return null;
            imageUrl = pick.optString("url", null);
        } catch (JSONException e) {
            return null;
        } finally {
            conn.disconnect();
        }
        if (imageUrl == null) return null;
        // A pre-signed link: no Authorization header (and sending one can be refused).
        HttpURLConnection img = (HttpURLConnection) new URL(imageUrl).openConnection();
        try {
            img.setConnectTimeout(15000);
            img.setReadTimeout(15000);
            if (img.getResponseCode() != 200) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            InputStream in = img.getInputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
                if (out.size() > 2_000_000) return null; // never hand Android an oversized picture
            }
            return out.toByteArray();
        } finally {
            img.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        return out.toString("UTF-8");
    }
}
