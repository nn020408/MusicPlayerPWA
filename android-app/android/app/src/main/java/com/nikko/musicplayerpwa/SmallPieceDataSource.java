package com.nikko.musicplayerpwa;

import android.net.Uri;

import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.datasource.HttpUtil;
import androidx.media3.datasource.TransferListener;

import java.io.EOFException;
import java.io.IOException;
import java.util.List;
import java.util.Map;

// Reads a file from the network in small pieces (growing while more is needed)
// instead of opening all of it. For CoverCollector, which only wants the start
// of a song: an open-ended request keeps pouring data in until it's cut off,
// measured at about 1.5 MB per song for a cover of 50 KB. A piece that was read
// to its end also leaves the connection open for the next one.
final class SmallPieceDataSource implements DataSource {
    private static final long FIRST_PIECE = 128 * 1024;
    private static final long MAX_PIECE = 1024 * 1024;

    private final DefaultHttpDataSource http = new DefaultHttpDataSource.Factory().createDataSource();
    private DataSpec spec;
    private long position;
    private long end;
    private long piece;
    private long pieceLeft;
    private boolean plain; // the server doesn't do pieces: read as usual

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        spec = dataSpec;
        position = dataSpec.position;
        piece = FIRST_PIECE;
        plain = false;
        end = dataSpec.length == C.LENGTH_UNSET ? Long.MAX_VALUE : position + dataSpec.length;
        openPiece();
        long size = fileSize();
        if (size == C.LENGTH_UNSET) {
            http.close();
            plain = true;
            return http.open(dataSpec);
        }
        end = Math.min(end, size);
        pieceLeft = Math.min(pieceLeft, end - position);
        return Math.max(0, end - position);
    }

    private void openPiece() throws IOException {
        pieceLeft = Math.min(piece, end - position);
        http.open(spec.buildUpon().setPosition(position).setLength(pieceLeft).build());
        piece = Math.min(MAX_PIECE, piece * 2);
    }

    private long fileSize() {
        for (Map.Entry<String, List<String>> header : http.getResponseHeaders().entrySet()) {
            if ("Content-Range".equalsIgnoreCase(header.getKey()) && !header.getValue().isEmpty()) {
                return HttpUtil.getDocumentSize(header.getValue().get(0));
            }
        }
        return C.LENGTH_UNSET;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (plain) return http.read(buffer, offset, length);
        if (length == 0) return 0;
        if (position >= end) return C.RESULT_END_OF_INPUT;
        if (pieceLeft <= 0) {
            http.close();
            openPiece();
        }
        int n = http.read(buffer, offset, (int) Math.min(length, pieceLeft));
        if (n == C.RESULT_END_OF_INPUT) {
            throw new HttpDataSource.HttpDataSourceException(new EOFException(), spec,
                    androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, HttpDataSource.HttpDataSourceException.TYPE_READ);
        }
        position += n;
        pieceLeft -= n;
        return n;
    }

    @Override
    public void close() throws IOException {
        http.close();
    }

    @Override
    public Uri getUri() {
        return http.getUri();
    }

    @Override
    public Map<String, List<String>> getResponseHeaders() {
        return http.getResponseHeaders();
    }

    @Override
    public void addTransferListener(TransferListener listener) {
        http.addTransferListener(listener);
    }
}
