/**
 * 幻灯片基准版式（EMU / 磅）：PPTX 导出器与「模型 → HTML 预览」共用同一组数。
 *
 * 导出器把模型排成「标题文本框 + 正文区」的统一网格；预览要画得和导出文件一致，
 * 就必须用同一组坐标与字号，所以两边都从这里取数，而不各写一份常量。
 */

export const PPTX_SLIDE_GEOMETRY = {
  /** 16:9 基准画布（EMU）：13.333 × 7.5 英寸。 */
  widthEmu: 12192000,
  heightEmu: 6858000,
  /** 左右页边距。 */
  marginXEmu: 548640,
  /** 标题文本框上沿与高度。 */
  titleTopEmu: 365760,
  titleHeightEmu: 822960,
  /** 正文区上沿与下沿。 */
  bodyTopEmu: 1371600,
  bodyBottomEmu: 6400800,
  emuPerPt: 12700,
  titlePt: 28,
  bodyPt: 18,
  tablePt: 14,
  /** 块与块之间的间距。 */
  gapEmu: 91440,
  /** 表格行高下限。 */
  minRowHeightEmu: 365760,
} satisfies Record<string, number>
