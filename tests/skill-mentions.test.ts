import { describe, expect, it } from 'vitest'
import type { SkillListItem } from '../src/shared/types'
import {
  applyMention,
  findMentionTrigger,
  matchSkills,
  MENTION_LIMIT,
  mentionSubtitle,
  mentionedSkills,
  removeMention,
  withSkillDirective,
} from '../src/renderer/src/components/chat/skill-mentions'

/**
 * 输入框里的 `@技能名`。
 *
 * 钉住四件事：`@` 什么时候算提及（邮箱不能误判）、候选怎么排序、插入后草稿与光标
 * 在哪、发送时怎么变成模型看得懂的指令。这四条都是纯函数，不依赖 DOM，所以直接
 * 断言输入输出，不需要渲染整个 Composer。
 */

function skill(name: string, description = '', whenToUse = ''): SkillListItem {
  return {
    name,
    description,
    whenToUse,
    path: `.pilot/skills/${name}/SKILL.md`,
    bodyChars: 100,
    resources: [],
  }
}

const SKILLS = [
  skill('excel-workbooks', '用 openpyxl 生成与读取 .xlsx', '要生成 Excel 报表时'),
  skill('word-documents', '用 python-docx 生成 .docx', '要生成 Word 文档时'),
  skill('powerpoint-decks', '用 python-pptx 生成 .pptx', '要做 PPT 时'),
  skill('pdf-documents', '合并拆分 PDF', '要处理 PDF 时'),
  skill('image-processing', '用 Pillow 批量处理图片', '要压缩图片时'),
  skill('markdown-docs', '写、校验与转换 Markdown', '要写 README 时'),
]

/** 中文目录名的技能是真实现存的场景（手写技能常用中文名）。 */
const CN_SKILLS = [
  ...SKILLS,
  skill('禅道功能自动化', '操作禅道的功能用例', '要在禅道里跑功能用例时'),
  skill('禅道', '禅道的通用说明', '只问禅道概念时'),
]

describe('findMentionTrigger', () => {
  it('finds the @ the caret is inside', () => {
    expect(findMentionTrigger('@exc', 4)).toEqual({ start: 0, query: 'exc' })
    expect(findMentionTrigger('帮我导出 @exc', 9)).toEqual({ start: 5, query: 'exc' })
  })

  it('keeps the query empty right after typing @', () => {
    expect(findMentionTrigger('@', 1)).toEqual({ start: 0, query: '' })
  })

  it('does not treat an email or a mid-word @ as a mention', () => {
    expect(findMentionTrigger('mail me at foo@bar.com', 22)).toBeNull()
  })

  it('closes once the caret moves past whitespace', () => {
    // `@exc ` 之后继续写字：这个提及已经写完了，不该继续弹候选。
    expect(findMentionTrigger('@exc 报表', 8)).toBeNull()
  })

  it('ignores a caret before the @ or an out-of-range position', () => {
    expect(findMentionTrigger('@exc', 0)).toBeNull()
    expect(findMentionTrigger('@exc', 99)).toBeNull()
  })

  it('rejects an absurdly long query', () => {
    expect(findMentionTrigger(`@${'a'.repeat(40)}`, 41)).toBeNull()
  })
})

describe('matchSkills', () => {
  it('ranks exact, prefix, contains, then description matches', () => {
    const names = matchSkills(SKILLS, 'word').map((entry) => entry.name)
    expect(names[0]).toBe('word-documents')
  })

  it('matches on the description and the when-to-use line', () => {
    // 「报表」只出现在 excel 的 when_to_use 里，名字里没有。
    expect(matchSkills(SKILLS, '报表').map((entry) => entry.name)).toEqual(['excel-workbooks'])
  })

  it('lists everything in a stable order for an empty query', () => {
    const all = matchSkills(SKILLS, '')
    expect(all).toHaveLength(SKILLS.length)
    expect(all.map((entry) => entry.name)).toEqual(
      [...SKILLS].map((entry) => entry.name).sort((left, right) => left.localeCompare(right)),
    )
  })

  it('caps the list so the panel never covers the conversation', () => {
    const many = Array.from({ length: 20 }, (_value, index) => skill(`skill-${index}`))
    expect(matchSkills(many, '')).toHaveLength(MENTION_LIMIT)
  })

  it('returns nothing when no skill matches', () => {
    expect(matchSkills(SKILLS, 'zzz')).toEqual([])
  })
})

describe('applyMention', () => {
  it('replaces the typed query and puts the caret after the name', () => {
    const trigger = findMentionTrigger('导出 @exc', 7)!
    const result = applyMention('导出 @exc', trigger, 'excel-workbooks')
    expect(result.text).toBe('导出 @excel-workbooks ')
    expect(result.caret).toBe(result.text.length)
  })

  it('keeps the text that followed the caret', () => {
    const text = '@exc 一份月度报表'
    const trigger = findMentionTrigger(text, 4)!
    expect(applyMention(text, trigger, 'excel-workbooks').text).toBe(
      '@excel-workbooks 一份月度报表',
    )
  })

  it('does not double the space when punctuation already follows', () => {
    const text = '@exc，谢谢你'
    const trigger = findMentionTrigger(text, 4)!
    expect(applyMention(text, trigger, 'excel-workbooks').text).toBe(
      '@excel-workbooks，谢谢你',
    )
  })
})

describe('mentionedSkills', () => {
  it('finds every known skill written in the draft, in order', () => {
    const text = '先 @excel-workbooks 再 @word-documents 最后 @pdf-documents'
    expect(mentionedSkills(text, SKILLS).map((entry) => entry.name)).toEqual([
      'excel-workbooks',
      'word-documents',
      'pdf-documents',
    ])
  })

  it('dedupes and ignores names the workspace does not have', () => {
    expect(
      mentionedSkills('@excel-workbooks @excel-workbooks @nope', SKILLS).map(
        (entry) => entry.name,
      ),
    ).toEqual(['excel-workbooks'])
  })

  it('matches case-insensitively but still returns the canonical name', () => {
    expect(mentionedSkills('@Excel-Workbooks', SKILLS)[0]?.name).toBe('excel-workbooks')
  })

  it('ignores an @ glued to a preceding word', () => {
    expect(mentionedSkills('foo@excel-workbooks', SKILLS)).toEqual([])
  })
})

describe('中文技能名', () => {
  it('在一个中文名技能里选候选', () => {
    expect(findMentionTrigger('帮我在@禅道', 6)).toEqual({ start: 3, query: '禅道' })
    const names = matchSkills(CN_SKILLS, '禅道').map((entry) => entry.name)
    expect(names).toContain('禅道功能自动化')
    expect(names).toContain('禅道')
  })

  it('名字后面直接接正文也能命中', () => {
    // 中文用户不会在技能名后额外打空格；只做 includes 会让候选当场清空。
    // 同族的短名字（`禅道`）也会列出，但更具体的长名字排第一。
    expect(matchSkills(CN_SKILLS, '禅道功能自动化跑一下')[0]?.name).toBe('禅道功能自动化')
  })

  it('认得出草稿里手打的中文提及（不带空格也行）', () => {
    expect(
      mentionedSkills('@禅道功能自动化跑一下登录用例', CN_SKILLS).map((entry) => entry.name),
    ).toEqual(['禅道功能自动化'])
  })

  it('长名字优先，不被同名短名字抢走', () => {
    expect(mentionedSkills('@禅道功能自动化', CN_SKILLS).map((entry) => entry.name)).toEqual([
      '禅道功能自动化',
    ])
    expect(mentionedSkills('@禅道 是什么', CN_SKILLS).map((entry) => entry.name)).toEqual(['禅道'])
  })

  it('插入后能再被认出来，删除时也整条删掉', () => {
    const trigger = findMentionTrigger('用@禅道', 4)!
    const applied = applyMention('用@禅道', trigger, '禅道功能自动化')
    expect(applied.text).toBe('用@禅道功能自动化 ')
    expect(mentionedSkills(applied.text, CN_SKILLS).map((entry) => entry.name)).toEqual([
      '禅道功能自动化',
    ])
    expect(removeMention(applied.text, '禅道功能自动化')).toBe('用')
  })

  it('地址与连写仍然不算提及', () => {
    expect(findMentionTrigger('mail me at foo@bar.com', 22)).toBeNull()
    expect(mentionedSkills('foo@禅道功能自动化', CN_SKILLS)).toEqual([])
  })
})

describe('removeMention', () => {
  it('drops the mention and tidies the leftover spaces', () => {
    expect(removeMention('先 @excel-workbooks 再整理', 'excel-workbooks')).toBe('先 再整理')
  })

  it('leaves text that never mentioned it alone', () => {
    expect(removeMention('没有提技能', 'excel-workbooks')).toBe('没有提技能')
  })
})

describe('mentionSubtitle', () => {
  it('keeps the description when there is no query', () => {
    const item = skill('excel-workbooks', '用 openpyxl 生成 .xlsx', '要生成 Excel 报表时')
    expect(mentionSubtitle(item, '   ')).toBe('用 openpyxl 生成 .xlsx')
  })

  it('keeps the description when the description itself matches', () => {
    const item = skill('excel-workbooks', '用 openpyxl 生成 .xlsx', '要生成 Excel 报表时')
    expect(mentionSubtitle(item, 'openpyxl')).toBe('用 openpyxl 生成 .xlsx')
  })

  it('falls back to the matching when_to_use so the row still shows a hit', () => {
    const item = skill('excel-workbooks', '用 openpyxl 生成 .xlsx', '要生成 Excel 报表时')
    expect(mentionSubtitle(item, '报表')).toBe('要生成 Excel 报表时')
  })

  it('keeps the description when neither field matches', () => {
    const item = skill('excel-workbooks', '用 openpyxl 生成 .xlsx', '要生成 Excel 报表时')
    expect(mentionSubtitle(item, 'zzz')).toBe('用 openpyxl 生成 .xlsx')
  })

  it('windows a long when_to_use around the hit', () => {
    const long = `${'前'.repeat(200)}报表${'后'.repeat(200)}`
    const item = skill('excel-workbooks', '用 openpyxl 生成 .xlsx', long)
    const text = mentionSubtitle(item, '报表', 20)
    expect(text).toContain('报表')
    expect(text.length).toBeLessThan(long.length)
  })
})

describe('withSkillDirective', () => {
  it('passes the text through when nothing was mentioned', () => {
    expect(withSkillDirective('普通任务', [])).toBe('普通任务')
  })

  it('prepends one instruction per skill and keeps the original words', () => {
    const result = withSkillDirective('把这份 CSV 变成报表', ['excel-workbooks'])
    expect(result).toContain('excel-workbooks')
    expect(result).toContain('use_skill')
    // 原文一字不动地留在后面，用户回看时仍认得自己写的话。
    expect(result.endsWith('把这份 CSV 变成报表')).toBe(true)
  })

  it('lists two skills in the order the user wrote them', () => {
    const result = withSkillDirective('@a @b', ['excel-workbooks', 'word-documents'])
    expect(result.indexOf('excel-workbooks')).toBeLessThan(result.indexOf('word-documents'))
  })
})
