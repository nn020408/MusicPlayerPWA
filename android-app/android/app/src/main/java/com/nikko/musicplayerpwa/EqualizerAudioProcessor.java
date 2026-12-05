package com.nikko.musicplayerpwa;

import androidx.media3.common.C;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.audio.BaseAudioProcessor;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

// The equalizer itself: five peaking filters run inside ExoPlayer's own audio
// pipeline, before the sound is handed to Android. Replaces the phone's
// built-in android.media.audiofx.Equalizer, confirmed on-device (Galaxy A17,
// Bluetooth soundbar) to silence playback entirely on Bluetooth outputs while
// working on the speaker -- a device/vendor effect quirk the app can't fix.
// Running here means every output (speaker, Bluetooth, car) gets the same,
// already-processed sound and no vendor effect is involved at all.
final class EqualizerAudioProcessor extends BaseAudioProcessor {
    static final int[] BAND_FREQS_HZ = {60, 230, 910, 3600, 14000};
    private static final double Q = 0.9;

    // Written from the plugin thread, read on the audio thread: replaced as a
    // whole (never mutated in place) and picked up via the version counter.
    private volatile int[] levelsMb = new int[BAND_FREQS_HZ.length];
    private volatile boolean enabled = false;
    private volatile int version = 0;

    private int appliedVersion = -1;
    private int sampleRate;
    private int channels;
    private int encoding;
    private double preamp = 1.0;
    private boolean flat = true;
    // Per band: b0, b1, b2, a1, a2 (normalized RBJ biquad)
    private final double[][] coeffs = new double[BAND_FREQS_HZ.length][5];
    private boolean[] bandActive = new boolean[BAND_FREQS_HZ.length];
    // Per band, per channel: x1, x2, y1, y2
    private double[][][] state = new double[BAND_FREQS_HZ.length][0][4];

    void setSettings(boolean enabled, int[] levelsMb) {
        this.levelsMb = levelsMb.clone();
        this.enabled = enabled;
        version++;
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) throws UnhandledAudioFormatException {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT && inputAudioFormat.encoding != C.ENCODING_PCM_FLOAT) {
            throw new UnhandledAudioFormatException(inputAudioFormat);
        }
        return inputAudioFormat; // same format out: only the samples change
    }

    @Override
    protected void onFlush() {
        sampleRate = inputAudioFormat.sampleRate;
        channels = inputAudioFormat.channelCount;
        encoding = inputAudioFormat.encoding;
        state = new double[BAND_FREQS_HZ.length][channels][4];
        appliedVersion = -1; // recompute for this sample rate
    }

    @Override
    protected void onReset() {
        state = new double[BAND_FREQS_HZ.length][0][4];
        appliedVersion = -1;
    }

    private void updateCoefficients() {
        int v = version;
        int[] levels = levelsMb;
        boolean on = enabled;
        flat = true;
        int maxBoostMb = 0;
        for (int b = 0; b < BAND_FREQS_HZ.length; b++) {
            double gainDb = on ? levels[b] / 100.0 : 0;
            bandActive[b] = gainDb != 0 && BAND_FREQS_HZ[b] < sampleRate * 0.45;
            if (!bandActive[b]) continue;
            flat = false;
            maxBoostMb = Math.max(maxBoostMb, levels[b]);
            double a = Math.pow(10, gainDb / 40.0);
            double w0 = 2 * Math.PI * BAND_FREQS_HZ[b] / sampleRate;
            double alpha = Math.sin(w0) / (2 * Q);
            double cos = Math.cos(w0);
            double a0 = 1 + alpha / a;
            coeffs[b][0] = (1 + alpha * a) / a0;
            coeffs[b][1] = (-2 * cos) / a0;
            coeffs[b][2] = (1 - alpha * a) / a0;
            coeffs[b][3] = (-2 * cos) / a0;
            coeffs[b][4] = (1 - alpha / a) / a0;
        }
        // Headroom so large boosts don't clip: lower the overall level by the
        // part of the biggest boost above +3 dB.
        preamp = Math.pow(10, -Math.max(0, maxBoostMb / 100.0 - 3) / 20.0);
        appliedVersion = v;
    }

    @Override
    public void queueInput(ByteBuffer input) {
        int size = input.remaining();
        if (size == 0) return;
        if (appliedVersion != version) updateCoefficients();
        ByteBuffer out = replaceOutputBuffer(size);
        if (flat) {
            out.put(input);
            out.flip();
            return;
        }
        input.order(ByteOrder.nativeOrder());
        int frames = size / ((encoding == C.ENCODING_PCM_16BIT ? 2 : 4) * channels);
        for (int f = 0; f < frames; f++) {
            for (int c = 0; c < channels; c++) {
                double x = encoding == C.ENCODING_PCM_16BIT ? input.getShort() / 32768.0 : input.getFloat();
                x *= preamp;
                for (int b = 0; b < BAND_FREQS_HZ.length; b++) {
                    if (!bandActive[b]) continue;
                    double[] k = coeffs[b];
                    double[] s = state[b][c];
                    double y = k[0] * x + k[1] * s[0] + k[2] * s[1] - k[3] * s[2] - k[4] * s[3];
                    s[1] = s[0];
                    s[0] = x;
                    s[3] = s[2];
                    s[2] = y;
                    x = y;
                }
                if (x > 1) x = 1;
                else if (x < -1) x = -1;
                if (encoding == C.ENCODING_PCM_16BIT) out.putShort((short) Math.round(x * 32767));
                else out.putFloat((float) x);
            }
        }
        out.flip();
    }
}
