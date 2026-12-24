# Makes the two pictures the platform's calendar is built from
# (src/pages/app/index.astro; the wrapping paper behind them is CSS, see
# .calendar-board in src/styles/platform.css):
#   public/assets/calendar/calendar_boxes.webp - the empty boxes on their
#     own: calendar_background.png with everything round them cut away
#   public/assets/calendar/calendar_frame.webp - the garland round the
#     edge: divider.png along the top and bottom, the same decorations
#     stacked upright down the sides, and one in each corner
# The box positions are the ones in src/styles/style.css (.door-N).
# Run again if those or the art change:  python scripts/calendar-board.py
# (needs ImageMagick's "magick" on the PATH)
import re, subprocess, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
assets = root / 'public/assets'
cal = assets / 'calendar'
css = (root / 'src/styles/style.css').read_text(encoding='utf-8')
magick = lambda *args: subprocess.run(['magick', *map(str, args)], check=True)

BG_W, BG_H = 1600, 1131   # calendar_background.png's size: everything below is in its pixels

# ----- the boxes: keep only what's inside each .door-N's rectangle -----
rects = []
for n in range(1, 11):
    left, top, width, height = (
        float(re.search(rf'\.door-{n} +\{{[^}}]*\b{side}: ([-\d.]+)%', css).group(1)) / 100
        for side in ('left', 'top', 'width', 'height'))
    x, y = round(left * BG_W), round(top * BG_H)
    rects.append(f'rectangle {x},{y} {x + round(width * BG_W) - 2},{y + round(height * BG_H) - 2}')
magick(cal / 'calendar_background.png',
       '(', '-size', f'{BG_W}x{BG_H}', 'xc:black', '-fill', 'white', '+antialias', '-draw', ' '.join(rects), ')',
       '-alpha', 'off', '-compose', 'CopyOpacity', '-composite', '-quality', '90', cal / 'calendar_boxes.webp')

# ----- the garland -----
# (change either of these two and .calendar-board / .calendar-frame in platform.css have to match)
PAD = 40       # how far the board sticks out round the boxes' picture
ROOM = 114     # how far the garland's picture does (just enough for the corners)
SCALE = 1.25   # the frame is drawn this much bigger, to stay sharp
REPEATS = 4    # times the divider's pattern repeats along the top and bottom
SIDE = 14      # decorations down each side, between the corners

# the divider's art: its pattern repeats every PERIOD px, and this is one
# repeat (starting at the second mint). MIDDLE = the mints' centre line.
PERIOD, START, TOP, TALL, MIDDLE = 1259, 1264, 374, 400, 553

# each decoration's height
SIZES = {'mint': 84, 'cookie': 86, 'snowman': 106, 'tree': 110, 'bauble': 98, 'present': 94, 'bow': 98}
ORDER = list(SIZES)
CORNERS = [('bow', 164, 22), ('bow', 164, 22), ('mint', 132, 0), ('mint', 132, 0)]   # top left, top right, bottom left, bottom right: what, its height, how far down (so a bow's knot is on the corner)

px = lambda v: round(v * SCALE)
at = lambda x, y: f'{px(x):+d}{px(y):+d}'
layers = []
def place(name, height, x, y):   # centred on x, y (from the board's top-left corner)
    layers.extend(['(', assets / f'{name}.png', '-trim', '+repage', '-filter', 'Lanczos', '-resize', f'x{px(height)}',
                   # centred on a square, so its place doesn't depend on its shape
                   '-background', 'none', '-gravity', 'center', '-extent', f'{px(200)}x{px(200)}', '+gravity', ')',
                   '-geometry', at(ROOM - PAD + x - 100, ROOM - PAD + y - 100), '-composite'])

W, H = BG_W + 2 * PAD, BG_H + 2 * PAD
step = W / REPEATS
k = step / PERIOD   # the divider's size on the board
# down the sides first, so the top and bottom rows go over their ends
for side, x in enumerate((0, W)):
    for i in range(SIDE):
        name = ORDER[(i + side * 3) % len(ORDER)]   # the right side starts further on, so they don't match
        place(name, SIZES[name], x, H * (i + 1) / (SIDE + 1))
for y in (0, H):
    for i in range(REPEATS):
        layers.extend(['(', assets / 'divider.png', '-crop', f'{PERIOD}x{TALL}+{START}+{TOP}', '+repage',
                       '-filter', 'Lanczos', '-resize', f'{px(step)}x{px(TALL * k)}!', ')',
                       '-geometry', at(ROOM - PAD + i * step, ROOM - PAD + y - (MIDDLE - TOP) * k), '-composite'])
for (name, size, down), (x, y) in zip(CORNERS, ((0, 0), (W, 0), (0, H), (W, H))):
    place(name, size, x, y + down)
magick('-size', f'{px(BG_W + 2 * ROOM)}x{px(BG_H + 2 * ROOM)}', 'xc:none', *layers,
       '-quality', '88', cal / 'calendar_frame.webp')
