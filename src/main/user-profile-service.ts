/**
 * 用户画像的落盘与学习入口。
 *
 * 为什么单独一个 JSON 文件（`~/.pilot/user-profile.json`）而不是塞进主 store：
 * - 这份数据跟着「人」走，不跟工作区走，换仓库、换会话都该保留；
 * - 它每一轮运行都可能被追加，走 store 的整体 save 会牵连会话与工作区索引；
 * - 独立文件被手改坏时最多是画像不生效，不会让会话起不来。
 *
 * 写盘沿用账号注册表那套「排队 → 读 → 改 → 写（临时文件 + rename）」：
 * Windows 上并发写同一个临时文件实测会 rename ENOENT，而且并发「读—改—写」
 * 会互相覆盖，所以修改一律经过 `mutate` 这一个入口。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  addProfileFact,
  emptyUserProfile,
  extractStatedPreferences,
  mergeProfileFacts,
  normalizeUserProfile,
  recordUsage,
  removeProfileFact,
  type UsageEvent,
  type UserProfile,
  type UserProfileFact,
  type UserProfileKind,
} from '../shared/user-profile'

const STORE_FILE = 'user-profile.json'

/** 修改函数返回「新结果 + 是否要写盘」，避免无变化也重写文件。 */
interface Mutation<T> {
  result: T
  changed: boolean
}

export class UserProfileStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly userDataDir: string) {}

  get filePath(): string {
    return join(this.userDataDir, STORE_FILE)
  }

  private async read(): Promise<UserProfile> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      return normalizeUserProfile(JSON.parse(raw) as unknown)
    } catch {
      // 首次启动、文件被删、内容损坏：都按空画像处理。画像不是启动前提。
      return emptyUserProfile()
    }
  }

  /** 临时文件 + rename：中途崩溃不会留下半截 JSON。调用方已在 mutate 队列里。 */
  private async writeNow(profile: UserProfile): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true })
    const path = this.filePath
    const tmp = `${path}.${randomUUID()}.tmp`
    await writeFile(tmp, `${JSON.stringify(profile, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  }

  private mutate<T>(fn: (profile: UserProfile) => Mutation<T>): Promise<T> {
    const task = async (): Promise<T> => {
      const profile = await this.read()
      const { result, changed } = fn(profile)
      if (changed) await this.writeNow(profile)
      return result
    }
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** 界面读取用；包含 usage，便于展示「画像从哪些使用习惯里来」。 */
  async view(): Promise<UserProfile> {
    return this.read()
  }

  async setEnabled(enabled: boolean): Promise<UserProfile> {
    return this.mutate((profile) => {
      profile.enabled = enabled
      profile.updatedAt = new Date().toISOString()
      return { result: profile, changed: true }
    })
  }

  /**
   * 从一段用户原话里学习长期偏好。
   *
   * 只在真的抽到东西时写盘：绝大多数消息不包含长期偏好，若每条都重写文件，
   * 每轮运行都会多一次磁盘写入。返回本次新增与再次命中的内容，供调用方
   * 决定是否提示用户。
   */
  async learnFromPrompt(
    text: string,
  ): Promise<{ added: UserProfileFact[]; raised: UserProfileFact[] }> {
    const candidates = extractStatedPreferences(text)
    if (candidates.length === 0) return { added: [], raised: [] }
    return this.mutate((profile) => {
      if (!profile.enabled) return { result: { added: [], raised: [] }, changed: false }
      const now = new Date().toISOString()
      const merged = mergeProfileFacts(profile, candidates, now, () => randomUUID())
      if (merged.added.length === 0 && merged.raised.length === 0) {
        return { result: { added: [], raised: [] }, changed: false }
      }
      profile.facts = merged.profile.facts
      profile.updatedAt = now
      return { result: { added: merged.added, raised: merged.raised }, changed: true }
    })
  }

  /** 模型调用 remember_preference 时写入；与启发式共用去重与容量规则。 */
  async addFact(input: {
    kind: UserProfileKind
    content: string
    source: 'agent' | 'manual'
    evidence?: string
  }): Promise<{ fact: UserProfileFact | null; existing: boolean }> {
    return this.mutate<{ fact: UserProfileFact | null; existing: boolean }>((profile) => {
      const now = new Date().toISOString()
      const added = addProfileFact(profile, input, now, () => randomUUID())
      if (!added.fact) return { result: { fact: null, existing: false }, changed: false }
      profile.facts = added.profile.facts
      profile.updatedAt = now
      return { result: { fact: added.fact, existing: added.existing }, changed: true }
    })
  }

  async removeFact(id: string): Promise<UserProfile> {
    return this.mutate((profile) => {
      profile.facts = removeProfileFact(profile, id, new Date().toISOString()).facts
      profile.updatedAt = new Date().toISOString()
      return { result: profile, changed: true }
    })
  }

  async clearFacts(): Promise<UserProfile> {
    return this.mutate((profile) => {
      profile.facts = []
      profile.updatedAt = new Date().toISOString()
      return { result: profile, changed: true }
    })
  }

  /** 关掉学习时连使用统计也停：用户关的是「别再看我」，不是「别记这一项」。 */
  async recordRun(event: UsageEvent): Promise<void> {
    return this.mutate((profile) => {
      if (!profile.enabled) return { result: undefined, changed: false }
      const now = new Date().toISOString()
      profile.usage = recordUsage(profile.usage, event, now)
      profile.updatedAt = now
      return { result: undefined, changed: true }
    })
  }
}

const stores = new Map<string, UserProfileStore>()

/**
 * 按 userData 目录复用同一个实例：runner 每轮都会要画像，重复 new 没有意义，
 * 而按目录缓存也让测试可以各用各的临时目录。
 */
export function userProfileService(userDataDir: string): UserProfileStore {
  const key = userDataDir || ''
  const existing = stores.get(key)
  if (existing) return existing
  const created = new UserProfileStore(key)
  stores.set(key, created)
  return created
}
