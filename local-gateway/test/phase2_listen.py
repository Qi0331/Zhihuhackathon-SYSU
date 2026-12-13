"""Render blind timing examples from the tested matrix. No MOSS connection or audio hardware."""
import json
from pathlib import Path
from random import SystemRandom
import subprocess
import tempfile
import wave


def render():
    root = Path(__file__).resolve().parents[2]
    work = root / 'dsh-plugin/.m0-work'
    work.mkdir(exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix='phase2-listen-', dir=work))
    cases = json.loads(Path(__file__).with_name('phase2.json').read_text(encoding='utf-8'))
    chat = {r['type']: r['stop'] for r in cases if r['source'] == 'chat'}
    texts = [
        '周末想出去走走的话，可以沿着河边慢慢散步，傍晚还能看到日落。',
        '测试跑完了，七项全部通过。',
        '如果你喜欢安静一点的地方，附近的图书馆有个靠窗的阅读区。',
        '任务需要你选择，先做桌面版，还是先做手机版？',
    ]
    corpus = [dict(id=f'V{i:02}', text=text) for i, text in enumerate(texts, 1)]
    subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-File',
                    root / 'dsh-plugin/test/fixtures/voice-render.ps1', out],
                   input=json.dumps(corpus).encode(), check=True, timeout=30,
                   creationflags=subprocess.CREATE_NO_WINDOW)
    pcm = []
    for item in corpus:
        with wave.open(str(out / (item['id'] + '.wav')), 'rb') as source:
            assert source.getparams()[:3] == (1, 2, 24000)
            pcm.append(source.readframes(source.getnframes()))
    modes = ['wait', 'natural', 'force']
    SystemRandom().shuffle(modes)
    key = dict(zip('ABC', modes))
    for label, mode in key.items():
        with wave.open(str(out / (label + '.wav')), 'wb') as audio:
            audio.setparams((1, 2, 24000, 0, 'NONE', 'not compressed'))
            for i, kind in enumerate(('task.completed', 'task.needs_user')):
                if i:
                    audio.writeframes(bytes(48000))
                original, report = pcm[2*i:2*i+2]
                # Event at 1.60 s, simulated stop after 50 ms, identical transition gap.
                audio.writeframes(original[:1650*48] if mode in chat[kind] else original)
                audio.writeframes(bytes(220*48))
                audio.writeframes(report)
    (out / 'key.json').write_text(json.dumps(key), encoding='utf-8')
    print(out)


if __name__ == '__main__':
    render()
