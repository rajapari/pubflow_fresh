"""Figure screening for the integrity bot: a fingerprint for spotting the same
picture used twice, copied areas inside one picture, and traces of editing
software. Findings are prompts for a person to look, never proof."""
import io

import numpy as np
from PIL import Image

HASH_SIZE = 16          # 16 x 16 = 256 bits
COPY_MAX_DIM = 320      # copied areas are searched for on a reduced image
BLOCK = 16
MIN_OFFSET = 24         # closer than this, neighbouring blocks simply overlap
MIN_VOTES = 150         # blocks that moved by the same amount

EDITORS = ('photoshop', 'gimp', 'affinity', 'pixelmator', 'paint.net', 'canva', 'lightroom')
GENERATORS = ('midjourney', 'dall-e', 'dall·e', 'stable diffusion', 'firefly', 'comfyui')


def _grey(img):
    if img.mode in ('RGBA', 'LA') or 'transparency' in img.info:
        rgba = img.convert('RGBA')
        img = Image.alpha_composite(Image.new('RGBA', rgba.size, 'white'), rgba)
    if img.mode.startswith('I') or img.mode == 'F':  # 16-bit microscopy
        a = np.asarray(img, dtype=np.float64)
        img = Image.fromarray((a * 255 / (a.max() or 1)).clip(0, 255).astype('uint8'))
    return img.convert('L')


def _hash(grey):
    # The tolerance keeps blank paper and scanner noise at 0, so two charts
    # don't look alike only because both are mostly white.
    a = np.asarray(grey.resize((HASH_SIZE + 1, HASH_SIZE), Image.LANCZOS), dtype=np.int16)
    return np.packbits((a[:, 1:] - a[:, :-1] > 4).flatten()).tobytes().hex()


def fingerprints(grey):
    """One hash per way the picture could have been turned or mirrored."""
    out = {}
    for flip in ('', 'mirrored'):
        base = grey.transpose(Image.FLIP_LEFT_RIGHT) if flip else grey
        for angle in (0, 90, 180, 270):
            name = ' '.join(p for p in (flip, f'rotated {angle}' if angle else '') if p) or 'same'
            out[name] = _hash(base.rotate(angle, expand=True))
    return out


def _is_photo(grey):
    """Charts and diagrams repeat shapes by design; only photographs, blots
    and micrographs are worth searching for copied areas."""
    counts = np.bincount(np.asarray(grey).flatten(), minlength=256)
    return counts.max() < counts.sum() * 0.35 and (counts > 0).sum() > 40


def copied_area(grey):
    """The area of a picture that also appears elsewhere in it, or None."""
    if not _is_photo(grey):
        return None
    small = grey.copy()
    small.thumbnail((COPY_MAX_DIM, COPY_MAX_DIM), Image.LANCZOS)
    a = np.asarray(small, dtype=np.float64)
    h, w = a.shape
    if h < BLOCK * 3 or w < BLOCK * 3:
        return None

    # Mean of each 4 x 4 cell, from running sums; 16 cells describe a block.
    s = np.pad(a.cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    cell = (s[4:, 4:] - s[:-4, 4:] - s[4:, :-4] + s[:-4, :-4]) / 16
    rows, cols = h - BLOCK + 1, w - BLOCK + 1
    desc = np.stack([cell[dy:dy + rows, dx:dx + cols]
                     for dy in (0, 4, 8, 12) for dx in (0, 4, 8, 12)], -1).reshape(-1, 16)
    pos = np.stack(np.mgrid[0:rows, 0:cols], -1).reshape(-1, 2)
    textured = desc.std(1) > 8
    desc, pos = desc[textured], pos[textured]
    if len(desc) < 5:
        return None

    # Identical areas sort next to each other.
    order = np.lexsort((desc // 6).T)
    desc, pos = desc[order], pos[order]
    sources, offsets = [], []
    for gap in (1, 2, 3, 4):
        d = pos[gap:] - pos[:-gap]
        hit = (np.abs(desc[gap:] - desc[:-gap]).max(1) <= 3) & (np.abs(d).max(1) >= MIN_OFFSET)
        start, d = pos[:-gap][hit], d[hit]
        back = ((d[:, 0] < 0) | ((d[:, 0] == 0) & (d[:, 1] < 0)))[:, None]
        sources.append(np.where(back, start + d, start))
        offsets.append(np.where(back, -d, d))
    src, off = np.concatenate(sources), np.concatenate(offsets)
    if not len(off):
        return None
    moves, which, votes = np.unique(off, axis=0, return_inverse=True, return_counts=True)
    best = votes.argmax()
    if votes[best] < MIN_VOTES:
        return None
    area = src[which.reshape(-1) == best]
    y0, x0 = area.min(0)
    y1, x1 = area.max(0) + BLOCK
    dy, dx = moves[best]

    def pct(x, y):
        return {'x': round(100 * int(x) / w), 'y': round(100 * int(y) / h)}
    return {
        'from': pct(x0, y0), 'to': pct(x0 + dx, y0 + dy),
        'size': {'width': round(100 * int(x1 - x0) / w), 'height': round(100 * int(y1 - y0) / h)},
    }


def software(img):
    """Editing or image-generating software named in the file, if any."""
    exif = img.getexif()
    xmp = img.info.get('XML:com.adobe.xmp') or img.info.get('xmp') or ''
    if isinstance(xmp, bytes):
        xmp = xmp.decode('utf-8', 'ignore')
    text = ' '.join(str(v) for v in (
        exif.get(305), exif.get(270), img.info.get('Software'), img.info.get('Description'),
        img.info.get('parameters'), xmp[:20000]) if v).lower()
    for kind, names in (('generated', GENERATORS), ('edited', EDITORS)):
        for name in names:
            if name in text:
                return {'kind': kind, 'name': name}
    # Stable Diffusion front ends write their settings under this key.
    if img.info.get('parameters'):
        return {'kind': 'generated', 'name': 'an image generator'}
    return None


def copyright_owner(image_bytes):
    """The copyright notice a camera or stock library wrote into the file."""
    img = Image.open(io.BytesIO(image_bytes))
    notice = img.getexif().get(33432) or img.info.get('Copyright')
    return str(notice).replace('\x00', ' ').strip() or None if notice else None


def inspect(image_bytes):
    img = Image.open(io.BytesIO(image_bytes))
    img.load()
    grey = _grey(img)
    return {
        'width': img.width, 'height': img.height,
        'fingerprints': fingerprints(grey),
        'copiedArea': copied_area(grey),
        'software': software(img),
    }
