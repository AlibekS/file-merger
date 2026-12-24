"""Генерация тестовых PDF: скан с фото, текстовый документ, зашифрованный и повреждённый файлы."""
import io, os, subprocess, sys, random
from PIL import Image, ImageDraw, ImageFilter
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader

out = sys.argv[1] if len(sys.argv) > 1 else 'tests/.tmp/fixtures'
os.makedirs(out, exist_ok=True)
random.seed(1)

def photo(w, h, seed):
    random.seed(seed)
    img = Image.new('RGB', (w // 8, h // 8))
    d = ImageDraw.Draw(img)
    for _ in range(60):
        x, y = random.randrange(w // 8), random.randrange(h // 8)
        r = random.randrange(10, 120)
        d.ellipse([x - r, y - r, x + r, y + r], fill=(random.randrange(256), random.randrange(256), random.randrange(256)))
    img = img.filter(ImageFilter.GaussianBlur(6)).resize((w, h), Image.BICUBIC)
    # «шум сканера»
    noise = Image.effect_noise((w, h), 18).convert('RGB')
    return Image.blend(img, noise, 0.12)

# 1. Скан: 300 DPI A4 цветные страницы
c = canvas.Canvas(f'{out}/scan.pdf', pagesize=A4)
for p in range(4):
    im = photo(2480, 3508, p)
    buf = io.BytesIO(); im.save(buf, 'JPEG', quality=92); buf.seek(0)
    c.drawImage(ImageReader(buf), 0, 0, width=A4[0], height=A4[1])
    c.showPage()
c.save()

# 2. Текстовый документ, 12 страниц
c = canvas.Canvas(f'{out}/text.pdf', pagesize=A4)
for p in range(12):
    c.setFont('Helvetica-Bold', 28); c.drawString(72, 760, f'Page {p + 1}')
    c.setFont('Helvetica', 11)
    for i in range(40):
        c.drawString(72, 720 - i * 16, f'Line {i}: lorem ipsum dolor sit amet, consectetur adipiscing elit {p}-{i}')
    c.showPage()
c.save()

# 3. Зашифрованный (пароль на открытие: secret)
subprocess.run(['qpdf', '--encrypt', 'secret', 'owner', '256', '--', f'{out}/text.pdf', f'{out}/locked.pdf'], check=True)

# 4. Повреждённый
with open(f'{out}/broken.pdf', 'wb') as f:
    f.write(b'%PDF-1.7\n' + os.urandom(4096))

# 5. Папка с вложенными файлами
os.makedirs(f'{out}/folder/sub', exist_ok=True)
import shutil
shutil.copy(f'{out}/text.pdf', f'{out}/folder/a.pdf')
shutil.copy(f'{out}/text.pdf', f'{out}/folder/sub/b.pdf')
open(f'{out}/folder/readme.txt', 'w').write('not a pdf')
print('ok')

# 6. Реалистичный скан документа: текст на «бумаге», 300 DPI, JPEG 85%
from PIL import ImageFont
def doc_scan(seed):
    random.seed(seed)
    w, h = 2480, 3508
    img = Image.new('RGB', (w, h), (246, 244, 236))
    d = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype('DejaVuSans.ttf', 42)
    except Exception:
        font = ImageFont.load_default()
    y = 200
    while y < h - 250:
        line = ' '.join(''.join(random.choice('абвгдежзиклмнопрстуфхцчшщэюя') for _ in range(random.randint(2, 9))) for _ in range(random.randint(6, 11)))
        d.text((200, y), line, fill=(30, 30, 40), font=font)
        y += 64
    d.rectangle([1500, 2900, 2200, 3300], outline=(20, 60, 160), width=6)
    noise = Image.effect_noise((w, h), 10).convert('RGB')
    return Image.blend(img, noise, 0.06).filter(ImageFilter.GaussianBlur(0.6))

c = canvas.Canvas(f'{out}/docscan.pdf', pagesize=A4)
for p in range(3):
    buf = io.BytesIO(); doc_scan(p).save(buf, 'JPEG', quality=85); buf.seek(0)
    c.drawImage(ImageReader(buf), 0, 0, width=A4[0], height=A4[1])
    c.showPage()
c.save()
print('docscan ok')

# 6. Документы Word: многостраничный текст с таблицей и альбомным разделом, RTF, повреждённый и «зашифрованный».
try:
    from docx import Document
    from docx.shared import Pt, Cm
    from docx.enum.section import WD_ORIENT, WD_SECTION
except ImportError:
    Document = None
if Document:
    wd = f'{out}/word'
    os.makedirs(f'{wd}/sub', exist_ok=True)
    d = Document()
    d.sections[0].header.paragraphs[0].text = 'Колонтитул PDF Studio'
    d.add_heading('Отчёт о проверке конвертации', 0)
    for i in range(40):
        d.add_heading(f'Раздел {i + 1}', 1) if i % 10 == 0 else None
        d.add_paragraph(f'Абзац {i + 1}. ' + 'Съешь же ещё этих мягких французских булок, да выпей чаю. ' * 6)
    t = d.add_table(rows=1, cols=3)
    t.style = 'Table Grid'
    t.rows[0].cells[0].text, t.rows[0].cells[1].text, t.rows[0].cells[2].text = '№', 'Наименование', 'Количество'
    for r in range(80):
        c = t.add_row().cells
        c[0].text, c[1].text, c[2].text = str(r + 1), f'Позиция {r + 1}', str((r * 7) % 13)
    s = d.add_section(WD_SECTION.NEW_PAGE)
    s.orientation = WD_ORIENT.LANDSCAPE
    s.page_width, s.page_height = s.page_height, s.page_width
    d.add_paragraph('Альбомная страница')
    d.save(f'{wd}/report.docx')

    d = Document()
    d.add_paragraph('Короткий документ')
    d.save(f'{wd}/sub/short.docx')

    with open(f'{wd}/letter.rtf', 'w') as f:
        f.write(r'{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}}\f0\fs24 Hello from RTF\par Second line\par}')
    with open(f'{wd}/broken.docx', 'wb') as f:
        f.write(b'this is not a docx file')
    # Зашифрованный docx — контейнер OLE (CFB) вместо zip.
    with open(f'{wd}/locked.docx', 'wb') as f:
        f.write(bytes([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) + b'\0' * 504)
    with open(f'{wd}/~$report.docx', 'wb') as f:
        f.write(b'lock file')

# 7. Документ для «PDF в Word»: кириллица, заголовок по центру, жирный текст, абзацы, рисунок,
#    вторая страница альбомная. Шрифты DejaVu (если есть в системе), иначе — Helvetica.
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.pagesizes import landscape
fonts = {'regular': 'Helvetica', 'bold': 'Helvetica-Bold'}
for path, key, name in [('/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf', 'regular', 'DejaVuSerif'),
                        ('/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf', 'bold', 'DejaVuSerif-Bold')]:
    if os.path.exists(path):
        pdfmetrics.registerFont(TTFont(name, path)); fonts[key] = name
cyr = fonts['regular'] != 'Helvetica'
c = canvas.Canvas(f'{out}/rich.pdf', pagesize=A4)
c.setTitle('Отчёт для конвертации' if cyr else 'Conversion report')
title = 'Отчёт о конвертации' if cyr else 'Conversion report'
c.setFont(fonts['bold'], 20); c.drawCentredString(A4[0] / 2, 780, title)
c.setFont(fonts['regular'], 11)
words = ('Первый абзац документа содержит обычный текст, который переносится по строкам ' if cyr else
         'The first paragraph contains ordinary text wrapped across several lines ') * 3
def wrap(text, width, font, size):
    out, line = [], ''
    for w in text.split():
        t = (line + ' ' + w).strip()
        if pdfmetrics.stringWidth(t, font, size) > width: out.append(line); line = w
        else: line = t
    return out + ([line] if line else [])
y = 740
for para in range(2):
    for ln in wrap(words + f'#{para + 1}.', A4[0] - 144, fonts['regular'], 11):
        c.drawString(72, y, ln); y -= 14
    y -= 12
c.setFont(fonts['bold'], 12); c.drawString(72, y, 'Важный вывод' if cyr else 'Key finding'); y -= 30
img = photo(600, 300, 7)
buf = io.BytesIO(); img.save(buf, 'JPEG', quality=85); buf.seek(0)
c.drawImage(ImageReader(buf), 72, y - 150, width=300, height=150); y -= 180
c.setFont(fonts['regular'], 11); c.drawString(72, y, 'Текст после рисунка' if cyr else 'Text after the picture')
c.showPage()
c.setPageSize(landscape(A4))
c.setFont(fonts['regular'], 14); c.drawString(72, 500, 'Альбомная страница' if cyr else 'Landscape page')
c.showPage()
c.save()
subprocess.run(['qpdf', '--encrypt', 'secret', 'owner', '256', '--', f'{out}/rich.pdf', f'{out}/rich-locked.pdf'], check=True)

# 8. Список с выступом (маркер на поле, перенесённые строки — под текстом), крупная схема на ~80% листа
#    с подписью под ней, и PDF только с паролем владельца (открывается без пароля, правка запрещена).
c = canvas.Canvas(f'{out}/layout.pdf', pagesize=A4)
c.setFont(fonts['regular'], 11)
item = ('Пункт списка с длинным текстом, который не помещается в одну строку и переносится ' if cyr else
        'A list item with long text that does not fit on one line and wraps ') * 2
y = 780
for n in range(2):
    lines = wrap(item + f'#{n + 1}.', A4[0] - 162, fonts['regular'], 11)
    c.drawString(72, y, '•')
    for ln in lines:
        c.drawString(90, y, ln); y -= 14
    y -= 6
c.showPage()
fig = photo(800, 1000, 11)
buf = io.BytesIO(); fig.save(buf, 'JPEG', quality=80); buf.seek(0)
c.drawImage(ImageReader(buf), 20, 90, width=A4[0] - 40, height=A4[1] - 110)
c.setFont(fonts['regular'], 11)
c.drawCentredString(A4[0] / 2, 60, 'Рис. 1. Схема архитектуры системы' if cyr else 'Figure 1. System architecture diagram')
c.showPage()
c.save()
subprocess.run(['qpdf', '--encrypt', '', 'owner-only', '256', '--modify=none', '--extract=n', '--',
                f'{out}/layout.pdf', f'{out}/owner-locked.pdf'], check=True)

# Повторяющийся логотип и длинный документ без сохранённых разрывов страниц
import docx
extra = f'{out}/extra'
os.makedirs(extra, exist_ok=True)
logo = photo(320, 160, 77)
buf = io.BytesIO(); logo.save(buf, 'JPEG', quality=90); buf.seek(0)
reader = ImageReader(buf)
c = canvas.Canvas(f'{extra}/logos.pdf', pagesize=A4)
for p in range(2):
    c.setFont('Helvetica', 12)
    for i in range(6):
        y = 760 - i * 110
        c.drawString(72, y, f'Row {i} on page {p + 1} with enough text to stay editable')
        c.drawImage(reader, 72, y - 70, width=120, height=60)
    c.showPage()
c.save()
d = docx.Document()
for i in range(600):
    d.add_paragraph(f'Paragraph-{i} ' + 'обычный текст документа, который переносится по строкам ' * (1 + i % 5))
t = d.add_table(rows=200, cols=2)
for i, r in enumerate(t.rows):
    r.cells[0].text = f'Row-{i}'
    r.cells[1].text = 'ячейка ' * (i % 9)
d.add_paragraph('The-End')
d.save(f'{extra}/long.docx')
