---
name: markdown-docs
version: 1.0.0
tags: office, markdown, docs, pandoc
description: 写、校验与转换 Markdown：标题层级与锚点检查、链接与代码围栏校验、用 pandoc 转 docx/pdf/pptx，并读回验证转换结果。
when_to_use: 用户要写 README/说明文档/技术方案、把 Markdown 转成 Word 或 PDF、检查文档结构与死链、整理一批 .md 文件时。
---

# Markdown 文档

## 什么时候用

- 从零写 `README.md`、方案、教程、变更说明。
- 把 Markdown 转成 `.docx` / `.pdf` / `.pptx` 交付。
- 检查已有文档：标题跳级、死链、重复标题、代码围栏没闭合。

不适用：需要像素级排版的成品（合同封面、海报），Markdown 不是排版语言，转 Word 后仍要人工检查分页。

## 写作基线（交付前先满足这几条）

1. **标题不跳级**：`#` 只有一个（文档标题），正文从 `##` 开始，逐级下探。
2. **每节先给结论**：读者只看每段第一句也能读懂。
3. **代码块标语言**：` ```bash ` / ` ```python `，否则高亮和转 PDF 都会退化。
4. **链接用绝对或仓库相对路径**，不写「点这里」。
5. **表格不超 6 列**，超了拆表或改成列表——Word 里会被压变形。
6. **一条命令一行**，把工作目录写进命令（`cd path && cmd`）。

## 第三步之前先校验结构

把检查写成脚本，不要靠肉眼：

```python
# tmp/check_md.py
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
lines = text.splitlines()

issues = []
in_fence = False
fence_lang_missing = 0
headings = []          # (level, text, line_no)
for number, line in enumerate(lines, start=1):
    if line.strip().startswith("```"):
        in_fence = not in_fence
        if line.strip() == "```" and not in_fence:
            fence_lang_missing += 1
        continue
    if in_fence:
        continue
    match = re.match(r"^(#{1,6})\s+(.*)", line)
    if match:
        headings.append((len(match.group(1)), match.group(2).strip(), number))

if in_fence:
    issues.append("有未闭合的代码围栏")

h1 = [h for h in headings if h[0] == 1]
if len(h1) != 1:
    issues.append(f"一级标题应恰好 1 个，实际 {len(h1)} 个")

for previous, current in zip(headings, headings[1:]):
    if current[0] - previous[0] > 1:
        issues.append(f"第 {current[2]} 行标题跳级：H{previous[0]} → H{current[0]}")

seen_titles = {}
for level, title, number in headings:
    key = re.sub(r"\s+", " ", title).strip().lower()
    if key in seen_titles and level <= 2:
        issues.append(f"重复标题「{title}」（第 {seen_titles[key]} 行与第 {number} 行）")
    seen_titles.setdefault(key, number)

for number, line in enumerate(lines, start=1):
    if in_fence:
        continue
    for match in re.finditer(r"\]\(\s*\)", line):
        issues.append(f"第 {number} 行有空链接")
    local = re.findall(r"\]\((?!https?://|#|mailto:)([^)]+)\)", line)
    for target in local:
        resolved = (path.parent / target.split("#")[0]).resolve()
        if target and not resolved.exists():
            issues.append(f"第 {number} 行相对链接不存在：{target}")

print("headings:", [(f"H{l}", t) for l, t, _ in headings][:12])
print("chars:", len(text), "lines:", len(lines))
if issues:
    print("ISSUES:")
    for issue in issues:
        print(" -", issue)
    sys.exit(1)
print("OK")
```

```bash
py tmp/check_md.py README.md
```

## 用 pandoc 转换

先探测，别假设装了：

```bash
pandoc --version | head -2 || echo "MISSING pandoc"
```

### Markdown → Word

```bash
pandoc README.md -o out/README.docx --reference-doc=in/reference.docx
```

- 不给 `--reference-doc` 时用 pandoc 默认样式，中文通常能显示但字体是默认值。
- 需要固定样式就先 `pandoc -o template.docx --print-default-data-file reference.docx > ref.docx`，改完再用。
- 转完用 `python-docx` 读回验证段落与标题（见技能 `word-documents` 的检查脚本）。

### Markdown → PPT

```bash
pandoc outline.md -o out/deck.pptx
```

只有 `#`/`##` 分层的大纲适合直接转；要版式就用技能 `powerpoint-decks` 自己布点。

### Markdown → PDF

pandoc 生成 PDF 需要排版引擎，先看哪个可用：

```bash
for engine in xelatex pdflatex wkhtmltopdf weasyprint typst; do command -v $engine >/dev/null 2>&1 && echo "$engine OK"; done
```

- 有 `xelatex`：`pandoc in.md -o out/a.pdf --pdf-engine=xelatex -V CJKmainfont="Microsoft YaHei"`
- 有 `weasyprint`：`pandoc in.md -o out/a.pdf --pdf-engine=weasyprint`
- 都没有：**不要硬转**。改用「先转 docx 交给用户」或「用 reportlab 生成简单 PDF」（见技能 `pdf-documents`），并说明限制。

## 常见转换问题

1. **中文变成方块**：PDF 引擎缺中文字体。xelatex 要 `-V CJKmainfont=...`，weasyprint 要 CSS `font-family`。
2. **表格超宽**：pandoc 转 docx 会按内容自动列宽，超宽表格在 Word 里压成竖排字。转之前先把宽表拆开。
3. **图片路径**：pandoc 按**当前工作目录**解析相对图片路径；在仓库根跑就写仓库相对路径。
4. **YAML frontmatter**：pandoc 会把它当元数据（标题/作者/日期），不是正文；不想被吃掉就放在代码块里或用 `--strip-comments` 之外的选项确认。
5. **脚注/引用**：GitHub 与 pandoc 对脚注语法支持不同，交付前在目标渲染器里看一眼。

## 收尾

- 校验脚本通过（exit 0）再交付。
- 转换类任务给：源文件、产物路径、产物结构摘要（页数/段落数）、没有转换成功的部分及原因。

---

Powered by Pilot
