import { describe, expect, it } from 'vitest'
import {
  dirOfRelative,
  looksLikeLocalPath,
  pathLabel,
  stripLineSuffix,
  toWorkspacePath,
  workspaceRelativeOf,
} from '../src/renderer/src/inline-path'

const ROOT = 'E:\\code\\agent\\manbu-agent-workspace'

describe('stripLineSuffix', () => {
  it('去掉结尾行号、行区间与 #L 写法', () => {
    expect(stripLineSuffix('src/main/store.ts:2668')).toBe('src/main/store.ts')
    expect(stripLineSuffix('src/main/store.ts:2668:12')).toBe('src/main/store.ts')
    expect(stripLineSuffix('src/main/store.ts:2668-2690')).toBe('src/main/store.ts')
    expect(stripLineSuffix('src/main/store.ts#L2668-L2690')).toBe('src/main/store.ts')
  })

  it('保留盘符自带的那一个冒号', () => {
    expect(stripLineSuffix('E:\\code\\x\\a.ts')).toBe('E:\\code\\x\\a.ts')
    expect(stripLineSuffix('E:\\code\\x\\a.ts:12')).toBe('E:\\code\\x\\a.ts')
  })

  it('去掉包裹的反引号与引号', () => {
    expect(stripLineSuffix('`src/a.ts`')).toBe('src/a.ts')
    expect(stripLineSuffix('"src/a.ts"')).toBe('src/a.ts')
  })
})

describe('looksLikeLocalPath', () => {
  it('认盘符路径与多段 POSIX 路径', () => {
    expect(looksLikeLocalPath('E:\\code\\agent\\manbu-agent-workspace\\pilot')).toBe(true)
    expect(looksLikeLocalPath('E:/code/agent/x/pilot/package.json')).toBe(true)
    expect(looksLikeLocalPath('/usr/local/lib/node')).toBe(true)
  })

  it('认带扩展名的工作区相对路径', () => {
    expect(looksLikeLocalPath('src/main/store.ts')).toBe(true)
    expect(looksLikeLocalPath('pilot/scripts/run-digest.mjs:12')).toBe(true)
    expect(looksLikeLocalPath('./src/a/b.md')).toBe(true)
  })

  it('不认 URL、单段路径与普通斜杠词', () => {
    expect(looksLikeLocalPath('http://localhost:46832/media/x.png')).toBe(false)
    expect(looksLikeLocalPath('https://example.com/a/b')).toBe(false)
    expect(looksLikeLocalPath('/media')).toBe(false)
    expect(looksLikeLocalPath('and/or')).toBe(false)
    expect(looksLikeLocalPath('GET/POST')).toBe(false)
    expect(looksLikeLocalPath('C:\\')).toBe(false)
    expect(looksLikeLocalPath('')).toBe(false)
  })

  it('不认没有扩展名的相对路径（正文里的单词组合太多）', () => {
    expect(looksLikeLocalPath('src/main')).toBe(false)
    expect(looksLikeLocalPath('a/b/c')).toBe(false)
  })
})

describe('workspaceRelativeOf', () => {
  it('同一盘符下换算出相对路径，分隔符统一', () => {
    expect(workspaceRelativeOf(ROOT, 'E:\\code\\agent\\manbu-agent-workspace\\pilot\\pilot\\src\\a.ts')).toBe(
      'pilot/pilot/src/a.ts',
    )
    expect(workspaceRelativeOf(ROOT, 'E:/code/agent/manbu-agent-workspace/pilot')).toBe('pilot')
  })

  it('盘符与目录大小写不敏感', () => {
    expect(workspaceRelativeOf(ROOT, 'e:\\code\\agent\\MANBU-agentsss'.replace('sss', '-workspace'))).toBe('.')
  })

  it('工作区之外返回 null，前缀相近的兄弟目录也不算', () => {
    expect(workspaceRelativeOf(ROOT, 'E:\\code\\agent\\other\\a.ts')).toBe(null)
    expect(workspaceRelativeOf(ROOT, 'E:\\code\\agent\\manbu-agent-workspace-2\\a.ts')).toBe(null)
    expect(workspaceRelativeOf('', 'E:\\a\\b')).toBe(null)
  })
})

describe('toWorkspacePath', () => {
  it('绝对路径在工作区里 → 相对路径；在工作区外 → null', () => {
    expect(toWorkspacePath(ROOT, 'E:\\code\\agent\\manbu-agent-workspace\\pilot\\a.ts:8')).toBe('pilot/a.ts')
    expect(toWorkspacePath(ROOT, 'D:\\other\\a.ts')).toBe(null)
  })

  it('相对路径原样返回（去掉 ./）', () => {
    expect(toWorkspacePath(ROOT, 'src/main/store.ts:2668')).toBe('src/main/store.ts')
    expect(toWorkspacePath(null, './a/b.ts')).toBe('a/b.ts')
    expect(toWorkspacePath(ROOT, 'E:\\code\\agent\\manbu-agent-workspace')).toBe(null)
  })
})

describe('dirOfRelative', () => {
  it('取父目录，根目录下的文件落在 .', () => {
    expect(dirOfRelative('pilot/pilot/src/a.ts')).toBe('pilot/pilot/src')
    expect(dirOfRelative('a.ts')).toBe('.')
    expect(dirOfRelative('pilot\\a.ts')).toBe('pilot')
  })
})

describe('pathLabel', () => {
  it('显示上一级目录 + 文件名，并保留行号', () => {
    expect(pathLabel('E:\\code\\agent\\manbu-agent-workspace\\pilot\\pilot\\src\\main\\store.ts:2668')).toBe(
      'main/store.ts:2668',
    )
    expect(pathLabel('src/a.ts')).toBe('src/a.ts')
  })

  it('上级目录过长时只留文件名', () => {
    expect(pathLabel('a/very-long-directory-name/x.ts')).toBe('x.ts')
  })
})
