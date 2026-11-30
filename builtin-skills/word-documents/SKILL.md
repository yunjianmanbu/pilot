---
name: word-documents
version: 1.0.0
tags: office, word, docx
description: 用 python-docx 生成与修改 .docx：标题层级、表格、页眉页脚页码、图片、中文字体，并在交付前读回验证结构。
when_to_use: 用户要生成或改写 Word 文档、把 Markdown/表格/数据变成 .docx、批量填模板或检查文档结构时。
---

# Word 文档（.docx）

## 什么时候用

- 要交付 `.docx` 成品：报告、方案、合同、说明文档、带表格的清单。
- 要把已有 Markdown、CSV、JSON 数据整理成排版好的 Word。
- 要检查一份 Word 的结构（标题层级、段落数、表格数、图片数）。

不要用本技能写"Word 里根本不存在的格式"：分栏、页眉图片、目录页码这类高级排版，先确认 python-docx 能表达；不能表达就如实告诉用户「这部分需要 Word 里手工确认」。

## 第一步：探测环境

Windows 用 `py`，macOS/Linux 用 `python3`。先探测再写脚本，不要假设库已装：

```bash
py -c "import docx, sys; print('python-docx', docx.__version__, sys.version.split()[0])" 2>&1 || echo "MISSING python-docx"
```

缺库时**先问用户**再装（装依赖会联网、会改环境）：

```bash
py -m pip install python-docx
```

## 第二步：写脚本到 tmp/，不要一行行敲 Python

把生成逻辑写成工作区 `tmp/` 下的脚本再运行，方便改、方便复跑、方便把脚本一起交付给用户。路径用变量，别写死。

```python
# tmp/build_docx.py
from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

OUT = "out/report.docx"

doc = Document()

# 中文字体：西文设 font.name，中文必须再设 w:eastAsia，否则 Word 里显示成默认宋体
normal = doc.styles["Normal"]
normal.font.name = "Calibri"
normal.font.size = Pt(10.5)
normal.element.rPr.rFonts.set(qn("w:eastAsia"), "宋体")

doc.add_heading("项目周报", level=0)          # 文档标题
doc.add_paragraph("2026-11-30 · 作者：Pilot")

doc.add_heading("本周进展", level=1)          # 标题层级用 add_heading，不要手动放大字号
for item in ["完成接口联调", "修复 3 个线上问题", "输出验收清单"]:
    doc.add_paragraph(item, style="List Bullet")

doc.add_heading("关键指标", level=1)
table = doc.add_table(rows=1, cols=3)
table.style = "Table Grid"
table.alignment = WD_TABLE_ALIGNMENT.CENTER
header = table.rows[0].cells
for cell, text in zip(header, ["指标", "本周", "环比"]):
    cell.text = text
    cell.paragraphs[0].runs[0].bold = True
for row in [("请求数", "12.4 万", "+8%"), ("错误率", "0.12%", "-0.03pp")]:
    cells = table.add_row().cells
    for cell, text in zip(cells, row):
        cell.text = text

# 图片按版心宽度插入并居中
# doc.add_picture("out/chart.png", width=Cm(15))
# doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER

def add_page_number(paragraph):
    """footer 里插入 PAGE 域；Word 打开后才显示真实页码。"""
    run = paragraph.add_run()
    begin = OxmlElement("w:fldChar"); begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText"); instr.set(qn("xml:space"), "preserve"); instr.text = "PAGE"
    end = OxmlElement("w:fldChar"); end.set(qn("w:fldCharType"), "end")
    for node in (begin, instr, end):
        run._r.append(node)

footer = doc.sections[0].footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
add_page_number(footer)

import os
os.makedirs(os.path.dirname(OUT), exist_ok=True)
doc.save(OUT)
print("saved", OUT, os.path.getsize(OUT), "bytes")
```

运行：

```bash
py tmp/build_docx.py
```

## 常见改造

### 改现有文档

```python
doc = Document("in/模板.docx")
doc.paragraphs[0].text = "新的标题"        # 只改文字，样式保留
for run in doc.paragraphs[1].runs:         # 局部改样式
    run.font.bold = True
doc.save("out/改好.docx")
```

- **先复制一份再改**（`shutil.copy2`），python-docx 保存会重写整个文件。
- 改别人的文档时先读结构（段落文本、样式名、表格数）再决定改哪里，不要按段落下标硬改。

### 目录（TOC）

python-docx **不能**生成目录内容，只能插入域；用户打开 Word 按 F9 才更新：

```python
paragraph = doc.add_paragraph()
run = paragraph.add_run()
fld = OxmlElement("w:fldSimple")
fld.set(qn("w:instr"), 'TOC \\o "1-3" \\h \\z \\u')
paragraph._p.append(fld)
```

交付时要在回复里说明「目录需在 Word 中右键更新域」。

### 页眉页脚 / 分节

`sections[0].header.paragraphs[0]`、`footer.paragraphs[0]` 直接写文字。多节文档要对每个 `section` 处理；`section.different_first_page_header_footer = True` 可让首页不同。

### 列表

用内置样式 `List Bullet` / `List Number`，不要手写 "1. "。需要多级时用 `List Number 2`。

## 第三步：读回验证（每次交付前必做）

不要只看「脚本没报错」：

```python
# tmp/check_docx.py
from docx import Document
import sys

path = sys.argv[1]
doc = Document(path)
text = "\n".join(p.text for p in doc.paragraphs)
headings = [p.text for p in doc.paragraphs if p.style.name.startswith("Heading")]
print("paragraphs:", len(doc.paragraphs))
print("headings:", headings)
print("tables:", len(doc.tables), "images:", len(doc.inline_shapes))
print("chars:", len(text))
assert doc.paragraphs, "空文档"
assert headings, "没有标题层级"
assert "应出现的关键词" in text, "正文缺少预期内容"
```

```bash
py tmp/check_docx.py out/report.docx
```

## 坑（都是真踩过的）

1. **中文字体不生效**：只设 `font.name` 不管用，必须 `rPr.rFonts.set(qn('w:eastAsia'), '宋体')`；标题样式（Heading 1 等）也要单独设。
2. **默认模板是 Letter/A4 混合**：`doc.sections[0].page_width/page_height` 明确设成 `Cm(21)/Cm(29.7)` 才是 A4。
3. **表格列宽**：python-docx 设 `cell.width` 常被 Word 自动布局覆盖，要同时关掉自动布局：
   `table.autofit = False` 且给每列设 `table.columns[i].width`。
4. **图片不显示**：路径相对当前工作目录，不是脚本目录；用绝对路径或 `Path(__file__).parent` 推导。
5. **.doc 不是 .docx**：python-docx 打不开老的 `.doc`，需要先让用户用 Word/LibreOffice 另存为 `.docx`，不要假装能处理。
6. **交付文件名**用中文没问题，但脚本里读文件时 Windows 要避免 `print` 到控制台的编码问题（脚本开头可加 `# -*- coding: utf-8 -*-`，通常不必）。

## 收尾

- 交付物的绝对路径 + 文件大小 + 结构摘要（几个标题、几张表、几张图）。
- 需要用户手动做的（更新目录域、检查分页位置）单独列出来。

---

Powered by Pilot
