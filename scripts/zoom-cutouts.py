# Makes the sharp cut-outs the calendar swaps in when it zooms in on
# today's door on phones (src/pages/app/index.astro): for each day, its
# door art and its empty box, cut from the lossless PNGs.
#   public/assets/calendar/zoom/door_N.webp - the door, exactly its box
#   public/assets/calendar/zoom/box_N.webp  - the box behind it, 2x
# The door positions are the ones in src/styles/style.css (.door-N).
# Run again if those or the art change:  python scripts/zoom-cutouts.py
# (needs ImageMagick's "magick" on the PATH)
import re, subprocess, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
cal = root / 'public/assets/calendar'
out = cal / 'zoom'
out.mkdir(exist_ok=True)
css = (root / 'src/styles/style.css').read_text(encoding='utf-8')

BG_W, BG_H, DOOR = 1600, 1131, 1200   # calendar_background.png, door_N.png sizes
num = lambda s: float(s.rstrip('%'))

for n in range(1, 11):
    box = dict(re.findall(r'(left|top|width|height): ([-\d.]+)%', re.search(rf'\.door-{n} +\{{([^}}]*)\}}', css).group(1)))
    img = dict(re.findall(r'(left|top|width): ([-\d.]+)%', re.search(rf'\.door-{n} img \{{([^}}]*)\}}', css).group(1)))
    bx, by = num(box['left']) / 100 * BG_W, num(box['top']) / 100 * BG_H
    bw, bh = num(box['width']) / 100 * BG_W, num(box['height']) / 100 * BG_H
    # the door image is drawn img-width% of the box wide; left is % of the
    # box's width, top % of its height. Bring the box into image pixels.
    k = DOOR / (num(img['width']) / 100 * bw)          # image px per background px
    dx, dy = -num(img['left']) / 100 * bw * k, -num(img['top']) / 100 * bh * k
    crop = lambda w, h, x, y: f'{round(w)}x{round(h)}+{round(x)}+{round(y)}'
    subprocess.run(['magick', cal / f'door_{n}.png', '-crop', crop(bw * k, bh * k, dx, dy), '+repage',
                    '-quality', '92', out / f'door_{n}.webp'], check=True)
    subprocess.run(['magick', cal / 'calendar_background.png', '-crop', crop(bw, bh, bx, by), '+repage',
                    '-filter', 'Lanczos', '-resize', '200%', '-quality', '90', out / f'box_{n}.webp'], check=True)
    print(n, 'door', crop(bw * k, bh * k, dx, dy), 'box', crop(bw, bh, bx, by))
