import base64
import io

import numpy as np
import pytest
from PIL import Image, ImageDraw

from forensics import copied_area, fingerprints, inspect
from server import app


def photo(seed, size=(300, 240)):
    """Smooth random texture, like a micrograph."""
    rng = np.random.default_rng(seed)
    small = rng.integers(0, 255, (size[1] // 6, size[0] // 6), dtype=np.uint8)
    return Image.fromarray(small).resize(size, Image.BICUBIC)


def distance(a, b):
    x, y = int(a, 16), int(b, 16)
    return bin(x ^ y).count('1') / max(bin(x).count('1') + bin(y).count('1'), 1)


def png(img):
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    return buf.getvalue()


def test_same_picture_recompressed_and_turned():
    img = photo(1)
    buf = io.BytesIO()
    img.resize((200, 160)).save(buf, 'JPEG', quality=70)
    prints = fingerprints(img)
    copy = fingerprints(Image.open(buf).convert('L'))
    assert distance(prints['same'], copy['same']) < 0.1
    turned = fingerprints(img.rotate(90, expand=True))
    assert min(distance(v, prints['same']) for v in turned.values()) < 0.1


def test_different_pictures_differ():
    a, b = fingerprints(photo(1)), fingerprints(photo(2))
    assert min(distance(v, a['same']) for v in b.values()) > 0.25


@pytest.mark.parametrize('seed', range(4))
def test_copied_area(seed):
    img = photo(seed)
    assert copied_area(img) is None
    img.paste(img.crop((20, 20, 90, 80)), (180, 140))
    found = copied_area(img)
    assert found and abs(found['from']['x'] - 7) <= 4 and abs(found['to']['x'] - 60) <= 4


def test_charts_are_not_searched_for_copies():
    img = Image.new('L', (300, 200), 255)
    d = ImageDraw.Draw(img)
    for x in range(20, 280, 40):
        d.rectangle((x, 60, x + 20, 180), fill=80)
    assert copied_area(img) is None


def test_software_tag():
    exif = Image.Exif()
    exif[305] = 'Adobe Photoshop 25.0'
    buf = io.BytesIO()
    photo(3).save(buf, 'JPEG', exif=exif)
    assert inspect(buf.getvalue())['software'] == {'kind': 'edited', 'name': 'photoshop'}


def test_route():
    client = app.test_client()
    res = client.post('/inspect', json={'image': base64.b64encode(png(photo(1))).decode()})
    assert res.status_code == 200 and res.json['width'] == 300
    assert client.post('/inspect', json={'image': 'bm90IGFuIGltYWdl'}).status_code == 400
