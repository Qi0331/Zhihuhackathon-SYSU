"""Conservative playback-reference subtraction for Qi PCM v1 (24 kHz out, 16 kHz in)."""
import time

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


class PlaybackEchoControl:
    # Covers the eight credited device frames (160 ms) plus LAN/capture jitter.
    history_samples = 24000 * 3 // 5
    taps = 17

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.active_frames = 0
        self.filtered_frames = 0
        self.reset()

    def reset(self):
        self.history = np.empty(0, dtype=np.float32)
        self.last_render = float("-inf")

    def render(self, pcm):
        now = self.clock()
        if now - self.last_render > 0.30:
            self.reset()
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        self.history = np.concatenate((self.history, samples))[-self.history_samples:]
        self.last_render = now

    def capture(self, pcm):
        mic = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
        # Short fragments have too little evidence for an independent delay estimate.
        if mic.size < 160 or self.clock() - self.last_render > 0.40:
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
        fit = np.ascontiguousarray(windows[:n // 2], dtype=np.float64)
        gram = fit.T @ fit
        ridge = max(1.0, np.trace(gram) / self.taps * 0.01)
        gram.flat[::self.taps + 1] += ridge
        weights = np.linalg.solve(gram, fit.T @ mic[:n // 2])
        predicted = windows @ weights
        residual = mic - predicted
        tail = residual[n // 2:]
        original = mic[n // 2:]
        if tail @ tail >= 0.85 * (original @ original):
            return pcm
        self.filtered_frames += 1
        return np.clip(np.rint(residual), -32768, 32767).astype("<i2").tobytes()
