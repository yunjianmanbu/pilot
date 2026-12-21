---
name: html-editable-slides
version: 1.0.0
tags: office, ppt, pptx, slide, html
description: 写单文件可编辑 HTML 课件，逐页截图铺进 .pptx 并写入备注，HTML 里带简版编辑器可改文字。
when_to_use: 用户要做有设计感的 PPT 课件、希望先出可在线打开的 HTML、要边看边改文字再导出 pptx 时。
---

# HTML 可编辑课件 → .pptx（截图铺页）

这套流程的交付物有两份：一份**单文件 HTML 课件**（浏览器直接打开就能放映，也能改字），一份**同名 .pptx**（每页是该页 HTML 的高清截图，讲稿进备注页）。HTML 是唯一内容源，改内容只改 HTML，再重新导出。

要「PPT 里文字能直接改」的原生版式，改用 `powerpoint-decks` 技能（python-pptx 重建）。本技能适合视觉要求高、版式自由、愿意以「图片页 + 备注」交付的场合。

## 四步命令（从仓库根目录跑）

```bash
# 0) 起一份课件：拷模板，改内容
cp pilot/scripts/deck-editor/template.html tmp/deck/my-deck.html

# 1) 注入/更新简版编辑器运行时（幂等，改完 HTML 重跑一次）
node pilot/scripts/html-deck.mjs inject tmp/deck/my-deck.html

# 2) 检查结构契约 + 逐页溢出（退出码 0 才能往下）
node pilot/scripts/html-deck.mjs check tmp/deck/my-deck.html

# 3) 一条命令导出 .pptx（内部依次做 check → 截图 → 铺页）
node pilot/scripts/deck-export.mjs tmp/deck/my-deck.html --scale=2
# 产物：tmp/deck/my-deck.pptx；截图与 manifest 在 tmp/deck-export/my-deck/
```

想单独跑某一步：`node pilot/scripts/deck-shoot.cjs <deck.html> <shotsDir> --scale=2`，再 `py pilot/scripts/deck-pptx/from_shots.py <shotsDir> <out.pptx>`。

依赖：Node 18+；`pilot/pilot/node_modules/electron`（截图用它的 Chromium，在 `pilot/pilot` 下 `pnpm install` 就有）；Python 3.8+ 带 `python-pptx`（`py -m pip install python-pptx`）。

## 课件 HTML 的硬规则

- **单文件**：不引外链 `<script src>` / `<link rel="stylesheet">`，图片尽量用内联 data URI 或 CSS 画。
- **根与结构**：`<html class="reader">`，`<head>` 里一行 `document.documentElement.className='js'`，`<body>` 下 `<div id="deck">` 里一叠 `<section class="slide">`。
- **每页固定 1280×720**：`.slide{position:absolute; inset:0}` 放满 `#deck`，padding 由 `.slide` 统一给。超出 1280×720 会被 `check` 报溢出。
- **讲稿放 `<aside class="notes">`**：不进画面，导出时写进 pptx 备注页。
- **版式只用模板里的类**：`.chapter` 章节标、`h1` 标题、`.sub` 副题、`.body` 正文区、`.cards > .card`（可加 `hi` / `warn`）、`table.t` 表格、`pre > code` 代码、`.note-line` 备注行。别自造风格，配色和字号阶梯都在模板的 `:root` 变量里。

内容规则和 `powerpoint-decks` 一致：页数 ≈ 知识点数 + 2；每页只讲一个知识点、正文 ≤ 100 中文字；放不下先删字或拆页，**不许缩字号**；不写「生成过程 / 方法论」页。

## 模板与参考

- 起点模板：`pilot/scripts/deck-editor/template.html`（封面、三卡片两页骨架 + 放映脚本 + 响应式阅读态）。
- 真实样例：`pilot/docs/training/agent-storage/agent-storage.html`（33 页，单文件，可直接 `check` / `deck-export`）。
- 幻灯片放映键：`←/→` 翻页、`N` 讲稿、`F` 全屏、`E` 进编辑。

## 编辑器（简版）

注入后页面右上角有个淡色「编辑」按钮，或按 `E` 进入编辑态：`h1/h2/h3/.chapter/.sub/p/li/td/th/.note-line/pre` 变成可改文字的 `contenteditable`。编辑态下点文字是放光标，不翻页；工具栏实时报溢出页码；`Ctrl+S` 保存（Chromium 走 `showSaveFilePicker` 直接写回原文件，其它情况下载 `<名字>.edited.html` 覆盖原文件）；`Esc` 退出编辑。

**不做的**：增删页、增删卡片、换图片、拖拽排版——这些改 HTML 源文件，再 `inject` 一次。保存出的 HTML 会去掉运行时 UI 与 `contenteditable` 属性，文本内容与 `<style id="pilot-editor-style">`、`<script id="pilot-editor">` 保留，重新跑 `inject` 是幂等的。

## 退出码与常见报错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `CONTRACT=FAIL` | 外链 script/style、缺 `#deck` 或无 `section.slide` | 按列出的条目改 HTML |
| `SCREEN_OVERFLOW_PAGES=1` | 某页内容超 720 高 | 删字或拆页，重跑 `check` |
| `第 N 页版式不是 1280x720` | 页面实际尺寸被自带 CSS/脚本改了 | 保证 `.slide` 铺满 `#deck`，不要给 `#deck` 设 `zoom` 或自定义缩放 |
| `找不到带 python-pptx 的 Python` | 缺库 | `py -m pip install python-pptx` |
| `PNG_PX` 小于 `1280*scale` | 隐藏窗口被屏幕工作区钳制 | 脚本已按实测倍率自动放大视口，以输出的 `PNG_PX` 为准；仍偏小就调高 `--scale` |

`deck-export.mjs`：0 三步全过；1 某一步失败（输出里有失败步骤）；2 用法问题或缺 Electron / python-pptx。
`from_shots.py` 读回校验：页数、每页恰好 1 张满幅图（四边 0 留白）、备注文本与 manifest 完全一致，任一失败 `RESULT FAIL`。

---

Powered by Pilot
