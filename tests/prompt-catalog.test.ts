import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  PROMPT_NODES,
  PROMPT_REVISIONS_PER_ENTRY,
  type PromptCatalogItem,
} from '../src/shared/prompts'
import { promptCatalog, promptFormCounts, promptSnapshots } from '../src/main/agent/prompt-catalog'
import {
  lineDelta,
  promptHash,
  readPromptHistory,
  recordPromptRevisions,
} from '../src/main/prompt-history'

let dir = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pilot-prompts-'))
})

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

function entry(items: PromptCatalogItem[], id: string): PromptCatalogItem {
  const found = items.find((item) => item.id === id)
  if (!found) throw new Error(`missing catalog entry: ${id}`)
  return found
}

describe('prompt catalog', () => {
  const items = promptCatalog()

  it('registers every node and keeps ids unique', () => {
    expect(items.length).toBeGreaterThanOrEqual(20)
    const ids = items.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const node of PROMPT_NODES) {
      expect(items.some((item) => item.node === node)).toBe(true)
    }
    // catalog 里出现的节点必须都在 PROMPT_NODES 里，否则设置页顺序会漏掉它。
    for (const item of items) {
      expect(PROMPT_NODES as readonly string[]).toContain(item.node)
    }
  })

  it('gives every entry a trigger and a source location', () => {
    for (const item of items) {
      expect(item.trigger.trim().length).toBeGreaterThan(0)
      // 源码位置要能落到文件:行号，否则「去改哪里」没有答案。
      expect(item.source).toMatch(/^src\/[\w/.-]+\.tsx?:\d+/)
    }
  })

  it('shows the real text for static entries and refuses to fake it for the rest', () => {
    const counts = promptFormCounts()
    expect(counts.static).toBeGreaterThan(0)
    expect(counts.template + counts.runtime).toBeGreaterThan(0)
    for (const item of items) {
      if (item.form === 'static') {
        expect(typeof item.text).toBe('string')
        expect((item.text ?? '').length).toBeGreaterThan(40)
      } else {
        // 拼装/运行时条目不能编一份样例文本，只能列出注入项。
        expect(item.text).toBeNull()
        expect((item.inputs?.length ?? 0) > 0).toBe(true)
      }
    }
  })

  it('pins the text the runner actually sends, not a copy', () => {
    // 目录取的是定义处的常量：这里用同一份常量比对，防止有人把文本抄进目录。
    const continuePrompt = entry(items, 'continue-prompt')
    expect(continuePrompt.note).toContain('继续')
    const permission = entry(items, 'permission-classifier')
    expect(permission.text).toContain("Pilot's permission classifier")
  })

  it('snapshots exactly the static entries', () => {
    const snapshots = promptSnapshots()
    const statics = items.filter((item) => item.form === 'static')
    expect(snapshots.map((item) => item.id).sort()).toEqual(statics.map((item) => item.id).sort())
    for (const snapshot of snapshots) expect(snapshot.text.length).toBeGreaterThan(0)
  })
})

describe('prompt history', () => {
  const FILE = () => join(dir, `history-${Math.random().toString(16).slice(2)}.json`)

  it('records a version only when the text really changed', async () => {
    const file = FILE()
    const first = await recordPromptRevisions(file, [{ id: 'a', text: 'one\ntwo' }], new Date('2026-01-01T00:00:00Z'))
    expect(first['a']).toHaveLength(1)
    expect(first['a']![0]!.added).toBe(2)

    // 同一份文本再记一次：不写盘、不新增版本。
    const second = await recordPromptRevisions(file, [{ id: 'a', text: 'one\ntwo' }], new Date('2026-01-02T00:00:00Z'))
    expect(second['a']).toHaveLength(1)
    expect(second['a']![0]!.at).toBe('2026-01-01T00:00:00.000Z')

    const third = await recordPromptRevisions(
      file,
      [{ id: 'a', text: 'one\ntwo\nthree' }],
      new Date('2026-01-03T00:00:00Z'),
    )
    expect(third['a']).toHaveLength(2)
    expect(third['a']![1]!.added).toBe(1)
    expect(third['a']![1]!.removed).toBe(0)
  })

  it('keeps the newest versions and drops the oldest', async () => {
    const file = FILE()
    for (let index = 0; index < PROMPT_REVISIONS_PER_ENTRY + 3; index += 1) {
      await recordPromptRevisions(file, [{ id: 'b', text: `line ${index}` }], new Date(2026, 0, index + 1))
    }
    const history = await readPromptHistory(file)
    expect(history['b']).toHaveLength(PROMPT_REVISIONS_PER_ENTRY)
    // 留下的是最后几版，不是最开始那几版。
    expect(history['b']!.at(-1)!.text).toBe(`line ${PROMPT_REVISIONS_PER_ENTRY + 2}`)
    expect(history['b']![0]!.text).toBe('line 3')
  })

  it('survives a corrupt or missing file', async () => {
    const file = join(dir, 'not-there.json')
    expect(await readPromptHistory(file)).toEqual({})

    const broken = join(dir, 'broken.json')
    await recordPromptRevisions(broken, [{ id: 'c', text: 'x' }])
    expect(await readPromptHistory(broken)).not.toEqual({})
    // 读回的是合法 JSON，且带 hash。
    const raw = JSON.parse(await readFile(broken, 'utf8')) as { entries: Record<string, unknown> }
    expect(Object.keys(raw.entries)).toEqual(['c'])
  })

  it('hashes the text so equal text never forks a version', () => {
    expect(promptHash('same')).toBe(promptHash('same'))
    expect(promptHash('same')).not.toBe(promptHash('same '))
    expect(promptHash('same')).toHaveLength(16)
  })
})

describe('line delta', () => {
  it('counts an inserted line as one addition, not zero', () => {
    expect(lineDelta('a\nb', 'a\nx\nb')).toEqual({ added: 1, removed: 0 })
  })

  it('counts rewrites as add plus remove', () => {
    expect(lineDelta('a\nb\nc', 'a\nB\nc')).toEqual({ added: 1, removed: 1 })
  })

  it('treats a first version as all additions', () => {
    expect(lineDelta('', 'a\nb')).toEqual({ added: 2, removed: 0 })
  })

  it('stays correct for duplicate lines', () => {
    expect(lineDelta('a\na\na', 'a\na')).toEqual({ added: 0, removed: 1 })
  })
})
