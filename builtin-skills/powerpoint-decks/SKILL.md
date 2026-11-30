---
name: powerpoint-decks
version: 1.0.0
tags: office, ppt, pptx, slide
description: 用 python-pptx 生成 .pptx 演示文稿：16:9 画布、封面/目录/内容页版式、表格图片、备注页，并用网格估算文字溢出。
when_to_use: 用户要做 PPT 课件、汇报材料、路演稿，或把大纲/文档变成可交付的 .pptx 时。
---

# PowerPoint 演示文稿（.pptx）

## 什么时候用

- 从大纲生成一份可直接放映的 `.pptx`。
- 把已有文档/Markdown 压缩成 8–15 页的汇报。
- 批量改模板里的文字、换图、统一字体。

不适用：需要复杂动画、切换效果、母版级设计的场景——python-pptx 只能写静态内容，动画要用户在 PowerPoint 里加，别承诺。

## 第一步：探测环境

```bash
py -c "import pptx, sys; print('python-pptx', pptx.__version__, sys.version.split()[0])" 2>&1 || echo "MISSING python-pptx"
```

缺库先问用户再装：`py -m pip install python-pptx`。

## 第二步：先定版式网格，再写内容

**先定网格再排版**是这类任务唯一的可靠办法：每页固定画布（16:9 = 13.333in × 7.5in），标题、正文、页码各占固定区域，内容长度按网格限制。不要用默认邮件合并式的占位符硬塞——默认模板是 4:3，改了画布尺寸后占位符位置不会跟着变。

```python
# tmp/build_pptx.py
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.util import Emu, Inches, Pt

OUT = "out/deck.pptx"
W, H = Inches(13.333), Inches(7.5)          # 16:9
MARGIN = Inches(0.7)
TITLE_TOP, TITLE_H = Inches(0.5), Inches(0.9)
BODY_TOP, BODY_H = Inches(1.6), Inches(5.3)

prs = Presentation()
prs.slide_width, prs.slide_height = W, H
blank = prs.slide_layouts[6]                 # 空白版式，全部自己布点

INK = RGBColor(0x1F, 0x23, 0x28)
MUTED = RGBColor(0x6B, 0x72, 0x80)
ACCENT = RGBColor(0x25, 0x63, 0xEB)
FONT = "Microsoft YaHei"

def textbox(slide, left, top, width, height, text, *, size=18, bold=False,
            color=INK, align=PP_ALIGN.LEFT, anchor=MSO_ANCHOR.TOP):
    box = slide.shapes.add_textbox(left, top, width, height)
    frame = box.text_frame
    frame.word_wrap = True
    frame.vertical_anchor = anchor
    paragraph = frame.paragraphs[0]
    paragraph.alignment = align
    run = paragraph.add_run()
    run.text = text
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color
    run.font.name = FONT
    return box

def bullets(slide, items, *, size=18, top=BODY_TOP, height=BODY_H):
    box = slide.shapes.add_textbox(MARGIN, top, W - MARGIN * 2, height)
    frame = box.text_frame
    frame.word_wrap = True
    for index, item in enumerate(items):
        paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
        paragraph.space_after = Pt(10)
        run = paragraph.add_run()
        run.text = f"·  {item}"
        run.font.size = Pt(size)
        run.font.name = FONT
        run.font.color.rgb = INK
    return box

def title_slide(title, subtitle):
    slide = prs.slides.add_slide(blank)
    band = slide.shapes.add_shape(1, 0, 0, W, Inches(0.16))
    band.fill.solid(); band.fill.fore_color.rgb = ACCENT; band.line.fill.background()
    textbox(slide, MARGIN, Inches(2.3), W - MARGIN * 2, Inches(1.3), title, size=40, bold=True)
    textbox(slide, MARGIN, Inches(3.7), W - MARGIN * 2, Inches(0.8), subtitle, size=18, color=MUTED)
    return slide

def content_slide(title, items, page):
    slide = prs.slides.add_slide(blank)
    textbox(slide, MARGIN, TITLE_TOP, W - MARGIN * 2, TITLE_H, title, size=28, bold=True)
    line = slide.shapes.add_shape(1, MARGIN, Inches(1.42), Inches(1.2), Inches(0.05))
    line.fill.solid(); line.fill.fore_color.rgb = ACCENT; line.line.fill.background()
    bullets(slide, items)
    textbox(slide, W - MARGIN - Inches(0.8), H - Inches(0.6), Inches(0.8), Inches(0.4),
            str(page), size=11, color=MUTED, align=PP_ALIGN.RIGHT)
    return slide

OUTLINE = [
    ("为什么现在做", ["三个成本项同时上升", "手工流程已到瓶颈", "同类方案验证过"]),
    ("方案", ["统一入口", "分阶段上线", "每一步可回退"]),
    ("结果", ["周期从 5 天到 1 天", "错误率下降 70%"]),
]

title_slide("把重复工作交给自动化", "2026 年度汇报 · Pilot")
for page, (title, items) in enumerate(OUTLINE, start=2):
    slide = content_slide(title, items, page)
    slide.notes_slide.notes_text_frame.text = f"讲稿：{title}——先讲结论，再讲证据。"

import os
os.makedirs(os.path.dirname(OUT), exist_ok=True)
prs.save(OUT)
print("saved", OUT, os.path.getsize(OUT), "bytes", "slides", len(prs.slides))
```

## 常见元素

### 表格

```python
rows, cols = len(data) + 1, len(data[0])
shape = slide.shapes.add_table(rows, cols, MARGIN, BODY_TOP, W - MARGIN * 2, Inches(3))
table = shape.table
for r, row in enumerate([headers, *data]):
    for c, value in enumerate(row):
        table.cell(r, c).text = str(value)
```

表格行高由内容撑开，内容多时把字号降到 12–14pt，别让表格溢出到页脚。

### 图片

```python
pic = slide.shapes.add_picture("out/chart.png", MARGIN, BODY_TOP)
# 等比缩放到版心内，避免盖住标题
max_w, max_h = W - MARGIN * 2, BODY_H
scale = min(max_w / pic.width, max_h / pic.height, 1)
pic.width, pic.height = int(pic.width * scale), int(pic.height * scale)
```

### 备注页

`slide.notes_slide.notes_text_frame.text = "讲稿…"`，放映时不显示，导出讲义时可见。

## 第三步：读回验证（交付前必做）

```python
# tmp/check_pptx.py
from pptx import Presentation
from pptx.util import Emu
import sys

prs = Presentation(sys.argv[1])
print("size:", round(prs.slide_width / 914400, 2), "x", round(prs.slide_height / 914400, 2), "in")
for i, slide in enumerate(prs.slides, start=1):
    texts = [s.text_frame.text for s in slide.shapes if s.has_text_frame and s.text_frame.text.strip()]
    title = texts[0][:30] if texts else "(无文字)"
    overflow = []
    for shape in slide.shapes:
        if shape.has_text_frame and shape.text_frame.text.strip():
            # 粗略溢出估算：按字号与框宽估行数，超过框高就报出来人工看一眼
            size = max((r.font.size.pt for p in shape.text_frame.paragraphs for r in p.runs if r.font.size), default=18)
            chars_per_line = max(1, int(shape.width / Emu(1) / (size * 12700 * 0.55)))
            lines = sum(max(1, -(-len(p.text) // chars_per_line)) for p in shape.text_frame.paragraphs)
            if lines * size * 1.25 * 12700 > shape.height:
                overflow.append(shape.text_frame.text[:20])
    print(f"{i:02d} {len(slide.shapes)} shapes | {title}" + (f" | 可能溢出: {overflow}" if overflow else ""))
assert len(prs.slides) == 1 + len(sys.argv[3:]) or len(prs.slides) >= 2, "页数异常"
```

```bash
py tmp/check_pptx.py out/deck.pptx
```

溢出检查只是筛查：报出来的页要真的看一眼（导出 PNG 或在 PowerPoint 里翻），不要只看断言通过。

## 坑

1. **默认模板是 4:3**：`Presentation()` 之后必须设 `slide_width/slide_height`，否则 16:9 的坐标全偏。改了尺寸要用空白版式重新布点。
2. **占位符不会自适应**：`slide_layouts[0]` 的标题占位符位置是为 4:3 排的，改画布后不要用它。
3. **中文字体**：`run.font.name = "Microsoft YaHei"` 只对西文生效的旧版本要同时设 `run.font._element.rPr` 的 `ea` 字体；python-pptx 1.x 设一次通常够，但导出后要抽查一页。
4. **文本框不自动缩字号**：没有 `fit_text` 的可靠实现，靠网格限制每页字数（正文每行 ≤ 28 个中文字，每页 ≤ 6 行）。
5. **图片比例**：只设 `width` 会拉变形，必须按原比例算 height。
6. **形状编号**：`add_shape(1, …)` 的 1 是矩形 MSO_SHAPE.RECTANGLE，别用魔法数字写装饰线。

## 收尾

交付时给：文件路径、页数、每页标题清单、需要人工确认的页（溢出筛查命中的）。

---

Powered by Pilot
