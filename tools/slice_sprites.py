"""
BattleTale battle-art slicer.

Cuts poses out of a sprite sheet (or takes single pictures) and writes the files the BattleTale stage reads:

    <out>/<character name>/idle.png     standing picture (required)
    <out>/<character name>/attack.png   attack pose (optional)
    <out>/<character name>/hit.png      hit pose (optional)
    <out>/<character name>/down.png     knocked-down pose (optional)
    <out>/<character name>/art.json     only when the art faces right: {"facing": "right"}

<out> is SillyTavern's  data/<user>/user/images/BattleTale  folder (use --st to find it from the SillyTavern folder).
Draw/pick pictures that face LEFT (where an enemy stands); BattleTale mirrors them for allies.

Needs Pillow:  pip install pillow

1) See the cell numbers of a sheet (writes <sheet>_grid.png next to it):
     python slice_sprites.py sheet.webp --grid 6x3 --preview
2) Cut the cells you want (number = left to right, top to bottom, from 1; or r2c3 = row 2, column 3):
     python slice_sprites.py sheet.webp --grid 6x3 --idle 1 --attack 8 --hit 13 --down 17 --name "레온" --st "C:\\SillyTavern"
   A slot can also be a separate picture file:  --idle stand.png
"""
import argparse
import json
import os
import re
import sys

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:
    sys.exit('Pillow가 필요해요:  pip install pillow')

SLOTS = ['idle', 'attack', 'hit', 'down']
MAX_H = 720          # tallest side the stage needs (zoomed in on a phone)
SOLID = 24           # alpha below this does not count as part of the figure (dust, faint glow)


def load(path):
    return Image.open(path).convert('RGBA')


def clear_background(img, mode, tol):
    """Make a flat background transparent, filling only from the edges so whites inside the figure survive."""
    if mode == 'none':
        return img
    img = img.copy()
    w, h = img.size
    px = img.load()
    if mode == 'auto':
        corner = px[0, 0]
        if corner[3] < SOLID:
            return img                        # already transparent
        mode_color = corner[:3]
    else:
        mode_color = (255, 255, 255)
    seeds = [(x, 0) for x in range(0, w, 8)] + [(x, h - 1) for x in range(0, w, 8)] + [(0, y) for y in range(0, h, 8)] + [(w - 1, y) for y in range(0, h, 8)]
    for sx, sy in seeds:
        r, g, b, a = px[sx, sy]
        if a < SOLID:
            continue
        if max(abs(r - mode_color[0]), abs(g - mode_color[1]), abs(b - mode_color[2])) <= tol:
            ImageDraw.floodfill(img, (sx, sy), (0, 0, 0, 0), thresh=tol)
    return img


def solid_bbox(img):
    alpha = img.getchannel('A').point(lambda a: 255 if a >= SOLID else 0)
    return alpha.getbbox()


def auto_cells(img, min_gap=4, min_size=14):
    """Find each figure on a sheet: bands of rows separated by empty rows, then figures split by empty columns."""
    a = img.getchannel('A').point(lambda v: 255 if v >= SOLID else 0)
    w, h = img.size
    px = a.load()
    def runs(flags):
        out, start, gap = [], None, 0
        for i, f in enumerate(flags):
            if f:
                if start is None: start = i
                gap = 0
            elif start is not None:
                gap += 1
                if gap >= min_gap:
                    out.append((start, i - gap + 1)); start, gap = None, 0
        if start is not None: out.append((start, len(flags) - gap))
        return out
    row_has = [any(px[x, y] for x in range(0, w, 2)) for y in range(h)]
    cells = []
    for y0, y1 in runs(row_has):
        if y1 - y0 < min_size: continue
        col_has = [any(px[x, y] for y in range(y0, y1, 2)) for x in range(w)]
        segs = [sg for sg in runs(col_has) if sg[1] - sg[0] >= min_size]
        for x0, x1 in segs:
            cells.extend((a0, y0, a1, y1) for a0, a1 in split_wide(px, x0, x1, y0, y1))
    return cells


def split_wide(px, x0, x1, y0, y1):
    """Poses joined only by a thin trail of effects (a sword sweep reaching the next pose) are cut apart at
    the thinnest columns, as long as each part stays at least about half a figure wide."""
    band = y1 - y0
    if x1 - x0 < band * 1.3:
        return [(x0, x1)]
    count = [sum(1 for y in range(y0, y1) if px[x, y]) for x in range(x0, x1)]
    thin = [c < band * 0.10 for c in count]
    cuts, i = [], 0
    while i < len(thin):
        if thin[i]:
            j = i
            while j < len(thin) and thin[j]: j += 1
            mid = min(range(i, j), key=lambda k: count[k])
            cuts.append(x0 + mid)
            i = j
        else:
            i += 1
    out, start = [], x0
    for c in cuts:
        if c - start >= band * 0.45 and x1 - c >= band * 0.45:
            out.append((start, c)); start = c
    out.append((start, x1))
    return out


def cell_box(spec, cols, rows, w, h, auto=None):
    m = re.fullmatch(r'\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*', str(spec))
    if m:                                  # an exact area: x0,y0,x1,y1 in sheet pixels
        x0, y0, x1, y1 = (int(v) for v in m.groups())
        return (max(0, min(x0, x1)), max(0, min(y0, y1)), min(w, max(x0, x1)), min(h, max(y0, y1)))
    if auto is not None:
        spec = str(spec).strip()
        if not spec.isdigit() or not (1 <= int(spec) <= len(auto)):
            return None
        return auto[int(spec) - 1]
    spec = str(spec).strip().lower()
    m = re.fullmatch(r'r(\d+)c(\d+)', spec)
    if m:
        r, c = int(m.group(1)) - 1, int(m.group(2)) - 1
    elif spec.isdigit():
        n = int(spec) - 1
        r, c = divmod(n, cols)
    else:
        return None
    if not (0 <= r < rows and 0 <= c < cols):
        sys.exit(f'칸 {spec}는 {cols}x{rows} 격자 밖이에요.')
    cw, rh = w / cols, h / rows
    return (round(c * cw), round(r * rh), round((c + 1) * cw), round((r + 1) * rh))


def preview(sheet_path, cols, rows, bg, tol):
    img = clear_background(load(sheet_path), bg, tol)
    w, h = img.size
    auto = auto_cells(img) if not cols else None
    board = Image.new('RGBA', img.size, (40, 42, 50, 255))
    board.alpha_composite(img)
    d = ImageDraw.Draw(board)
    try:
        font = ImageFont.truetype('arial.ttf', 28)
    except OSError:
        font = ImageFont.load_default()
    boxes = auto if auto is not None else [cell_box(i + 1, cols, rows, w, h) for i in range(cols * rows)]
    for i, (x0, y0, x1, y1) in enumerate(boxes):
        d.rectangle([x0, y0, x1 - 1, y1 - 1], outline=(255, 210, 74, 255), width=2)
        d.text((x0 + 6, y0 + 4), str(i + 1), fill=(255, 210, 74, 255), font=font, stroke_width=3, stroke_fill=(0, 0, 0, 255))
    out = os.path.splitext(sheet_path)[0] + '_grid.png'
    board.convert('RGB').save(out)
    print('칸 번호 미리보기:', out)


def fit(img):
    if img.height > MAX_H:
        img = img.resize((max(1, round(img.width * MAX_H / img.height)), MAX_H), Image.LANCZOS)
    return img


def main():
    ap = argparse.ArgumentParser(description='BattleTale 전투 일러 자르기', formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__)
    ap.add_argument('sheet', nargs='?', help='스프라이트 시트 (칸 번호를 쓸 때)')
    ap.add_argument('--grid', default='auto', help='auto(그림마다 자동으로 찾기, 기본) 또는 열x행, 예: 6x3')
    ap.add_argument('--preview', action='store_true', help='칸 번호를 그린 미리보기만 만들기')
    for s in SLOTS:
        ap.add_argument(f'--{s}', default=None, help='번호(미리보기), 영역 x0,y0,x1,y1(시트 픽셀), 또는 그림 파일')
    ap.add_argument('--name', help='캐릭터 이름 (BattleTale 시트·도감에 적힌 이름 그대로)')
    ap.add_argument('--out', help='출력 폴더 (…/user/images/BattleTale)')
    ap.add_argument('--st', help='SillyTavern 폴더 (출력 폴더를 대신 찾아줌)')
    ap.add_argument('--user', default='default-user', help='SillyTavern 사용자 폴더 이름 (기본 default-user)')
    ap.add_argument('--facing', choices=['left', 'right'], default='left', help='그림이 보는 방향 (기본 left)')
    ap.add_argument('--bg', choices=['auto', 'white', 'none'], default='auto', help='배경 지우기: auto(가장자리 색) / white / none')
    ap.add_argument('--tol', type=int, default=18, help='배경 색 허용 오차')
    ap.add_argument('--pad', type=int, default=6, help='그림 둘레 여백(px)')
    a = ap.parse_args()

    cols = rows = 0
    if a.grid and a.grid.lower() != 'auto':
        m = re.fullmatch(r'(\d+)\s*[xX*]\s*(\d+)', a.grid)
        if not m:
            sys.exit('--grid 는 6x3 처럼 열x행으로 적거나 auto 로 두세요.')
        cols, rows = int(m.group(1)), int(m.group(2))
    if a.preview:
        if not a.sheet:
            sys.exit('미리보기는 시트가 필요해요.')
        return preview(a.sheet, cols, rows, a.bg, a.tol)

    picks = {s: getattr(a, s) for s in SLOTS if getattr(a, s)}
    if 'idle' not in picks:
        sys.exit('--idle (기본 스탠딩)은 꼭 있어야 해요.')
    if not a.name:
        sys.exit('--name 으로 캐릭터 이름을 적어 주세요.')
    out_root = a.out or (os.path.join(a.st, 'data', a.user, 'user', 'images', 'BattleTale') if a.st else None)
    if not out_root:
        sys.exit('--out 또는 --st 로 저장할 곳을 알려 주세요.')
    name = re.sub(r'[\/:*?"<>|]', '', a.name).strip()
    out_dir = os.path.join(out_root, name)
    os.makedirs(out_dir, exist_ok=True)

    sheet, auto = None, None
    frames = {}
    for slot, spec in picks.items():
        if os.path.isfile(spec):
            frames[slot] = ('file', clear_background(load(spec), a.bg, a.tol))
            continue
        if not a.sheet:
            sys.exit(f'--{slot} {spec}: 파일이 없고, 칸 번호로 쓰려면 시트가 필요해요.')
        if sheet is None:
            sheet = clear_background(load(a.sheet), a.bg, a.tol)
            auto = auto_cells(sheet) if not cols else None
        box = cell_box(spec, cols, rows, *sheet.size, auto=auto)
        if not box:
            sys.exit(f'--{slot} {spec}: 미리보기(--preview)에 나온 번호나 x0,y0,x1,y1 영역이어야 해요.')
        frames[slot] = ('cell', sheet.crop(box))

    # Tight figure per pose, then every pose goes on a canvas of one shared height, standing on the bottom edge
    # with the feet in the middle: poses keep their size against each other and the feet stay on one spot, while
    # a sword sweep or a lying pose simply takes more width / less height.
    figs = {}
    for slot, (kind, im) in frames.items():
        bb = solid_bbox(im)
        if not bb:
            print(f'  {slot}: 비어 있는 칸이라 건너뛰었어요.')
            continue
        figs[slot] = (kind, im.crop(bb))
    if 'idle' not in figs:
        sys.exit('기본(idle) 그림이 비어 있어요.')
    cell_h = [f.height for k, f in figs.values() if k == 'cell']
    ref_h = figs['idle'][1].height if figs['idle'][0] == 'cell' else (max(cell_h) if cell_h else figs['idle'][1].height)
    for slot, (kind, f) in list(figs.items()):
        if kind == 'file' and cell_h and f.height != ref_h:   # a separate picture is brought to the sheet's scale
            figs[slot] = (kind, f.resize((max(1, round(f.width * ref_h / f.height)), ref_h), Image.LANCZOS))
    H = max(f.height for _, f in figs.values()) + a.pad
    for slot, (kind, f) in figs.items():
        al = f.getchannel('A').load()
        foot = [x for y in range(int(f.height * 0.86), f.height) for x in range(f.width) if al[x, y] >= SOLID]
        ax = sorted(foot)[len(foot) // 2] if foot else f.width // 2
        half = max(ax, f.width - ax) + a.pad
        canvas = Image.new('RGBA', (half * 2, H), (0, 0, 0, 0))
        canvas.alpha_composite(f, (half - ax, H - f.height))
        canvas = fit(canvas)
        path = os.path.join(out_dir, f'{slot}.png')
        canvas.save(path, optimize=True)
        print(f'  {slot}: {path}  ({canvas.width}x{canvas.height})')
    for s in SLOTS:                     # a pose left out this time should not linger from an earlier run
        if s not in figs:
            for ext in ('png', 'webp'):
                old = os.path.join(out_dir, f'{s}.{ext}')
                if os.path.exists(old):
                    print(f'  참고: 예전 {s}.{ext} 가 남아 있어요 (지우려면 직접 삭제).')
    # fill = how much of the shared height the standing figure uses, so the stage can size it like everyone else
    cfg = {'facing': a.facing, 'fill': round(figs['idle'][1].height / H, 3)}
    with open(os.path.join(out_dir, 'art.json'), 'w', encoding='utf-8') as f:
        json.dump(cfg, f)
    print(f'완료: {out_dir}\nBattleTale 캐릭터 카드의 "전투 일러"에서 [다시 찾기]를 누르거나 페이지를 새로고침하면 보여요.')


if __name__ == '__main__':
    main()
