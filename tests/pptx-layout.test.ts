import { describe, expect, it } from 'vitest'
import {
  parsePptxTheme,
  parseSlideLayout,
  readPlaceholders,
} from '../src/renderer/src/preview/pptx-layout'

/** 一页只有形状树的最小幻灯片。 */
function slide(shapes: string): string {
  return `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`
}

/** 母版：标题占位符带几何，正文占位符带几何，标题默认 44 磅。 */
const MASTER = `<p:sldMaster xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:cNvPr id="1" name="标题占位符"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="608400" y="608400"/><a:ext cx="10969200" cy="705600"/></a:xfrm></p:spPr>
    <p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="正文占位符"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="608400" y="1490400"/><a:ext cx="10969200" cy="4759200"/></a:xfrm></p:spPr>
    <p:txBody><a:bodyPr anchor="t"/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>
</p:spTree></p:cSld>
<p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"/></a:lvl1pPr></p:titleStyle>
<p:bodyStyle><a:lvl1pPr><a:defRPr sz="2800"/></a:lvl1pPr></p:bodyStyle></p:txStyles>
</p:sldMaster>`

/** 版式：占位符只给了 0×0 的 xfrm（几何其实在母版上），而且只有文字样式。 */
const LAYOUT = `<p:sldLayout xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:cNvPr id="1" name="标题"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="正文"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
    <p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sldLayout>`

// 真实入口 parsePptx 用同一份母版构主题（母版 p:txStyles 给出默认字号）。
const theme = parsePptxTheme(undefined, MASTER)

describe('pptx 版式：占位符继承', () => {
  it('版式占位符没写几何时，从母版取同一个占位符的位置', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="3" name="标题 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>季度回顾</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><p:nvSpPr><p:cNvPr id="4" name="文本占位符 2"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
      <p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>关键数据</a:t></a:r></a:p></p:txBody></p:sp>`)
    const layout = parseSlideLayout(xml, { theme, layoutXml: LAYOUT, masterXml: MASTER })
    expect(layout.shapes).toHaveLength(2)
    expect(layout.shapes[0]?.box).toEqual({ x: 608400, y: 608400, w: 10969200, h: 705600 })
    expect(layout.shapes[1]?.box).toEqual({ x: 608400, y: 1490400, w: 10969200, h: 4759200 })
    // 字号与对齐来自母版 p:txStyles 的 lvl1pPr。
    expect(layout.shapes[0]?.fontSize).toBe(44)
    expect(layout.shapes[0]?.anchor).toBe('middle')
    expect(layout.shapes[1]?.fontSize).toBe(28)
  })

  it('幻灯片自己写了几何时以它为准，不被母版覆盖', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="3"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="400"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>自己定位</a:t></a:r></a:p></p:txBody></p:sp>`)
    const layout = parseSlideLayout(xml, { theme, layoutXml: LAYOUT, masterXml: MASTER })
    expect(layout.shapes[0]?.box).toEqual({ x: 100, y: 200, w: 300, h: 400 })
  })

  it('同一类型多个 idx 时按 idx 精确匹配', () => {
    const map = readPlaceholders(`<p:spTree>
      <p:sp><p:spPr><a:xfrm><a:off x="1" y="1"/><a:ext cx="10" cy="10"/></a:xfrm></p:spPr><p:ph type="body" idx="1"/></p:sp>
      <p:sp><p:spPr><a:xfrm><a:off x="2" y="2"/><a:ext cx="20" cy="20"/></a:xfrm></p:spPr><p:ph type="body" idx="2"/></p:sp>
    </p:spTree>`)
    expect(map.get('body#1')?.box).toEqual({ x: 1, y: 1, w: 10, h: 10 })
    expect(map.get('body#2')?.box).toEqual({ x: 2, y: 2, w: 20, h: 20 })
  })
})

describe('pptx 版式：段落与文字样式', () => {
  it('读出行距、段前段后、缩进与项目符号字符', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/>
        <a:p><a:pPr marL="342900" indent="-342900" algn="ctr"><a:lnSpc><a:spcPct val="150000"/></a:lnSpc>
          <a:spcBef><a:spcPts val="600"/></a:spcBef><a:spcAft><a:spcPts val="1200"/></a:spcAft>
          <a:buChar char="▪"/></a:pPr><a:r><a:t>第一条</a:t></a:r></a:p>
        <a:p><a:pPr><a:lnSpc><a:spcPts val="2000"/></a:lnSpc><a:buNone/></a:pPr><a:r><a:t>第二条</a:t></a:r></a:p>
      </p:txBody></p:sp>`)
    const shape = parseSlideLayout(xml, { theme }).shapes[0]
    const [first, second] = shape?.paragraphs ?? []
    expect(first?.lineHeight).toBe(1.5)
    expect(first?.spaceBefore).toBe(6)
    expect(first?.spaceAfter).toBe(12)
    expect(first?.marginLeft).toBe(342900)
    expect(first?.indent).toBe(-342900)
    expect(first?.bullet).toBe(true)
    expect(first?.bulletChar).toBe('▪')
    expect(first?.align).toBe('center')
    expect(second?.lineHeightPt).toBe(20)
    expect(second?.bullet).toBe(false)
  })

  it('normAutofit 的 fontScale 同时缩小形状默认字号与每个 run', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr><a:normAutofit fontScale="80000"/></a:bodyPr><a:lstStyle/>
        <a:p><a:r><a:rPr sz="2000"/><a:t>被缩小的文字</a:t></a:r></a:p>
      </p:txBody></p:sp>`)
    const shape = parseSlideLayout(xml, { theme }).shapes[0]
    expect(shape?.fontSize).toBeCloseTo(18 * 0.8, 5)
    expect(shape?.paragraphs[0]?.runs[0]?.size).toBeCloseTo(16, 5)
  })
})

describe('pptx 版式：表格', () => {
  const tableSlide = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="7" name="Table 1"/></p:nvGraphicFramePr>
    <p:xfrm><a:off x="571500" y="1550860"/><a:ext cx="11049000" cy="2334670"/></p:xfrm>
    <a:graphic><a:graphicData><a:tbl>
      <a:tblGrid><a:gridCol w="4000000"/><a:gridCol w="7049000"/></a:tblGrid>
      <a:tr h="330994">
        <a:tc><a:txBody><a:bodyPr/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="937" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>指标</a:t></a:r></a:p></a:txBody>
          <a:tcPr marL="76200" marT="57150" marR="76200" marB="57150" anchor="ctr">
            <a:lnL w="0"><a:noFill/></a:lnL><a:lnB w="13334"><a:solidFill><a:srgbClr val="12181F"/></a:solidFill></a:lnB>
            <a:solidFill><a:srgbClr val="14395C"/></a:solidFill></a:tcPr></a:tc>
        <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="937"/><a:t>数值</a:t></a:r></a:p></a:txBody>
          <a:tcPr marL="76200" marT="57150" marR="76200" marB="57150"><a:noFill/></a:tcPr></a:tc>
      </a:tr>
      <a:tr h="333946">
        <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="975" b="0"><a:solidFill><a:srgbClr val="2B3540"/></a:solidFill></a:rPr><a:t>写入</a:t></a:r></a:p></a:txBody>
          <a:tcPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:tcPr></a:tc>
        <a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>12 ms</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>
      </a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>`

  it('每个单元格带自己的字号、粗细、颜色、底色与边框', () => {
    const shape = parseSlideLayout(slide(tableSlide), { theme }).shapes[0]
    expect(shape?.table?.columns).toEqual([4000000, 7049000])
    expect(shape?.table?.rowHeights).toEqual([330994, 333946])
    const head = shape?.table?.rows[0]?.[0]
    expect(head?.text).toBe('指标')
    expect(head?.size).toBeCloseTo(9.37, 5)
    expect(head?.bold).toBe(true)
    expect(head?.color).toBe('#FFFFFF')
    expect(head?.fill).toBe('#14395C')
    expect(head?.align).toBe('center')
    expect(head?.anchor).toBe('middle')
    expect(head?.borders?.bottom).toEqual({ color: '#12181F', width: 13334 })
    expect(head?.borders?.left).toBeNull()
    const body = shape?.table?.rows[1]?.[0]
    expect(body?.bold).toBe(false)
    expect(body?.color).toBe('#2B3540')
    expect(body?.fill).toBe('#FFFFFF')
    // 表级内边距取第一个写了 tcPr 的单元格：marL/marT/marR/marB。
    expect(shape?.table?.margins).toEqual({ x: 76200, y: 57150, w: 76200, h: 57150 })
  })
})

describe('pptx 版式：填充、旋转与底色', () => {
  it('线性渐变读成 CSS linear-gradient，方向按 DrawingML 的 0° = 左到右换算', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm>
        <a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="14395C"/></a:gs><a:gs pos="100000"><a:srgbClr val="0B6B78"/></a:gs></a:gsLst>
          <a:lin ang="5400000" scaled="1"/></a:gradFill></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>`)
    const shape = parseSlideLayout(xml, { theme }).shapes[0]
    expect(shape?.fill).toBe('linear-gradient(180.0deg, #14395C 0.0%, #0B6B78 100.0%)')
  })

  it('纯色填充优先于渐变，边框色不混进填充', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm>
        <a:solidFill><a:srgbClr val="123C46"/></a:solidFill>
        <a:ln w="12700"><a:solidFill><a:srgbClr val="8FD0D8"/></a:solidFill></a:ln></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>`)
    const shape = parseSlideLayout(xml, { theme }).shapes[0]
    expect(shape?.fill).toBe('#123C46')
    expect(shape?.line).toBe('#8FD0D8')
    expect(shape?.lineWidth).toBe(12700)
  })

  it('读出旋转与翻转', () => {
    const xml = slide(`<p:sp><p:nvSpPr><p:cNvPr id="2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm rot="5400000" flipH="1"><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></p:txBody></p:sp>`)
    const shape = parseSlideLayout(xml, { theme }).shapes[0]
    expect(shape?.rotation).toBe(90)
    expect(shape?.flipH).toBe(true)
    expect(shape?.flipV).toBeUndefined()
  })

  it('幻灯片没写底色时继承版式的底色', () => {
    const layout = `<p:sldLayout xmlns:p="p"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F4F6F8"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld></p:sldLayout>`
    const result = parseSlideLayout(slide(''), { theme, layoutXml: layout, masterXml: MASTER })
    expect(result.background).toBe('#F4F6F8')
  })

  it('自己写了底色时不继承', () => {
    const own = `<p:sld><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="000000"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld></p:sld>`
    const layout = `<p:sldLayout><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld></p:sldLayout>`
    expect(parseSlideLayout(own, { theme, layoutXml: layout }).background).toBe('#000000')
  })
})
