"""Conservative playback-reference subtraction for Qi PCM v1 (24 kHz out, 16 kHz in)."""
import time

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


class PlaybackEchoControl:
    taps = 17

    def __init__(self, clock=time.monotonic, *, credits=8):
        self.clock = clock
        # Each additional outstanding frame can precede actual playout by 20 ms.
        extra = max(0, min(24, credits) - 8)
        self.history_samples = 14400 + extra * 480
        self.render_timeout = 0.30 + extra * 0.02
        self.capture_timeout = 0.40 + extra * 0.02
        self.suppressed = 0
        self.active_frames = 0
        self.filtered_frames = 0
        self.reflected_frames = 0
        self.reset()

    def reset(self):
        self.history = np.empty(0, dtype=np.float32)
        self.last_render = float("-inf")

    def render(self, pcm):
        now = self.clock()
        if now - self.last_render > self.render_timeout:
            self.reset()
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        self.history = np.concatenate((self.history, samples))[-self.history_samples:]
        self.last_render = now

    def capture(self, pcm):
        mic = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        # Short fragments have too little evidence for an independent delay estimate.
        if mic.size < 160 or self.clock() - self.last_render > self.capture_timeout:
            return pcm
        self.active_frames += 1
        triples = self.history[:self.history.size // 3 * 3].reshape(-1, 3)
        ref = np.empty(2 * len(triples), dtype=np.float32)
        ref[::2] = (2 * triples[:, 0] + triples[:, 1]) / 3
        ref[1::2] = (triples[:, 1] + 2 * triples[:, 2]) / 3
        if ref.size < mic.size + self.taps:
            return pcm

        # Search using normalized correlation, so louder sections do not win by volume alone.
        n = mic.size
        power = np.concatenate(([0.0], np.cumsum(ref * ref, dtype=np.float64)))
        energy = power[n:] - power[:-n]
        dot = np.correlate(ref, mic, mode="valid")
        scores = dot * dot / (np.maximum(energy, 1) * max(float(mic @ mic), 1))
        lag = int(np.argmax(scores))
        if scores[lag] < 0.25 or energy[lag] < n * 32**2:
            return pcm

        # Fit a short acoustic path on half the samples. Apply only if it also predicts
        # echo in the held-out half. Subtract the predicted waveform, never mute the mic.
        half = self.taps // 2
        padded = np.pad(ref, half)
        windows = sliding_window_view(padded[lag:lag + n + 2 * half], self.taps)
        residual = self._subtract(windows, mic)
        split = n // 2
        tail = residual[split:]
        original = mic[split:]
        if tail @ tail >= 0.85 * (original @ original):
            return pcm

        # A later acoustic reflection corresponds to an earlier position in the render history.
        # Search only the training portion and require additional held-out improvement.
        first = max(0, lag - 384)  # up to 24 ms after the dominant path
        last = lag - self.taps
        if n >= 640 and first <= last:
            training = residual[:split]
            candidates = ref[first:last + split]
            dots = np.correlate(candidates, training, mode="valid")
            energies = power[first + split:last + split + 1] - power[first:last + 1]
            quality = dots * dots / (np.maximum(energies, 1) * max(float(training @ training), 1))
            best = int(np.argmax(quality))
            if quality[best] > 0.30 and energies[best] > split * 32**2:
                pos = first + best
                reflected = sliding_window_view(padded[pos:pos + n + 2 * half], self.taps)
                candidate = self._subtract(np.column_stack((windows, reflected)), mic)
                check = candidate[split:]
                if check @ check < 0.75 * (tail @ tail):
                    residual = candidate
                    self.reflected_frames += 1
        self.filtered_frames += 1
        return np.clip(np.rint(residual), -32768, 32767).astype("<i2").tobytes()

    def duplex(self, pcm):
        """Reject residual loudspeaker leakage, preserving close independent speech."""
        clean = self.capture(pcm)
        if self.clock() - self.last_render > self.capture_timeout or not self.history.size:
            return clean
        samples = np.frombuffer(clean, dtype='<i2').astype(np.float32)
        if not samples.size:
            return clean
        # Compare residual power to both the incoming mic and recent playout.
        # The window covers the actual device queue and the acoustic tail.
        raw = np.frombuffer(pcm, dtype='<i2').astype(np.float32)
        mic_power = float(raw @ raw) / raw.size
        power = float(samples @ samples) / samples.size
        render_power = float(self.history @ self.history) / self.history.size
        if power < max(110 ** 2, min(850 ** 2, .085 * render_power)) or power < .14 * mic_power:
            self.suppressed += 1
            return bytes(len(pcm))
        return clean

    def _subtract(self, windows, mic):
        fit = np.ascontiguousarray(windows[:mic.size // 2], dtype=np.float64)
        gram = fit.T @ fit
        width = fit.shape[1]
        ridge = max(1.0, np.trace(gram) / width * 0.01)
        gram.flat[::width + 1] += ridge
        weights = np.linalg.solve(gram, fit.T @ mic[:len(fit)])
        return mic - windows @ weights
