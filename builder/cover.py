"""Обложки Reels в едином стиле: тёмное звёздное небо, золотая метка «РУБРИКА №01», крупный заголовок, подзаголовок.
Один шрифт (Inter, запасной DejaVu), один набор цветов: рубрики узнаются по общему стилю."""
import glob
import math
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H = 1080, 1920
BG_TOP, BG_BOTTOM = (9, 14, 34), (12, 19, 48)
GOLD = (242, 196, 109)
WHITE = (255, 255, 255)
LAVENDER = (200, 205, 240)
GRID = (70, 92, 170)


def find_font(names):
    """Ищет первый доступный шрифт из списка по имени файла."""
    roots = ["/usr/share/fonts", "/usr/local/share/fonts", str(Path.home() / ".fonts")]
    for name in names:
        for root in roots:
            hits = glob.glob(f"{root}/**/{name}", recursive=True)
            if hits:
                return hits[0]
    return None


FONT_BLACK = find_font(["Inter-Black.otf", "Inter-ExtraBold.otf", "Inter-Bold.otf", "DejaVuSans-Bold.ttf"])
FONT_BOLD = find_font(["Inter-Bold.otf", "Inter-SemiBold.otf", "DejaVuSans-Bold.ttf"])
FONT_REG = find_font(["Inter-Regular.otf", "Inter-Medium.otf", "DejaVuSans.ttf"])


def _font(path, size):
    return ImageFont.truetype(path, size) if path else ImageFont.load_default()


def _background(seed: str) -> Image.Image:
    img = Image.new("RGB", (W, H), BG_TOP)
    px = ImageDraw.Draw(img)
    for y in range(H):
        t = y / (H - 1)
        px.line([(0, y), (W, y)], fill=tuple(int(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM)))
    over = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    cx, cy = W // 2, 930
    for r in (280, 470, 660, 860, 1070):          # концентрические круги
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=GRID + (95,), width=2)
    for k in range(12):                           # лучи
        a = math.radians(k * 30 + 15)
        d.line([(cx, cy), (cx + math.cos(a) * 1500, cy + math.sin(a) * 1500)], fill=GRID + (46,), width=2)
    d.line([(cx, 0), (cx, H)], fill=GRID + (64,), width=2)
    d.line([(0, cy), (W, cy)], fill=GRID + (40,), width=2)
    rnd = random.Random(seed)
    for _ in range(520):                          # звёзды: у каждого ролика свой рисунок
        x, y = rnd.randrange(W), rnd.randrange(H)
        s = rnd.choice((1, 1, 1, 2, 2, 3))
        a = rnd.randint(110, 255)
        d.ellipse([x, y, x + s, y + s], fill=(215, 222, 255, a))
    return Image.alpha_composite(img.convert("RGBA"), over).convert("RGB")


def _spaced(draw, text, font, center_x, y, fill, spacing):
    widths = [draw.textlength(ch, font=font) for ch in text]
    total = sum(widths) + spacing * (len(text) - 1)
    x = center_x - total / 2
    for ch, w in zip(text, widths):
        draw.text((x, y), ch, font=font, fill=fill)
        x += w + spacing


def _wrap(draw, text, font, max_w):
    lines, cur = [], ""
    for word in text.split():
        trial = (cur + " " + word).strip()
        if draw.textlength(trial, font=font) <= max_w or not cur:
            cur = trial
        else:
            lines.append(cur)
            cur = word
    if cur:
        lines.append(cur)
    return lines


def make_cover(label: str, title: str, sub: str, out: Path, seed: str = "") -> Path:
    """label: «ТАЙНА №01»; title: короткий заголовок; sub: вопрос или интрига. Сохраняет JPEG 1080x1920."""
    img = _background(seed or title)
    d = ImageDraw.Draw(img)
    title = (title or "").strip().upper()
    label = (label or "").strip().upper()
    sub = (sub or "").strip()
    max_w = 900
    size = 168
    while True:                                   # подбираем размер, чтобы заголовок влез в 3 строки
        f = _font(FONT_BLACK, size)
        lines = _wrap(d, title, f, max_w)
        if (len(lines) <= 3 and all(d.textlength(x, font=f) <= max_w for x in lines)) or size <= 70:
            break
        size -= 6
    line_h = int(size * 1.02)
    f_label, f_sub = _font(FONT_BOLD, 54), _font(FONT_REG, 52)
    sub_lines = _wrap(d, sub, f_sub, 780)[:3]
    title_h = line_h * len(lines)
    block_h = 30 + 50 + 70 + title_h + 58 + 8 + 56 + 66 * len(sub_lines)
    y = int(H * 0.47 - block_h / 2)                # блок в центральной зоне (безопасно для сетки профиля)
    cx = W // 2
    d.ellipse([cx - 15, y, cx + 15, y + 30], fill=GOLD)
    y += 30 + 40
    _spaced(d, label, f_label, cx, y, GOLD, 9)
    y += 54 + 50
    for ln in lines:
        w = d.textlength(ln, font=f)
        d.text((cx - w / 2, y), ln, font=f, fill=WHITE)
        y += line_h
    y += 58
    d.rounded_rectangle([cx - 100, y, cx + 100, y + 8], radius=4, fill=GOLD)
    y += 8 + 48
    for ln in sub_lines:
        w = d.textlength(ln, font=f_sub)
        d.text((cx - w / 2, y), ln, font=f_sub, fill=LAVENDER)
        y += 66
    out = Path(out)
    img.save(out, "JPEG", quality=92)
    return out


def make_card(text: str, out: Path, seed: str = "") -> Path:
    """Текстовая карточка в стиле обложек: запасной кадр, когда подходящей картинки по теме нет."""
    img = _background(seed or text)
    d = ImageDraw.Draw(img)
    text = (text or "").strip()
    max_w = 880
    size = 110
    while True:
        f = _font(FONT_BLACK, size)
        lines = _wrap(d, text, f, max_w)
        if (len(lines) <= 5 and all(d.textlength(x, font=f) <= max_w for x in lines)) or size <= 56:
            break
        size -= 6
    line_h = int(size * 1.2)
    block_h = 30 + 60 + line_h * len(lines) + 60
    y = int(H * 0.47 - block_h / 2)
    cx = W // 2
    d.ellipse([cx - 15, y, cx + 15, y + 30], fill=GOLD)
    y += 30 + 60
    for ln in lines:
        w = d.textlength(ln, font=f)
        d.text((cx - w / 2, y), ln, font=f, fill=WHITE)
        y += line_h
    y += 30
    d.rounded_rectangle([cx - 100, y, cx + 100, y + 8], radius=4, fill=GOLD)
    img.save(out, "JPEG", quality=92)
    return out
