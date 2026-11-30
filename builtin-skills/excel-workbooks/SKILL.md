---
name: excel-workbooks
version: 1.0.0
tags: office, excel, xlsx, table
description: 用 openpyxl 生成与读取 .xlsx：多工作表、表头样式、数字/日期格式、冻结窗格、公式、数据校验、条件格式与图表，并读回验证。
when_to_use: 用户要生成 Excel 报表、把 CSV/JSON 转成 .xlsx、清洗或汇总表格、加公式与图表、检查工作簿结构时。
---

# Excel 工作簿（.xlsx）

## 什么时候用

- 生成可交付的 `.xlsx`：报表、台账、排期、预算、数据清单。
- 把已有数据（CSV / JSON / 数据库导出）整理成多工作表工作簿。
- 读别人的表格做汇总、清洗、查重，并把结果写回新文件。

不要直接改用户的原始文件：openpyxl 保存会**丢掉**图表缓存、透视表、宏（`.xlsm` 的 VBA 会保留但部分特性会丢）。一律先 `shutil.copy2` 到 `out/` 再改。

## 第一步：探测环境

```bash
py -c "import openpyxl, sys; print('openpyxl', openpyxl.__version__, sys.version.split()[0])" 2>&1 || echo "MISSING openpyxl"
```

缺库先问用户再装：`py -m pip install openpyxl`。

## 第二步：生成工作簿的骨架

```python
# tmp/build_xlsx.py
import os
from datetime import date

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.formatting.rule import CellIsRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

OUT = "out/report.xlsx"

HEADER_FILL = PatternFill("solid", fgColor="E8EEFB")
HEADER_FONT = Font(bold=True, color="1F2937")
THIN = Side(style="thin", color="D1D5DB")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)

wb = Workbook()
ws = wb.active
ws.title = "明细"

headers = ["日期", "部门", "负责人", "金额", "状态"]
rows = [
    (date(2026, 11, 1), "研发", "张三", 12500.5, "已结算"),
    (date(2026, 11, 2), "市场", "李四", 8300, "待结算"),
    (date(2026, 11, 3), "研发", "王五", 9600.75, "已结算"),
]

ws.append(headers)
for row in rows:
    ws.append(row)

# 表头样式
for cell in ws[1]:
    cell.fill, cell.font, cell.border = HEADER_FILL, HEADER_FONT, BORDER
    cell.alignment = Alignment(horizontal="center", vertical="center")

# 列宽按内容估算，避免 ###
for index, width in enumerate([12, 10, 10, 12, 12], start=1):
    ws.column_dimensions[get_column_letter(index)].width = width

# 数字格式：金额两位小数 + 千分位；日期只到天
for row in ws.iter_rows(min_row=2, min_col=4, max_col=4):
    for cell in row:
        cell.number_format = "#,##0.00"
for row in ws.iter_rows(min_row=2, min_col=1, max_col=1):
    for cell in row:
        cell.number_format = "yyyy-mm-dd"

ws.freeze_panes = "A2"                       # 表头冻结
ws.auto_filter.ref = ws.dimensions

# 合计行用公式，不要写死数字
total_row = ws.max_row + 1
ws.cell(total_row, 3, "合计").font = Font(bold=True)
ws.cell(total_row, 4, f"=SUM(D2:D{total_row - 1})").number_format = "#,##0.00"
ws.cell(total_row, 4).font = Font(bold=True)

# 状态色：条件格式，改单元格会跟着变
ws.conditional_formatting.add(
    f"E2:E{total_row - 1}",
    CellIsRule(operator="equal", formula=['"已结算"'],
               fill=PatternFill("solid", fgColor="DCFCE7"), font=Font(color="166534")),
)

# 下拉选项
validation = DataValidation(type="list", formula1='"已结算,待结算,已取消"', allow_blank=False)
ws.add_data_validation(validation)
validation.add(f"E2:E{total_row - 1}")

# 第二个工作表：汇总
summary = wb.create_sheet("部门汇总")
summary.append(["部门", "金额"])
summary["A1"].font, summary["B1"].font = Font(bold=True), Font(bold=True)
summary.append(["研发", f"=SUMIF(明细!$B$2:$B$4,A2,明细!$D$2:$D$4)"])
summary.append(["市场", f"=SUMIF(明细!$B$2:$B$4,A3,明细!$D$2:$D$4)"])
summary["B2"].number_format = summary["B3"].number_format = "#,##0.00"

# 图表引用汇总页
chart = BarChart()
chart.title = "各部门金额"
chart.y_axis.title = "元"
chart.add_data(Reference(summary, min_col=2, min_row=1, max_row=3), titles_from_data=True)
chart.set_categories(Reference(summary, min_col=1, min_row=2, max_row=3))
summary.add_chart(chart, "D2")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
wb.save(OUT)
print("saved", OUT, os.path.getsize(OUT), "bytes")
```

## 读取与清洗

```python
from openpyxl import load_workbook

# 读公式结果用 data_only=True；但只有在 Excel 保存过公式缓存时才有值，
# 刚由 openpyxl 写出的文件必须用 data_only=False 读公式本身。
wb = load_workbook("in/data.xlsx", data_only=True)
ws = wb["明细"]
for row in ws.iter_rows(min_row=2, values_only=True):
    date_value, dept, owner, amount, status = row[:5]
    if amount is None:
        continue
```

- 大文件用 `load_workbook(..., read_only=True)` 逐行流式读，别整本加载。
- 合并单元格只保留左上角的值，其余是 `None`；读之前先看 `ws.merged_cells.ranges`。
- 日期读回来是 `datetime.datetime`，不是字符串；金额可能是 `Decimal` 或 `int`，比较前统一 `float()`。

## CSV 互转

- `.csv` 用 `utf-8-sig` 读写（Excel 打开中文不乱码的关键）。
- 需要给人双击打开的表，优先直接交付 `.xlsx`，别交付裸 CSV。

## 第三步：读回验证（交付前必做）

```python
# tmp/check_xlsx.py
from openpyxl import load_workbook
import sys

path = sys.argv[1]
wb = load_workbook(path, data_only=False)
print("sheets:", wb.sheetnames)
for name in wb.sheetnames:
    ws = wb[name]
    print(f"- {name}: {ws.max_row} 行 x {ws.max_column} 列, freeze={ws.freeze_panes}")
first = wb[wb.sheetnames[0]]
assert first.max_row >= 2, "只有表头没有数据"
assert first["A1"].value, "表头为空"
assert first["D2"].number_format == "#,##0.00", "金额格式没有写进去"
print("header:", [c.value for c in first[1]])
```

```bash
py tmp/check_xlsx.py out/report.xlsx
```

公式用 `data_only=False` 验证的是公式文本；要验证**算出来的值**，得让 Excel/LibreOffice 打开一次再存，或者在脚本里用 Python 算一遍做交叉校验（推荐后者，交付前对合计与分组做一次独立计算）。

## 坑

1. **`.xls` 打不开**：openpyxl 只支持 `.xlsx/.xlsm`。老 `.xls` 先用 LibreOffice 转，或改用 `xlrd`（只读），不要假装能写。
2. **公式没有缓存值**：openpyxl 写的公式，`data_only=True` 读回来是 `None`，这是正常的——文件里没有计算结果。
3. **合并单元格写入**：只能写左上角，写其他格子会静默丢失或抛错。
4. **列宽不设就是 `###`**：数字列必须设 `column_dimensions[...].width`。
5. **图表/图片在 `read_only` 模式下不可见**：验证图表要非只读打开。
6. **文件名与工作表名**：工作表名不能含 `: \ / ? * [ ]`，长度 ≤ 31。
7. **日期是数字格式问题不是值问题**：`number_format` 没设成日期，显示出来就是 45xxx。

## 收尾

交付时给：路径、工作表清单、行列数、关键合计值（并说明是公式还是常量）、用户需要在 Excel 里刷新公式/图表的地方。

---

Powered by Pilot
