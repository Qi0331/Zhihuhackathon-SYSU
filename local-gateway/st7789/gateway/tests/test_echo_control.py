import asyncio
import json
import unittest

import numpy as np

from bridge import Bridge
from echo_control import PlaybackEchoControl


def pcm(values):
    return np.clip(np.rint(values), -32768, 32767).astype('<i2').tobytes()


def rms(values):
    return float(np.sqrt(np.mean(np.square(values.astype(float)))))


class EchoTests(unittest.TestCase):
    def test_playback_window_is_bounded_and_legacy_safe(self):
        from server import playback_window
        self.assertEqual(playback_window({}), 8)
        for value in (True, 0, -1, 25, 100000, "24", 24.0, [], None):
            self.assertEqual(playback_window({"playback_window": value}), 8)
        self.assertEqual(playback_window({"playback_window": 24}), 24)

    def test_larger_window_keeps_delayed_reference_and_expires(self):
        self.control = PlaybackEchoControl(clock=lambda: self.time, credits=24)
        self.control.render(self.render)
        self.control.render(bytes(16 * 960))
        self.time += 0.50
        self.assertLess(rms(self.filtered(self.echo)), 0.25 * rms(self.echo))
        self.time += 0.30
        self.assertEqual(self.control.capture(pcm(self.echo)), pcm(self.echo))

    def setUp(self):
        rng = np.random.default_rng(7)
        # Sample the same band-limited continuous waveform on two independent clocks.
        freq = rng.uniform(140, 3200, 32)
        phase = rng.uniform(0, 2 * np.pi, 32)
        def speaker(times):
            return 850 * np.sin(2 * np.pi * times[:, None] * freq + phase).sum(axis=1)
        self.render = pcm(speaker(np.arange(4800) / 24000))
        t = 0.1143 + np.arange(960) / 16000
        self.reflection = 0.30 * speaker(t - 0.009)
        self.echo = 0.52 * speaker(t) + 0.18 * speaker(t - 0.00019)
        self.voice = 900 * np.sin(2 * np.pi * 207 * t) + rng.normal(0, 220, len(t))
        self.time = 1.0
        self.control = PlaybackEchoControl(clock=lambda: self.time)
        for start in range(0, len(self.render), 960):
            self.control.render(self.render[start:start + 960])

    def filtered(self, signal):
        return np.frombuffer(self.control.capture(pcm(signal)), dtype='<i2')

    def test_delayed_colored_echo(self):
        self.assertLess(rms(self.filtered(self.echo)), 0.25 * rms(self.echo))

    def test_double_talk_preserves_independent_voice(self):
        result = self.filtered(self.echo + self.voice)
        self.assertLess(rms(result - self.voice), 0.4 * rms(self.voice))

    def test_delayed_reflection_during_double_talk(self):
        mixed = self.echo + self.reflection + self.voice
        result = self.filtered(mixed)
        self.assertLess(rms(result - self.voice), 0.35 * rms(self.reflection))

    def test_duplex_rejects_echo_and_preserves_close_barge_in(self):
        self.assertEqual(self.control.duplex(pcm(self.echo)), bytes(len(self.echo) * 2))
        independent = pcm(self.voice * 3)
        self.assertEqual(self.control.duplex(independent), independent)
        combined = np.frombuffer(self.control.duplex(pcm(self.echo + self.voice * 3)), dtype='<i2')
        self.assertGreater(rms(combined), rms(self.voice))
        self.time += 1
        faint = pcm(self.voice / 10)
        self.assertEqual(self.control.duplex(faint), faint)

    def test_independent_voice_is_bit_exact(self):
        self.assertEqual(self.control.capture(pcm(self.voice)), pcm(self.voice))

    def test_stale_or_reset_reference_is_not_used(self):
        self.time += 1
        self.assertEqual(self.control.capture(pcm(self.echo)), pcm(self.echo))
        self.control.render(self.render)
        self.control.reset()
        self.assertEqual(self.control.capture(pcm(self.echo)), pcm(self.echo))

    def test_normal_bridge_send_and_capture_path(self):
        async def run():
            upstream = []
            downstream = []
            async def send_device(data):
                downstream.append(data)
            async def send_moss(data):
                upstream.append(data)
            self.control.reset()
            bridge = Bridge(send_device, send_moss, credits=16, echo_control=self.control)
            await bridge.on_device(json.dumps({'type': 'listen', 'enabled': True}))
            await bridge.on_moss(json.dumps({'action': 'response.audio.context', 'data':
                {'run_id': 'r', 'turn_id': 't', 'chunk_id': 'c'}}))
            await bridge.on_moss(self.render)
            sender = asyncio.create_task(bridge.sender())
            try:
                await asyncio.sleep(0)
                await bridge.on_device(pcm(self.echo + self.voice))
                self.assertLess(rms(np.frombuffer(upstream[-1], dtype='<i2') - self.voice), 0.4 * rms(self.voice))
                self.assertEqual(b''.join(m[12:] for m in downstream if isinstance(m, bytes)), self.render)
            finally:
                sender.cancel()
                await asyncio.gather(sender, return_exceptions=True)
        asyncio.run(run())
