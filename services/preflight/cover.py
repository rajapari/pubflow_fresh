"""Print cover for an issue: back, spine and front on one sheet, with bleed,
crop marks and fold marks. The spine's width comes from the number of pages
and the thickness of the paper."""
import pymupdf

MM = 72 / 25.4
SLUG = 10          # mm round the bleed, for the marks
COVER_BOARD = 0.3  # mm per cover board (about 300 gsm)
MIN_SPINE_TEXT = 5  # mm; printers won't set type on less
BLACK = (0, 0, 0, 1)
GREY = (0, 0, 0, 0.35)


def spine_width(pages, caliper_um):
    """Millimetres: one leaf carries two pages."""
    return round((pages + 1) // 2 * caliper_um / 1000 + 2 * COVER_BOARD, 1)


class _Text:
    """Text in fonts that get embedded, in black ink only."""

    def __init__(self):
        self.regular, self.bold, self.other = pymupdf.Font('helv'), pymupdf.Font('hebo'), pymupdf.Font('cjk')
        self.missing = set()

    def _check(self, text, font):
        for ch in text:
            if not ch.isspace() and not font.has_glyph(ord(ch)) and not self.other.has_glyph(ord(ch)):
                self.missing.add(ch)

    def box(self, page, rect, text, size, bold=False, smallest=8):
        """Wrapped text, made smaller until it fits."""
        font = self.bold if bold else self.regular
        self._check(text, font)
        while True:
            w = pymupdf.TextWriter(page.rect, color=BLACK)
            try:
                left = w.fill_textbox(rect, text, font=font, fontsize=size, warn=None)
            except ValueError:  # a word wider than the box
                left = True
            if not left or size <= smallest:
                w.write_text(page)
                return
            size -= 1

    def spine(self, page, x0, x1, top, bottom, text):
        """One line down the spine, read with the head tilted right."""
        self._check(text, self.bold)
        size = min(14, (x1 - x0) * 0.55)
        while size > 5 and self.bold.text_length(text, size) > bottom - top:
            size -= 0.5
        pivot = pymupdf.Point((x0 + x1) / 2 - size * 0.33, top)
        w = pymupdf.TextWriter(page.rect, color=BLACK)
        w.append(pivot, text, font=self.bold, fontsize=size)
        w.write_text(page, morph=(pivot, pymupdf.Matrix(-90)))
        return self.bold.text_length(text, size) <= bottom - top


def make_cover(o, image=None):
    """o: pages, caliperUm, trimWidthMm, trimHeightMm, bleedMm, journal,
    issueLine, issueTitle, issn. Returns (pdf bytes, report)."""
    warnings = []
    tw, th, bleed = float(o['trimWidthMm']), float(o['trimHeightMm']), float(o['bleedMm'])
    spine = spine_width(int(o['pages']), float(o['caliperUm']))
    off = SLUG + bleed
    full_w, full_h = 2 * tw + spine + 2 * off, th + 2 * off

    doc = pymupdf.open()
    page = doc.new_page(width=full_w * MM, height=full_h * MM)

    def rect(x0, y0, x1, y1):  # mm from the top left of the trimmed sheet
        return pymupdf.Rect((x0 + off) * MM, (y0 + off) * MM, (x1 + off) * MM, (y1 + off) * MM)

    front_x = tw + spine
    if image:
        # Fill the front and its bleed, cropping whatever doesn't fit.
        target = rect(front_x, -bleed, front_x + tw + bleed, th + bleed)
        try:
            pix = pymupdf.Pixmap(image)
            scale = max(target.width / pix.width, target.height / pix.height)
            iw, ih = pix.width * scale, pix.height * scale
            art = pymupdf.open()
            sheet = art.new_page(width=target.width, height=target.height)
            x, y = (target.width - iw) / 2, (target.height - ih) / 2
            sheet.insert_image(pymupdf.Rect(x, y, x + iw, y + ih), stream=image)
            page.show_pdf_page(target, art, 0)
            dpi = round(72 / scale)
            if dpi < 300:
                warnings.append(f'The cover picture prints at {dpi} dpi; 300 is the usual minimum')
            if pix.n - pix.alpha != 4:
                warnings.append('The cover picture is RGB; ask the printer whether they need CMYK')
        except Exception:  # noqa: BLE001 — unsupported or damaged picture
            warnings.append('The cover picture could not be read (use PNG or JPEG)')
            image = None

    text = _Text()
    journal, line = o['journal'], o['issueLine']
    if not image:
        m = min(20, tw * 0.1)
        text.box(page, rect(front_x + m, th * 0.15, front_x + tw - m, th * 0.45), journal, 36, bold=True)
        text.box(page, rect(front_x + m, th * 0.47, front_x + tw - m, th * 0.53), line, 16)
        if o.get('issueTitle'):
            text.box(page, rect(front_x + m, th * 0.55, front_x + tw - m, th * 0.75), o['issueTitle'], 22)
        warnings.append('No cover picture has been uploaded, so the front is type only')
    if o.get('issn'):
        text.box(page, rect(15, th - 22, tw - 15, th - 12), f"ISSN {o['issn']}", 10)

    if spine >= MIN_SPINE_TEXT:
        r = rect(tw, 15, tw + spine, th - 15)
        if not text.spine(page, r.x0, r.x1, r.y0, r.y1, f'{journal}   {line}'):
            warnings.append('The journal name is too long for the spine')
    else:
        warnings.append(f'The spine is only {spine} mm, too thin for lettering')
    if text.missing:
        warnings.append('Some letters could not be drawn: ' + ' '.join(sorted(text.missing)[:10]))

    # Crop marks stop short of the bleed; fold marks are dashed.
    xs, ys = [off, off + 2 * tw + spine], [off, off + th]
    reach = SLUG - 3
    for x in xs:
        for y0, y1 in ((0, reach), (full_h - reach, full_h)):
            page.draw_line((x * MM, y0 * MM), (x * MM, y1 * MM), color=BLACK, width=0.3)
    for y in ys:
        for x0, x1 in ((0, reach), (full_w - reach, full_w)):
            page.draw_line((x0 * MM, y * MM), (x1 * MM, y * MM), color=BLACK, width=0.3)
    for x in (off + tw, off + tw + spine):
        for y0, y1 in ((0, reach), (full_h - reach, full_h)):
            page.draw_line((x * MM, y0 * MM), (x * MM, y1 * MM), color=GREY, width=0.3, dashes='[2] 0')

    page.set_trimbox(pymupdf.Rect(off * MM, off * MM, (full_w - off) * MM, (full_h - off) * MM))
    page.set_bleedbox(pymupdf.Rect(SLUG * MM, SLUG * MM, (full_w - SLUG) * MM, (full_h - SLUG) * MM))
    doc.set_metadata({'title': f'{journal}, {line}: cover'})
    doc.subset_fonts()
    return doc.tobytes(garbage=3, deflate=True), {
        'spineMm': spine, 'widthMm': round(2 * tw + spine, 1), 'heightMm': th, 'bleedMm': bleed, 'warnings': warnings,
    }
