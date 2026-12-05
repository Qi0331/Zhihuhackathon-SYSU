"""Local desktop PCM adapter. All traffic is on the parent process pipes."""
import base64
import json
import queue
import sys
import threading

import sounddevice as sd

outbound = queue.Queue(maxsize=256)


def emit(message):
    outbound.put(message)


def write_messages():
    while True:
        print(json.dumps(outbound.get()), flush=True)


class Player:
    def __init__(self, run):
        self.run = run
        self.chunks = []
        self.lock = threading.Lock()
        self.stream = sd.RawOutputStream(samplerate=48000, channels=1, dtype="int16",
                                         blocksize=480, callback=self.fill)
        self.stream.start()

    def fill(self, output, frames, clock, flags):
        output[:] = bytes(frames * 2)
        offset = 0
        with self.lock:
            for chunk in self.chunks:
                raw = chunk["raw"]
                begin = chunk["written"]
                count = min(len(raw) - begin, len(output) - offset)
                if count:
                    output[offset:offset + count] = raw[begin:begin + count]
                    # Device clock timestamps allow receipts to follow DAC playout.
                    chunk["segments"].append((clock.outputBufferDacTime + offset / 96000, count // 2))
                    chunk["written"] += count
                    offset += count
                if offset == len(output):
                    break

    def add(self, ticket, raw):
        with self.lock:
            self.chunks.append(dict(ticket=ticket, raw=raw, written=0, segments=[]))

    def progress(self, now):
        with self.lock:
            while self.chunks:
                head = self.chunks[0]
                played = sum(min(n, max(0, int((now - start) * 48000))) for start, n in head["segments"])
                if played < len(head["raw"]) // 2:
                    return head["ticket"], played
                emit(dict(kind="played", ticket=head["ticket"]))
                self.chunks.pop(0)
        return None, 0


def serve():
    players = {}
    lock = threading.Lock()
    mic = None
    def poll():
        while True:
            threading.Event().wait(0.02)
            with lock:
                for player in players.values():
                    player.progress(player.stream.time)

    def capture(data, frames, clock, flags):
        try:
            outbound.put_nowait(dict(kind="mic", samples=base64.b64encode(data).decode("ascii")))
        except queue.Full:
            pass  # Never replay stale microphone frames after backpressure.

    threading.Thread(target=write_messages, daemon=True).start()
    threading.Thread(target=poll, daemon=True).start()
    sd.check_output_settings(channels=1, dtype="int16", samplerate=48000)
    emit(dict(kind="ready"))
    try:
        for line in sys.stdin:
            cmd = json.loads(line)
            kind = cmd["kind"]
            if kind == "mic":
                if cmd["enabled"] and mic is None:
                    mic = sd.RawInputStream(samplerate=16000, channels=1, dtype="int16",
                                            blocksize=320, callback=capture)
                    mic.start()
                elif not cmd["enabled"] and mic is not None:
                    mic.close()
                    mic = None
                continue
            with lock:
                run = cmd["run"]
                if kind == "audio":
                    if run not in players:
                        players[run] = Player(run)
                    players[run].add(cmd["ticket"], base64.b64decode(cmd["samples"]))
                elif kind in ("stop", "done"):
                    player = players.pop(run, None)
                    ticket, samples = None, 0
                    if player:
                        now = player.stream.time
                        player.stream.abort()
                        ticket, samples = player.progress(now)
                        player.stream.close()
                    if kind == "stop":
                        emit(dict(kind="stopped", run=run, ticket=ticket, samples=samples))
    finally:
        if mic:
            mic.close()
        with lock:
            for player in players.values():
                player.stream.close()


if __name__ == "__main__":
    serve()
