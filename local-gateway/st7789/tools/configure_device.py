"""Set the Qi gateway address and optional verified slots without rebuilding."""
import argparse
import os
from pathlib import Path
import time
from urllib.parse import urlsplit
import serial
from serial.tools import list_ports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', help='For example COM7; omit to list ports')
    parser.add_argument('--url', help='For example ws://192.168.1.10:8765/device')
    parser.add_argument('--token-file', type=Path, default=Path(__file__).resolve().parents[1] / 'gateway' / 'device-token.txt')
    parser.add_argument('--slots', type=int, nargs=3, metavar=('MIC1', 'MIC2', 'REF'),
                        help='Verified ES7210 slots. -1 disables MIC2/REF. Do not guess REF.')
    parser.add_argument('--reboot', action='store_true')
    args = parser.parse_args()
    if not args.port:
        for port in list_ports.comports(): print(f'{port.device}: {port.description}')
        return
    commands = []
    if args.url:
        url = urlsplit(args.url)
        if url.scheme not in ('ws', 'wss') or not url.hostname or url.username or url.password:
            parser.error('Use ws://<computer-LAN-IP>:8765/device; no credentials in URL')
        if url.hostname in ('localhost', '127.0.0.1', '0.0.0.0'):
            parser.error('The ESP32 needs the computer LAN IP, not localhost/127.0.0.1')
        token = os.environ.get('QIMOSS_DEVICE_TOKEN', '').strip() or args.token_file.read_text(encoding='ascii').strip()
        commands += [('MOSS URL ' + args.url, 'CONFIG URL OK'), ('MOSS TOKEN ' + token, 'CONFIG TOKEN OK')]
    if args.slots:
        m1, m2, ref = args.slots
        active = [n for n in args.slots if n >= 0]
        if not (0 <= m1 <= 3 and -1 <= m2 <= 3 and -1 <= ref <= 3 and len(set(active)) == len(active)):
            parser.error('Slots must be distinct; MIC1=0..3, MIC2/REF=-1..3')
        commands.append(('MOSS SLOTS ' + ' '.join(map(str, args.slots)), 'CONFIG SLOTS OK'))
    commands.append(('MOSS INFO', 'CONFIG url='))
    with serial.Serial() as port:
        # Prevent FTDI auto-reset/BOOT toggles when opening the serial port.
        port.port = args.port
        port.baudrate = 115200
        port.timeout = 0.2
        port.dtr = False
        port.rts = False
        port.open()
        time.sleep(0.3)
        port.reset_input_buffer()
        for command, expected in commands:
            port.write((command + '\n').encode('ascii'))
            port.flush()
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                line = port.readline().decode('utf-8', errors='replace')
                if expected in line:
                    print(line.strip())  # Firmware never echoes the token.
                    break
                if 'CONFIG ERROR' in line:
                    raise SystemExit(line.strip())
            else:
                raise SystemExit('未收到配置确认。请确认烧录了 MOSS 版固件，且串口未被其他程序占用。')
        if args.reboot:
            port.write(b'MOSS REBOOT\n')
            port.flush()
            deadline = time.monotonic() + 3
            confirmed = False
            while time.monotonic() < deadline:
                if 'CONFIG REBOOT OK' in port.readline().decode('utf-8', errors='replace'):
                    confirmed = True
                    break
            print('设备已确认重启命令；Wi-Fi 配置保留。' if confirmed else '配置已保存；未收到重启确认，请手动按 RST 重启。')


if __name__ == '__main__':
    main()
