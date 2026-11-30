#!/usr/bin/env python3
"""Regenerates test/fixtures/*.pdf. Deterministic (reportlab invariant mode, no timestamps).
   python3 test/make-fixtures.py        needs: reportlab, pillow, a TTF font (DejaVu Sans)"""
import io, os, sys
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from PIL import Image, ImageDraw, ImageFont
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'fixtures')
os.makedirs(OUT, exist_ok=True)
FONT = next((p for p in ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
                         '/usr/share/fonts/dejavu/DejaVuSans.ttf'] if os.path.exists(p)), None)
if not FONT: sys.exit('DejaVuSans.ttf not found')

PROSE = [
  'The river was low that morning, and the ford could be crossed without wetting a saddle.',
  'Nobody on the far bank had yet agreed what the signal meant, so each company waited.',
  'By noon the dust had settled on the road and the first wagons began to move again.',
]
TABLE = [('Item', 'Count', 'Cost'), ('Rope', '12', '4.50'), ('Lantern', '3', '18.00'), ('Biscuit', '240', '31.20')]
SCAN = [
  'A page that is only a picture of words.',
  'There is no text layer here at all,',
  'so the words must be read from pixels.',
]

UNI = ['Caf\u00e9, na\u00efve, Zo\u00eb \u2014 \u201cquoted\u201d words.', 'The o\ufb03ce \ufb01le \ufb02ow was e\ufb00ective.']

def unicode_page(c):
    pdfmetrics.registerFont(TTFont('DejaVu', FONT))
    c.setFont('DejaVu', 14); y = 700
    for ln in UNI: c.drawString(72, y, ln); y -= 22
    c.showPage()

def text_page(c, title, lines, table=None):
    c.setFont('Helvetica-Bold', 16); c.drawString(72, 720, title)
    c.setFont('Helvetica', 12); y = 690
    for ln in lines: c.drawString(72, y, ln); y -= 18
    if table:
        y -= 18
        for row in table:
            for x, cell in zip((72, 250, 340), row): c.drawString(x, y, cell)
            y -= 16
    c.showPage()

def scan_image(lines):
    img = Image.new('L', (1700, 2200), 255)          # 200 dpi letter, grayscale
    d = ImageDraw.Draw(img); f = ImageFont.truetype(FONT, 44)
    y = 300
    for ln in lines: d.text((200, y), ln, font=f, fill=0); y += 80
    buf = io.BytesIO(); img.save(buf, 'PNG'); buf.seek(0); return buf

def scan_page(c, lines):
    c.drawImage(ImageReader(scan_image(lines)), 0, 0, width=612, height=792); c.showPage()

def make(name, pages):
    c = canvas.Canvas(os.path.join(OUT, name), pagesize=letter, invariant=1, pageCompression=0)
    c.setTitle(name); c.setAuthor('archiveo test fixture'); 
    for p in pages: p(c)
    c.save()

make('text.pdf', [lambda c: text_page(c, 'Fixture one', PROSE), lambda c: text_page(c, 'Supplies', ['Quantities for the crossing:'], TABLE)])
make('scan.pdf', [lambda c: scan_page(c, SCAN)])
make('mixed.pdf', [lambda c: text_page(c, 'Fixture mixed', PROSE[:2]), lambda c: scan_page(c, SCAN), lambda c: text_page(c, 'Last page', PROSE[2:])])
make('unicode.pdf', [unicode_page])
print('wrote', sorted(os.listdir(OUT)))
