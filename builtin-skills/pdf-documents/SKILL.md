---
name: pdf-documents
version: 1.0.0
tags: office, pdf, document
description: 生成、合并、拆分、提取与检查 PDF：pypdf 做页面操作、PyMuPDF 做渲染与文本抽取、reportlab 生成中文 PDF，并逐页验证。
when_to_use: 用户要合并/拆分/删除 PDF 页面、提取文字或表格、给 PDF 加水印、把图片或文本生成 PDF、检查 PDF 页数与内容时。
---

# PDF 文档

## 什么时候用

- 页面级操作：合并、拆分、抽取指定页、旋转、加密/解密、加页码或水印。
- 内容提取：文字、图片、每页尺寸、扫描件判断。
- 生成：把文本/图片/表格做成 PDF。

不适用：需要精确还原复杂排版的「Word 转 PDF」——这要排版引擎（LibreOffice / Word / LaTeX），本机没有就先确认，别用 reportlab 硬拼出难看的版面。

## 第一步：探测环境（按需选库，不要全装）

```bash
py - <<'PY'
for mod in ("pypdf", "fitz", "reportlab"):
    try:
        m = __import__(mod)
        print(mod, "OK", getattr(m, "__version__", ""))
    except Exception as e:
        print(mod, "MISSING", type(e).__name__)
PY
```

- `pypdf`：页面级操作（合并/拆分/旋转/加密/元数据），纯 Python，首选。
- `fitz`（PyMuPDF）：渲染成图片、抽取文本块/坐标、判断是否扫描件，速度快。
- `reportlab`：从零生成 PDF，中文要注册 CID 字体。

缺库先问用户再装：

```bash
py -m pip install pypdf
py -m pip install pymupdf
py -m pip install reportlab
```

## 页面操作（pypdf）

```python
# tmp/pdf_ops.py
import os
from pypdf import PdfReader, PdfWriter

SRC = "in/input.pdf"
OUT = "out/result.pdf"
reader = PdfReader(SRC)
print("pages:", len(reader.pages), "encrypted:", reader.is_encrypted)

writer = PdfWriter()
for page in reader.pages:
    writer.add_page(page)

# 旋转一页（顺时针 90 度）
# writer.pages[0].rotate(90)

# 合并另一个文件
# other = PdfReader("in/other.pdf")
# for page in other.pages:
#     writer.add_page(page)

# 只保留 1-3 页
# writer = PdfWriter()
# for page in reader.pages[:3]:
#     writer.add_page(page)

# 加密（写出后打开需要密码）
# writer.encrypt("user-pass")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "wb") as handle:
    writer.write(handle)
print("saved", OUT, os.path.getsize(OUT), "bytes")
```

拆分每一页（批量交付时用）：

```python
from pypdf import PdfReader, PdfWriter
reader = PdfReader("in/input.pdf")
for index, page in enumerate(reader.pages, start=1):
    writer = PdfWriter()
    writer.add_page(page)
    with open(f"out/page-{index:02d}.pdf", "wb") as handle:
        writer.write(handle)
```

## 提取文本与判断扫描件（PyMuPDF）

```python
import fitz  # PyMuPDF

doc = fitz.open("in/input.pdf")
text_chars = 0
for page in doc:
    text = page.get_text("text")
    text_chars += len(text.strip())
print("pages:", doc.page_count, "text chars:", text_chars)
print("likely scanned:", text_chars < doc.page_count * 40)   # 每页不到 40 字符基本是扫描件
print("page size(pt):", doc[0].rect.width, "x", doc[0].rect.height)
```

扫描件要做 OCR 时**不要自己假装能识别**：先检查系统里有没有 `tesseract`，没有就问用户是否安装；也可以把页面渲染成 PNG 交给用户确认。

渲染预览（交付前肉眼检查排版）：

```python
import fitz
doc = fitz.open("out/result.pdf")
for index in (0, min(1, doc.page_count - 1)):
    pix = doc[index].get_pixmap(dpi=110)
    pix.save(f"out/preview-{index + 1}.png")
```

## 生成 PDF（reportlab，中文可用）

```python
# tmp/make_pdf.py
import os
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas

OUT = "out/simple.pdf"
pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))   # 内置 CID 中文字体，无需字体文件

os.makedirs(os.path.dirname(OUT), exist_ok=True)
c = canvas.Canvas(OUT, pagesize=A4)
width, height = A4
c.setFont("STSong-Light", 20)
c.drawString(72, height - 90, "项目验收报告")
c.setFont("STSong-Light", 12)
y = height - 140
for line in ["一、范围", "二、结论", "三、遗留问题"]:
    c.drawString(72, y, line)
    y -= 24
c.showPage()
c.save()
print("saved", OUT, os.path.getsize(OUT), "bytes")
```

图片转 PDF（每张一页，按页面比例缩放）：

```python
from PIL import Image
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

c = canvas.Canvas("out/images.pdf", pagesize=A4)
width, height = A4
for path in ["out/1.jpg", "out/2.jpg"]:
    with Image.open(path) as img:
        w, h = img.size
    scale = min((width - 72) / w, (height - 72) / h)
    c.drawImage(path, 36, (height - h * scale) / 2, w * scale, h * scale)
    c.showPage()
c.save()
```

## 第三步：读回验证（交付前必做）

```python
# tmp/check_pdf.py
import sys
import fitz
from pypdf import PdfReader

path = sys.argv[1]
reader = PdfReader(path)
doc = fitz.open(path)
print("pages:", len(reader.pages), "encrypted:", reader.is_encrypted)
assert len(reader.pages) > 0, "空 PDF"
texts = [page.get_text("text").strip() for page in doc]
print("chars per page:", [len(t) for t in texts][:10])
if sum(len(t) for t in texts) == 0:
    print("WARNING: 没有可提取文字，可能是扫描件或图片页")
print("first line:", (texts[0].splitlines() or [""])[0][:60])
```

```bash
py tmp/check_pdf.py out/result.pdf
```

页数、加密状态、可提取文字三条必须核对；合并/拆分任务还要核对**页面顺序**（抽查第一页和最后一页的文本）。

## 坑

1. **中文乱码**：reportlab 用默认 Helvetica 写中文会变成方块/乱码，必须注册 CID 字体（上面 `STSong-Light`）。
2. **加密 PDF**：`reader.is_encrypted` 为真时先 `reader.decrypt(password)`；没有密码就停下来问用户，别暴力尝试。
3. **页面尺寸不统一**：合并不同尺寸的 PDF，页面会保持各自尺寸；要统一就按目标页 `set_cropbox` 或先渲染成图片再排版。
4. **表格提取**：PyMuPDF 的 `page.find_tables()` 可以取表，但合并单元格/跨页表格经常错行；结果要回读核对，别直接当准确数据交付。
5. **扫描件没有文本层**：`get_text()` 返回空不是文件坏了，是图片页。不要用「提取到 0 字符」判定文件无效。
6. **`.pdf` 后缀不代表内容**：有的「PDF」其实是 HTML 或图片改后缀，先看文件头 `%PDF-`。
7. **签名/表单**：pypdf 会破坏数字签名；需要保留签名时不要写回原文件，另存副本并告知用户签名失效。

## 收尾

交付时给：页数、是否加密、是否可提取文字、每页尺寸、以及需要用户确认的页（扫描件/表格）。

---

Powered by Pilot
