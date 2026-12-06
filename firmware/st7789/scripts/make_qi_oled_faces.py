"""Generate the SH1106's 32px, one-bit faces and an optional contact sheet."""
import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


# Each design combines an eye pair, mouth and accessory. Coordinates below are
# authored on the physical OLED pixel grid; the preview uses nearest-neighbor.
SETS = [
    ('neutral', '待机', [
        ('安静微笑', 'dot', 'smile', 'none'), ('午后小憩', 'closed', 'flat', 'zzz'),
        ('探头张望', 'side', 'tiny', 'antenna'), ('害羞脸颊', 'soft', 'smile', 'blush'),
        ('月下发呆', 'half', 'tiny', 'moon')]),
    ('microphone', '聆听', [
        ('戴上耳机', 'dot', 'tiny', 'phones'), ('竖耳细听', 'wide', 'flat', 'ears'),
        ('循声侧目', 'side', 'small_o', 'waves'), ('眨眼回应', 'wink', 'smile', 'mic'),
        ('收到信号', 'soft', 'tiny', 'signal')]),
    ('thinking', '思考', [
        ('抬眼回想', 'up', 'tilt', 'dots'), ('歪眉琢磨', 'raised', 'flat', 'question'),
        ('托腮想想', 'side', 'tilt', 'hand'), ('灵光一闪', 'wide', 'small_o', 'bulb'),
        ('整理思路', 'half', 'tiny', 'bubble')]),
    ('confused', '思考难题', [
        ('锁眉推演', 'frown', 'zig', 'furrow'), ('满头问号', 'uneven', 'small_o', 'question'),
        ('埋头计算', 'glasses', 'flat', 'plus'), ('挠头犯难', 'squint', 'tilt', 'sweat'),
        ('转圈苦想', 'spiral', 'zig', 'none')]),
    ('laughing', '日常逗乐', [
        ('笑出眼泪', 'squint', 'laugh', 'tear'), ('眨眼吐舌', 'wink', 'tongue', 'none'),
        ('星星眼', 'stars', 'laugh', 'none'), ('猫咪偷笑', 'closed', 'cat', 'whiskers'),
        ('派对咧嘴', 'up', 'grin', 'hat')]),
    ('happy', '普通回答', [
        ('开口招呼', 'dot', 'small_o', 'talk'), ('弯眼讲述', 'closed', 'open', 'none'),
        ('认真解答', 'glasses', 'small_o', 'none'), ('轻声回应', 'soft', 'open', 'blush'),
        ('俏皮应答', 'wink', 'grin', 'spark')]),
]


def draw_face(eyes, mouth, accent):
    im = Image.new('1', (32, 32))
    d = ImageDraw.Draw(im)

    def line(*points):
        d.line(points, fill=1, width=1)

    def ellipse(box, filled=False):
        d.ellipse(box, outline=1, fill=1 if filled else None)

    def star(x, y):
        d.polygon([(x,y-3),(x+1,y-1),(x+3,y),(x+1,y+1),(x,y+3),(x-1,y+1),(x-3,y),(x-1,y-1)], fill=1)

    d.rounded_rectangle((3,7,28,28), radius=7, outline=1)
    for x in (10, 21):
        if eyes in ('dot', 'wink') and (eyes != 'wink' or x == 10):
            ellipse((x-1,14,x+1,17), True)
        elif eyes in ('closed', 'wink', 'soft'):
            y = 16 if eyes == 'soft' else 15
            line((x-3,y+1),(x-1,y-1),(x+1,y-1),(x+3,y+1))
        elif eyes in ('side', 'up', 'wide', 'uneven'):
            y = 14 if eyes == 'uneven' and x == 21 else 15
            ellipse((x-3,y-3,x+3,y+3))
            dx = 1 if eyes == 'side' else 0
            dy = -1 if eyes == 'up' else 0
            line((x+dx,y+dy),(x+dx,y+dy+1))
        elif eyes == 'half':
            line((x-3,15),(x+2,15),(x+1,17),(x-1,17))
        elif eyes in ('raised', 'frown'):
            ellipse((x-1,15,x+1,17), True)
            inward = x == 10
            y = 10 if eyes == 'raised' and inward else 12
            line((x-3,y if inward else y+2),(x+2,y+2 if inward else y))
        elif eyes == 'glasses':
            d.rounded_rectangle((x-4,12,x+4,18), radius=2, outline=1)
            d.point((x,15),fill=1)
        elif eyes == 'squint':
            tip = 2 if x == 10 else -2
            line((x-tip,13),(x+tip,15),(x-tip,17))
        elif eyes == 'spiral':
            line((x-3,17),(x-3,12),(x+3,12),(x+3,18),(x-1,18),(x-1,14),(x+1,14),(x+1,16))
        elif eyes == 'stars':
            star(x,15)
        else:
            raise ValueError(eyes)
    if eyes == 'glasses':
        line((14,14),(17,14))

    if mouth in ('smile','grin','open','laugh'):
        w = {'smile':4, 'grin':6, 'open':3, 'laugh':5}[mouth]
        line((16-w,21),(16-w+2,24),(16+w-2,24),(16+w,21))
        if mouth != 'smile':
            line((16-w,20),(16+w,20),(16+w,21))
            if mouth == 'grin':
                line((12,22),(20,22))
    elif mouth == 'small_o':
        ellipse((14,20,17,24))
    elif mouth in ('flat','tiny','tilt'):
        start = 15 if mouth == 'tiny' else 13
        line((start,22),(18,21 if mouth == 'tilt' else 22))
    elif mouth == 'zig':
        line((11,23),(13,21),(15,23),(17,21),(19,23),(21,21))
    elif mouth == 'cat':
        line((10,21),(12,23),(14,23),(16,21),(18,23),(20,23),(22,21))
    elif mouth == 'tongue':
        line((11,21),(20,21),(20,24),(19,25),(16,25),(15,24),(15,21))
    else:
        raise ValueError(mouth)

    if accent == 'zzz':
        line((19,4),(22,4),(19,6),(22,6)); line((24,1),(29,1),(24,5),(29,5))
    elif accent == 'antenna':
        line((16,7),(18,3)); ellipse((17,1,20,4), True)
    elif accent == 'moon':
        ellipse((22,0,29,7), True); d.ellipse((25,-2,31,5),fill=0)
    elif accent == 'blush':
        for x in (6,8,23,25):
            line((x,20),(x-1,21))
    elif accent == 'phones':
        d.arc((2,3,29,22),180,360,fill=1,width=2)
        for x in (1,27):
            d.rounded_rectangle((x,14,x+3,21),radius=1,fill=1)
    elif accent == 'ears':
        line((4,11),(4,2),(12,7)); line((20,7),(27,2),(27,11))
    elif accent == 'waves':
        line((27,8),(29,10),(29,13)); line((28,4),(31,8),(31,14))
    elif accent == 'mic':
        d.rounded_rectangle((24,19,28,24),radius=2,fill=1)
        line((22,23),(23,26),(28,26),(30,23)); line((26,26),(26,30),(29,30))
    elif accent == 'signal':
        for i in range(3):
            d.rectangle((18+3*i,5-2*i,19+3*i,6),fill=1)
    elif accent == 'dots':
        for x in (11,16,21):
            ellipse((x,3,x+1,4),True)
    elif accent == 'question':
        line((21,3),(22,1),(26,1),(27,3),(24,5)); d.point((24,7),fill=1)
    elif accent == 'hand':
        d.rounded_rectangle((19,22,25,29),radius=2,fill=0,outline=1)
        line((20,25),(18,23),(17,24),(19,28))
    elif accent == 'bulb':
        ellipse((20,0,26,5)); line((22,6),(24,6)); line((28,2),(30,1))
    elif accent == 'bubble':
        d.rounded_rectangle((15,0,28,6),radius=2,outline=1)
        for x in (18,21,24):
            d.point((x,3),fill=1)
        line((19,6),(17,8))
    elif accent == 'furrow':
        line((11,9),(14,11)); line((20,9),(17,11))
    elif accent == 'plus':
        line((20,3),(26,3)); line((23,0),(23,6)); line((10,3),(14,3))
    elif accent in ('sweat','tear'):
        x,y = (27,8) if accent == 'sweat' else (6,17)
        d.polygon([(x,y),(x+2,y+4),(x+1,y+6),(x-1,y+6),(x-2,y+4)],fill=1)
    elif accent == 'whiskers':
        for x,dx in ((1,5),(30,-5)):
            line((x,19),(x+dx,20)); line((x,23),(x+dx,22))
    elif accent == 'hat':
        d.polygon([(6,8),(10,0),(15,7)],outline=1); line((8,5),(12,4))
    elif accent == 'talk':
        line((27,20),(31,18)); line((28,23),(31,23)); line((27,25),(30,27))
    elif accent == 'spark':
        star(25,4)
    elif accent != 'none':
        raise ValueError(accent)
    return im


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--preview', type=Path)
    args = parser.parse_args()
    header = Path(__file__).resolve().parents[1] / 'main/display/qi_face_pixels.inc'
    lines = ['// Generated by scripts/make_qi_oled_faces.py. MSB-first, four bytes per row.',
             'alignas(4) static constexpr uint8_t face_pixels[][5][136] = {']
    seen = set()
    if args.preview:
        sheet = Image.new('RGB', (1000, 1000), '#111b22')
        pen = ImageDraw.Draw(sheet)
        font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 20)
        title = ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc', 36)
        pen.text((32,18),'小七  /  OLED 表情图鉴',font=title,fill='#d4eee9')
    for row,(key,group,designs) in enumerate(SETS):
        assert len(designs) == 5
        lines.append('    { // ' + key)
        for col,(name,eyes,mouth,accent) in enumerate(designs):
            im = draw_face(eyes,mouth,accent)
            pixels = im.tobytes()
            assert len(pixels) == 128 and pixels not in seen
            seen.add(pixels)
            # BGRA palette: transparent background and opaque black ink, as in the OLED text theme.
            data = bytes(4) + bytes([0,0,0,255]) + pixels
            lines.append('        {' + ', '.join(f'0x{n:02x}' for n in data) + '},')
            if args.preview:
                y = 87 + 151*row
                x = 178 + col*162
                if col == 0:
                    pen.text((32,y+45),group,font=font,fill='#79bbae')
                mask = im.resize((96,96),Image.Resampling.NEAREST)
                sheet.paste('#ecfff8',(x,y,x+96,y+96),mask)
                pen.text((x+48,y+108),name,anchor='mt',font=font,fill='#d4eee9')
        lines.append('    },')
    lines.append('};')
    header.write_text('\n'.join(lines)+'\n',encoding='ascii')
    if args.preview:
        sheet.save(args.preview)


if __name__ == '__main__':
    main()
