---
name: image-processing
version: 1.0.0
tags: office, image, pillow, batch
description: 用 Pillow 批量处理图片：缩放裁剪、格式转换、压到目标体积、EXIF 方向纠正、水印与拼图，并读回验证尺寸与字节数。
when_to_use: 用户要压缩图片、批量改尺寸或格式、加水印、做缩略图/拼图、检查图片尺寸与 EXIF 方向时。
---

# 图片处理

## 什么时候用

- 批量把 PNG/JPG 转 WebP、压到指定体积、统一尺寸。
- 做缩略图、封面裁切、九宫格拼图、加文字水印。
- 检查一批图片的尺寸、格式、透明通道、EXIF 方向。

不适用：抠图、去水印、超分辨率这类需要模型的任务——先确认有没有可用工具，没有就如实说，不要用 Pillow 硬凑。

## 第一步：探测环境

```bash
py -c "import PIL, sys; from PIL import Image; print('Pillow', PIL.__version__, 'webp', 'WEBP' in Image.registered_extensions().values())" 2>&1 || echo "MISSING pillow"
```

缺库先问用户再装：`py -m pip install pillow`。

## 核心规则：先纠正方向再处理

手机照片的方向存在 EXIF 里，直接缩放会得到横躺的图。**任何处理前先 `ImageOps.exif_transpose`**，并且处理完不要带着旧 EXIF 导出（`save(..., exif=img.getexif())` 会保留方向标记，导致再次显示时又被转一次）。

## 批量缩放 + 转格式

```python
# tmp/batch_resize.py
import os
from pathlib import Path

from PIL import Image, ImageOps

SRC = Path("in/photos")
OUT = Path("out/photos")
MAX_EDGE = 1600          # 长边像素
QUALITY = 82

OUT.mkdir(parents=True, exist_ok=True)
count = 0
for source in sorted(SRC.glob("*")):
    if source.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp", ".bmp"}:
        continue
    with Image.open(source) as raw:
        image = ImageOps.exif_transpose(raw)          # 先按 EXIF 摆正
        image.thumbnail((MAX_EDGE, MAX_EDGE), Image.Resampling.LANCZOS)  # 只缩不放
        target = OUT / f"{source.stem}.webp"
        if image.mode in {"RGBA", "LA", "P"} and target.suffix == ".webp":
            image.save(target, "WEBP", quality=QUALITY, method=6)
        else:
            image.convert("RGB").save(target, "WEBP", quality=QUALITY, method=6)
    before, after = source.stat().st_size, target.stat().st_size
    print(f"{source.name} {before // 1024}KB -> {target.name} {after // 1024}KB {image.size}")
    count += 1
print("done", count)
```

- `thumbnail()` 原地等比缩放且不放大，比 `resize` 安全。
- Pillow ≥ 10 用 `Image.Resampling.LANCZOS`；老版本写 `Image.LANCZOS` 会告警。
- 转 JPEG 前必须 `convert("RGB")`，RGBA 直接存 JPEG 会抛 `cannot write mode RGBA as JPEG`。

## 压到目标体积（二分质量）

```python
# tmp/compress_to_size.py
from io import BytesIO
from pathlib import Path
from PIL import Image, ImageOps

def compress_to(source: Path, target: Path, max_kb: int) -> tuple[int, int]:
    with Image.open(source) as raw:
        image = ImageOps.exif_transpose(raw).convert("RGB")
    low, high, best = 20, 95, None
    while low <= high:
        quality = (low + high) // 2
        buffer = BytesIO()
        image.save(buffer, "JPEG", quality=quality, optimize=True, progressive=True)
        size = buffer.tell()
        if size <= max_kb * 1024:
            best = (quality, size, buffer.getvalue())
            low = quality + 1
        else:
            high = quality - 1
    if best is None:
        # 质量 20 仍超限：先缩小再压，不要无限降质量
        scale = 0.8
        while best is None and scale > 0.2:
            small = image.resize((int(image.width * scale), int(image.height * scale)), Image.Resampling.LANCZOS)
            buffer = BytesIO()
            small.save(buffer, "JPEG", quality=60, optimize=True)
            if buffer.tell() <= max_kb * 1024:
                best = (60, buffer.tell(), buffer.getvalue())
                print("resized to", small.size)
            scale -= 0.1
    if best is None:
        raise RuntimeError(f"{source.name} 压不到 {max_kb}KB")
    target.write_bytes(best[2])
    return best[0], best[1]
```

## 裁剪 / 封面

```python
from PIL import Image, ImageOps

with Image.open("in/cover.jpg") as raw:
    image = ImageOps.exif_transpose(raw)
    # 居中裁成 16:9
    target_ratio = 16 / 9
    width, height = image.size
    if width / height > target_ratio:
        new_width = int(height * target_ratio)
        box = ((width - new_width) // 2, 0, (width + new_width) // 2, height)
    else:
        new_height = int(width / target_ratio)
        box = (0, (height - new_height) // 2, width, (height + new_height) // 2)
    image.crop(box).save("out/cover-16x9.jpg", quality=90)
```

## 水印（文字 + 半透明）

```python
from PIL import Image, ImageDraw, ImageFont

with Image.open("in/photo.jpg") as raw:
    image = raw.convert("RGBA")
overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
draw = ImageDraw.Draw(overlay)
font = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", max(16, image.width // 30))
text = "© 2026 示例公司"
box = draw.textbbox((0, 0), text, font=font)
margin = image.width // 40
draw.text((image.width - box[2] - margin, image.height - box[3] - margin),
          text, font=font, fill=(255, 255, 255, 170))
Image.alpha_composite(image, overlay).convert("RGB").save("out/watermarked.jpg", quality=90)
```

字体路径按平台给：Windows `C:/Windows/Fonts/msyh.ttc`，macOS `/System/Library/Fonts/PingFang.ttc`，Linux 先用 `fc-match "Noto Sans CJK SC"` 查。

## 拼图

```python
from PIL import Image
from pathlib import Path

files = sorted(Path("in/shots").glob("*.png"))[:9]
thumbs = []
for file in files:
    with Image.open(file) as raw:
        image = raw.convert("RGB")
        image.thumbnail((600, 600), Image.Resampling.LANCZOS)
        thumbs.append(image)
cols, gap = 3, 12
cell = max(max(t.width, t.height) for t in thumbs)
rows = -(-len(thumbs) // cols)
canvas = Image.new("RGB", (cols * cell + gap * (cols + 1), rows * cell + gap * (rows + 1)), "white")
for index, thumb in enumerate(thumbs):
    x = gap + (index % cols) * (cell + gap)
    y = gap + (index // cols) * (cell + gap)
    canvas.paste(thumb, (x + (cell - thumb.width) // 2, y + (cell - thumb.height) // 2))
canvas.save("out/grid.png")
```

## 读回验证（交付前必做）

```python
# tmp/check_images.py
import sys
from pathlib import Path
from PIL import Image

for raw in sys.argv[1:]:
    path = Path(raw)
    with Image.open(path) as image:
        print(f"{path.name}: {image.format} {image.mode} {image.size} {path.stat().st_size // 1024}KB exif={bool(image.getexif())}")
        image.verify()          # 校验文件结构完整
```

```bash
py tmp/check_images.py out/photos/*.webp
```

至少核对：目标尺寸、格式、透明通道是否符合预期、体积是否达标。批量任务再抽查 2–3 张肉眼看一下方向与内容。

## 坑

1. **方向**：不 `exif_transpose` 就直接处理，手机照片会横躺；导出时保留旧 EXIF 会二次旋转。
2. **RGBA 存 JPEG**：必须 `convert("RGB")`。
3. **`P` 模式（调色板）**：转 RGB 前先 `convert("RGBA")`，否则透明区域变黑。
4. **`Image.MAX_IMAGE_PIXELS`**：超大图会抛 `DecompressionBombError`，确认真需要再调高上限。
5. **动图**：GIF 只有第一帧被处理，要处理全部帧用 `ImageSequence.Iterator`。
6. **路径**：Windows 中文路径用 `pathlib.Path` 正常，但命令行 glob 可能漏文件，脚本里用 `Path.glob`。
7. **CMYK 印刷图**：转 RGB 后再压，否则颜色发暗。
8. **WebP 体积**：`method=6` 更小但更慢；批量上千张先用 `method=4`。

## 收尾

交付时给：产物目录、处理了多少张、尺寸/格式/体积范围、跳过的文件与原因（格式不支持、压不到目标体积）。

---

Powered by Pilot
