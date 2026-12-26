// 多账号浏览器的工具面：列账号、按平台选号开窗口、关窗口。
//
// 这里刻意不做「猜账号」：同一会话里同平台出现两个以上账号时（只可能是旧数据），
// 工具的返回值把候选摆出来并要求用户确认，而不是替用户挑一个——挑错了会发到
// 别人的号上。正常路径下绑定是替换语义，每个平台每个会话只剩一个号。
import type { AgentToolDefinition, ToolResult } from '../../../shared/types'
import {
  authStateLabel,
  describeChoice,
  describeLease,
  platformLabelOf,
  sessionAmbiguities,
  type BrowserAccount,
  type BrowserAccountView,
} from '../../../shared/browser-accounts'
import type { ToolHost } from './spec'
import { BROWSER_ACCOUNT } from './spec'

function accountLine(account: BrowserAccountView): string {
  // 端口活着不等于「本账号已登录」：端口可能被别的账号或手工开的窗口占着。
  const state = !account.running
    ? account.profileExists
      ? '已打开过（登录态见 auth 字段）'
      : '还没初始化过'
    : account.owned
      ? '现在开着'
      : '端口被别的窗口占着（不能当成本账号复用）'
  // 缓存过的登录态只是参考，最新的结论要 check 一次；两者分开写，不混成一团。
  const auth =
    account.authState === 'unknown'
      ? '登录态未知（没探测过）'
      : `${authStateLabel(account.authState)}（上次探测 ${account.authCheckedAt.slice(0, 16).replace('T', ' ')}）`
  const bound = account.sessions.length > 0 ? `，绑定 ${account.sessions.length} 个会话` : ''
  const lease = account.lease ? `，${describeLease(account.lease)}` : ''
  return `${account.label}（${account.id}）· ${account.platformLabel} · 端口 ${account.port} · ${state} · ${auth}${bound}${lease}`
}

/** 要求用户选择时的统一答复：既列出候选，也说清「没有打开任何窗口」。 */
function chooseResult(
  candidates: BrowserAccount[],
  platform: string,
  reason: 'session-multiple' | 'unbound-multiple' | 'unbound-single',
): ToolResult {
  const isSession = reason === 'session-multiple'
  const head = isSession
    ? `本会话还留着 ${candidates.length} 个${platformLabelOf(platform)}账号（旧版本留下的多绑），需要先确认用哪一个：`
    : reason === 'unbound-single'
      ? `设置里开了「平台只有一个账号也要先确认」，本次会话还没绑过${platformLabelOf(platform)}账号，先确认一下：`
      : `${platformLabelOf(platform)}有 ${candidates.length} 个账号，需要先确认用哪一个：`
  const list = candidates.map((item) => `  - ${item.label}（${item.id}）`).join('\n')
  return {
    ok: false,
    output: '',
    error:
      `${head}\n${list}\n` +
      '没有打开任何浏览器。请把上面这几个账号念给用户，问清这次用哪一个，' +
      '然后用同一个工具带 accountId 再调用一次。不要自己挑一个继续。',
  }
}

export const browserAccountTools: AgentToolDefinition[] = [
  {
    name: BROWSER_ACCOUNT,
    description:
      'Manage logged-in browser accounts. Each account has its own browser profile directory and its own DevTools port, so two accounts of the same platform never overwrite each other\'s login (unlike two tabs in one window). Actions: list = show registered accounts with running state; discover = list browser profile directories that already exist on disk (and hold a past login) but are not registered yet, so one can be imported with create + profileDir instead of asking the user to sign in again; open = launch (or reuse) an account\'s browser and return its DevTools port for app_targets/app_control; open-session = launch every account this session has bound, one port per platform, in a single call; close = shut that account\'s browser down; resolve = decide which account would be used without opening anything; create = register a new account for a platform (no login yet: the first open shows the entry page so the user signs in once); set = rename or adjust an existing account; remove = delete an account (keeps the saved login unless deleteProfile is true); bind = attach an account to this session without opening it; check = probe whether that account is still signed in; lease = take the \'this session is driving that window\' claim; release = give it up when done. Pass platform when you do not know the account id. Binding is per session and per platform: one session may hold an account of each platform at the same time, but only one per platform, so opening or binding a second account of the same platform replaces the previous one and the result names it. When an older registry still has two accounts of that platform bound to this session, open refuses and returns the candidates: ask the user which one to use instead of picking one yourself. An account window is shared: another session may already be driving it, in which case open/lease report the holder instead of interrupting it, and only takeOver=true (after the user agrees) takes it over.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'discover', 'open', 'open-session', 'close', 'resolve', 'create', 'set', 'remove', 'bind', 'check', 'lease', 'release'],
        },
        platform: {
          type: 'string',
          description: 'Platform slug or label, e.g. "xiaohongshu" or "小红书".',
        },
        profileDir: {
          type: 'string',
          description:
            'create/set: absolute browser profile directory. Set it to import a profile that already holds a login (see action=discover), so the user does not have to sign in again.',
        },
        port: {
          type: 'number',
          description:
            'create/set: fixed DevTools port for this account. Omit to let Pilot pick the next free one.',
        },
        accountId: {
          type: 'string',
          description: 'Exact account id from a previous list/resolve. Takes priority over platform.',
        },
        url: { type: 'string', description: 'open: URL to load instead of the account login page.' },
        bind: {
          type: 'boolean',
          description:
            'open: bind the account to this session (default true) so later calls of the same platform pick it automatically.',
        },
        label: {
          type: 'string',
          description: 'create/set: display name for the account, usually the nickname seen after login.',
        },
        notes: { type: 'string', description: 'create/set: free-form note kept with the account.' },
        loginUrl: {
          type: 'string',
          description: 'create/set: entry page opened on first launch. Defaults to the platform preset.',
        },
        deleteProfile: {
          type: 'boolean',
          description:
            'remove: also delete the saved login (the account profile directory). Default false so a mistaken remove does not force a new scan; pass true only when the login must never be reused.',
        },
        takeOver: {
          type: 'boolean',
          description:
            'open/open-session/lease: take the account window away from another session that is driving it. Default false: the call reports the holder instead. Pass true only after the user agreed to interrupt that session.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    risk: 'exec',
    source: 'builtin',
  },
]

export async function runBrowserAccountTool(
  name: string,
  args: Record<string, unknown>,
  host: ToolHost,
): Promise<ToolResult | null> {
  if (name !== BROWSER_ACCOUNT) return null
  const accounts = host.browserAccounts
  if (!accounts) {
    throw new Error('Browser accounts are not available in this context')
  }

  const action = args['action']
  const platform = args['platform']
  const accountId = args['accountId']

  if (action === 'list') {
    const snapshot = await accounts.snapshot()
    // 盘上已经有登录态、只是没登记的目录：这是「登录过但会话账号里看不到」的主因，
    // 每次列表都顺带提一句，否则用户永远不知道可以收编。
    const importHints =
      snapshot.importable.length > 0
        ? [
            '',
            `另发现 ${snapshot.importable.length} 个已存在但未登记的登录态目录（用 action=discover 看具体路径，导入时填 profileDir）：`,
            ...snapshot.importable
              .slice(0, 5)
              .map((item) => `- ${item.platformLabel || '平台未知'}：${item.profileDir}`),
          ]
        : []
    if (snapshot.accounts.length === 0) {
      return {
        ok: true,
        output: [
          '还没有登记任何账号。到「浏览器账号」页新建一个（选平台、起个名字），' +
            '第一次打开时在那里登录一次，之后这个账号的登录态就保存在它自己的 profile 目录里。',
          ...importHints,
        ].join('\n'),
        metadata: { count: 0, importable: snapshot.importable.length },
      }
    }
    const browsers = snapshot.browsers.map((item) => item.label).join('、') || '未找到'
    // 本会话同平台绑了多个号时，先把候选摆出来：这就是「两处判定一致」的那一处。
    const ambiguous = sessionAmbiguities(snapshot.accounts, host.sessionId)
    return {
      ok: true,
      output: [
        `已登记 ${snapshot.accounts.length} 个账号（本机可用浏览器：${browsers}）：`,
        ...snapshot.accounts.map((item) => `- ${accountLine(item)}`),
        ...(ambiguous.length > 0
          ? [
              '',
              '本会话存在同平台多账号，使用前必须由用户点名：',
              ...ambiguous.map(
                (group) =>
                  `- ${group.platformLabel}：${group.accounts.map((item) => `${item.label}（${item.id}）`).join('、')}`,
              ),
            ]
          : []),
        ...importHints,
      ].join('\n'),
      metadata: {
        count: snapshot.accounts.length,
        ambiguous: ambiguous.length,
        importable: snapshot.importable.length,
      },
    }
  }

  if (action === 'resolve') {
    const choice = await accounts.resolve({
      ...(platform !== undefined ? { platform } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(host.sessionId ? { sessionId: host.sessionId } : {}),
    })
    if (choice.status === 'choose') {
      return chooseResult(choice.candidates, choice.platform, choice.reason)
    }
    return {
      ok: choice.status === 'ok',
      output: describeChoice(choice),
      ...(choice.status === 'ok' ? {} : { error: describeChoice(choice) }),
      metadata: choice.status === 'ok' ? { accountId: choice.account.id, port: choice.account.port } : {},
    }
  }

  if (action === 'discover') {
    const snapshot = await accounts.snapshot()
    const candidates = snapshot.importable
    if (candidates.length === 0) {
      return {
        ok: true,
        output:
          '没有发现未登记的登录态目录。扫过的范围：应用数据目录的 browser-profiles/，以及每个工作区的 tmp/（只认名字含 profile 的目录）。',
        metadata: { count: 0 },
      }
    }
    return {
      ok: true,
      output: [
        `发现 ${candidates.length} 个已存在但未登记的 profile 目录（里面有 Chromium 写过的登录态）：`,
        ...candidates.map(
          (item) =>
            `- ${item.platformLabel || '平台未知'}｜${item.profileDir}｜来源 ${item.source}｜最后写入 ${item.modifiedAt.slice(0, 16).replace('T', ' ')}`,
        ),
        '',
        '导入方式：create（或 set）时把这个绝对路径填进 profileDir，并把 platform 填对（平台未知时必须向用户确认）。',
        '导入前先问用户这个目录是不是他本人要用的：有些目录是别的工具（如 zhua-zhua 的脚本）正在用的，两个工具抢同一份登录态会互相顶号。',
      ].join('\n'),
      metadata: { count: candidates.length, dirs: candidates.map((item) => item.profileDir) },
    }
  }

  if (action === 'create' || action === 'set') {
    const existing = typeof accountId === 'string' ? accountId.trim() : ''
    if (action === 'set' && !existing) {
      throw new Error('set 需要 accountId：先用 list 找到要改的账号')
    }
    const label = typeof args['label'] === 'string' ? args['label'].trim() : ''
    const notes = args['notes']
    const loginUrl = args['loginUrl']
    if (action === 'create' && typeof platform !== 'string' && !label) {
      throw new Error('create 需要 platform（平台名或 slug，如 小红书 / xiaohongshu）')
    }
    const account = await accounts.save({
      ...(existing ? { id: existing } : {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(label ? { label } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(loginUrl !== undefined ? { loginUrl } : {}),
      ...(typeof args['profileDir'] === 'string' && args['profileDir'].trim()
        ? { profileDir: args['profileDir'].trim() }
        : {}),
      ...(typeof args['port'] === 'number' ? { port: args['port'] } : {}),
    })
    return {
      ok: true,
      output: [
        action === 'create'
          ? `已新建${account.platformLabel}账号「${account.label}」（${account.id}）。`
          : `已更新账号「${account.label}」（${account.id}）。`,
        `profile 目录：${account.profileDir}`,
        `端口：${account.port}`,
        typeof args['profileDir'] === 'string' && args['profileDir'].trim()
          ? '这个目录是现成的：里面的登录态会被直接沿用，先用 open 打开它、再用 check 确认一次是否还登录着。'
          : '现在还没有登录态：第一次 open 会在那个账号自己的窗口里打开入口页，让用户登录一次即可，之后登录态就存在这份 profile 里。',
      ].join('\n'),
      metadata: { accountId: account.id, port: account.port, platform: account.platform },
    }
  }

  if (action === 'remove') {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new Error('remove 需要 accountId：先用 list 确认要删哪个账号')
    }
    const id = accountId.trim()
    const target = (await accounts.snapshot()).accounts.find((item) => item.id === id)
    if (!target) throw new Error(`没有这个账号：${id}`)
    // 默认保留 profile：删账号是高频误操作，删掉登录态却要用户重新扫码。
    const deleteProfile = args['deleteProfile'] === true
    await accounts.remove(id, { deleteProfile })
    return {
      ok: true,
      output: [
        `已删除账号「${target.label}」（${id}），并从 ${target.sessions.length} 个会话上解绑。`,
        deleteProfile
          ? '它的 profile 目录（登录态）也已删除。'
          : `登录态仍保留在 ${target.profileDir}；确认以后都不用了再带 deleteProfile: true 调一次。`,
      ].join('\n'),
      metadata: { accountId: id, deleteProfile },
    }
  }

  if (action === 'bind') {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new Error('bind 需要 accountId：先用 list 或 resolve 拿到账号 id')
    }
    if (!host.sessionId) {
      throw new Error('bind 需要会话上下文：当前这一次运行没有会话 id')
    }
    const bound = await accounts.bind(host.sessionId, accountId.trim())
    if (!bound) throw new Error(`没有这个账号：${accountId}`)
    const replaced = bound.replaced.map((item) => item.label).join('、')
    return {
      ok: true,
      output: [
        `「${bound.account.label}」已绑定到本会话。`,
        replaced ? `同平台旧号「${replaced}」已解绑：每个平台只绑一个。` : '',
        '绑定只决定本会话用哪个号，不打开窗口；要操作页面用 open。',
      ]
        .filter(Boolean)
        .join('\n'),
      metadata: {
        accountId: bound.account.id,
        platform: bound.account.platform,
        replaced: bound.replaced.length,
      },
    }
  }

  if (action === 'lease' || action === 'release') {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new Error(`${action} 需要 accountId：先用 list 或 resolve 拿到账号 id`)
    }
    const target = accountId.trim()
    const sessionId = host.sessionId
    if (!sessionId) throw new Error('当前宿主没有会话 id，无法记租约')
    if (action === 'release') {
      const released = await accounts.releaseLease(target, sessionId)
      return {
        ok: true,
        output: released
          ? `已放开「${target}」：其他会话现在可以接管这个窗口。`
          : `「${target}」本来就没被本会话占用，无需放开。`,
        metadata: { released },
      }
    }
    const lease = await accounts.acquireLease(target, sessionId, {
      takeOver: args['takeOver'] === true,
    })
    if (!lease.ok) {
      return {
        ok: false,
        output: '',
        error: [
          `「${target}」现在由${describeLease(lease.holder)}。`,
          '同一个账号只有一个浏览器窗口，两个会话同时操作会互相把页面跳走、互相点错按钮。',
          '等那个会话做完，或者用户明确同意后带 takeOver=true 再调用一次接管它。',
        ].join('\n'),
        metadata: { accountId: target, busy: true, holder: lease.holder.sessionId },
      }
    }
    return {
      ok: true,
      output: [
        lease.previous
          ? `已从会话 ${lease.previous.sessionId} 接管「${target}」的窗口。`
          : `本会话现在占用「${target}」的窗口。`,
        '用完可以带 action=release 让出去；关闭窗口不会自动解除绑定。',
      ].join('\n'),
      metadata: { accountId: target, sessionId },
    }
  }

  if (action === 'check') {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new Error('check 需要 accountId：先用 list 或 resolve 拿到账号 id')
    }
    const { account, probe } = await accounts.check(accountId.trim())
    const ready = probe.state === 'signed-in'
    return {
      ok: ready,
      output: ready
        ? [
            `「${account.label}」现在是登录状态，可以直接发文。`,
            `依据：${probe.reason}`,
            `页面：${probe.url ?? '（未读到）'} · 端口 ${account.port}`,
          ].join('\n')
        : '',
      ...(ready
        ? {}
        : {
            error: [
              `「${account.label}」现在不能直接用：${authStateLabel(probe.state)}。`,
              `依据：${probe.reason}`,
              probe.state === 'signed-out'
                ? '请让用户在该账号的窗口里登录一次（只需这一次，之后登录态就存在它自己的 profile 里）；不要试着替用户输密码或扫码。'
                : `先用 open 打开它（端口 ${account.port}）并让用户确认登录，然后再 check 一次。`,
            ].join('\n'),
          }),
      metadata: {
        accountId: account.id,
        port: account.port,
        state: probe.state,
        ...(probe.url ? { url: probe.url } : {}),
        checkedAt: probe.checkedAt,
      },
    }
  }

  if (action === 'close') {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new Error('close 需要 accountId：先用 list 或 resolve 拿到账号 id')
    }
    const closed = await accounts.close(accountId.trim())
    return {
      ok: closed,
      output: closed ? `已关闭 ${accountId}` : '',
      ...(closed ? {} : { error: `端口上没有正在运行的浏览器（${accountId}），可能本来就关着。` }),
    }
  }

  const url = typeof args['url'] === 'string' && args['url'].trim() ? args['url'].trim() : undefined
  const bind = args['bind'] !== false
  const takeOver = args['takeOver'] === true

  if (action === 'open-session') {
    const sessionId = host.sessionId
    if (!sessionId) throw new Error('当前宿主没有会话 id，无法按会话开窗口')
    const snapshot = await accounts.snapshot()
    const mine = snapshot.accounts.filter((item) => item.sessions.includes(sessionId))
    if (mine.length === 0) {
      return {
        ok: false,
        output: '',
        error:
          '本会话还没绑定任何账号。先用 bind 或在 open 时带上平台绑定一个，然后再一次开齐——' +
          '每个平台开哪个号必须先由用户确认，不替你猜。',
      }
    }
    const lines: string[] = []
    const ports: Record<string, number> = {}
    let failed = 0
    for (const item of mine) {
      const lease = await accounts.acquireLease(item.id, sessionId, { takeOver })
      if (!lease.ok) {
        lines.push(`- ${item.label}（${item.platformLabel}）跳过：${describeLease(lease.holder)}`)
        failed += 1
        continue
      }
      try {
        const result = await accounts.open(item.id, { ...(url ? { url } : {}) })
        ports[item.platform] = result.outcome.port
        lines.push(
          `- ${result.account.label}（${result.account.platformLabel}）→ 端口 ${result.outcome.port}` +
            (result.outcome.state === 'running' ? '，复用已打开的窗口' : '，新起窗口') +
            (result.outcome.focused ? '（已切到前台）' : '（未能切到前台）'),
        )
      } catch (error) {
        lines.push(
          `- ${item.label}（${item.platformLabel}）打开失败：${error instanceof Error ? error.message : String(error)}`,
        )
        failed += 1
      }
    }
    const opened = Object.keys(ports).length
    return {
      ok: failed === 0,
      output: [
        `本会话共绑定 ${mine.length} 个账号，已开 ${opened} 个窗口：`,
        ...lines,
        opened > 0 ? '接下来 app_control 用对应平台的 port 操作，别把两个平台的端口弄混。' : '',
        failed > 0 ? '跳过的账号要么被别的会话占着，要么启动失败；先处理再重试。' : '',
      ]
        .filter(Boolean)
        .join('\n'),
      ...(failed > 0 && opened === 0 ? { error: '一个窗口都没开起来，原因见上面每一行。' } : {}),
      metadata: { opened, failed, ports },
    }
  }

  if (action !== 'open') {
    throw new Error(
      'action must be one of list, discover, open, open-session, close, resolve, create, set, remove, bind, check, lease, release',
    )
  }

  const choice = await accounts.resolve({
    ...(platform !== undefined ? { platform } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(host.sessionId ? { sessionId: host.sessionId } : {}),
  })
  if (choice.status === 'choose') {
    return chooseResult(choice.candidates, choice.platform, choice.reason)
  }
  if (choice.status !== 'ok') {
    const text = describeChoice(choice)
    return {
      ok: false,
      output: '',
      error:
        choice.status === 'none'
          ? `${text}。先到「浏览器账号」页新建一个「${platformLabelOf(choice.platform)}」账号并在里面登录一次，然后再调用本工具。`
          : text,
    }
  }

  // 窗口是共享资源：先拿租约再开，被别人占着时不抢（除非用户同意）。
  if (host.sessionId) {
    const lease = await accounts.acquireLease(choice.account.id, host.sessionId, { takeOver })
    if (!lease.ok) {
      return {
        ok: false,
        output: '',
        error: [
          `「${choice.account.label}」的窗口现在由${describeLease(lease.holder)}。`,
          '同一个账号只有一个浏览器窗口：直接打开会和那个会话的操作互相打断。',
          '等对方做完，或者用户明确同意后带 takeOver=true 重新调用。',
        ].join('\n'),
        metadata: {
          accountId: choice.account.id,
          busy: true,
          holder: lease.holder.sessionId,
        },
      }
    }
  }
  const opened = await accounts.open(choice.account.id, {
    ...(url ? { url } : {}),
    ...(bind && host.sessionId ? { bindSessionId: host.sessionId } : {}),
  })
  const account = opened.account
  const outcome = opened.outcome
  const replaced = (opened.replaced ?? []).map((item) => item.label).join('、')
  return {
    ok: true,
    output: [
      `${outcome.state === 'running' ? '复用已打开的' : '已启动'}${account.platformLabel}账号「${account.label}」。`,
      `DevTools 端口：${outcome.port}（用 app_targets / app_control 的 port 参数连它）`,
      `profile 目录：${account.profileDir}`,
      account.loginUrl ? `登录/入口页：${account.loginUrl}` : '',
      outcome.navigatedUrl ? `已把复用的窗口导航到：${outcome.navigatedUrl}` : '',
      outcome.focused
        ? '窗口已切到前台（最小化会先还原）：登录/扫码由用户自己完成，Pilot 不代填凭据。'
        : outcome.state === 'running'
          ? '这次没能把窗口切到前台：用户可能看不到它，可以从任务栏把它点开，或用 app_control 截图确认。'
          : '',
      outcome.state === 'started'
        ? '窗口是新起的：如果里面还是登录页，需要用户自己扫码或输入密码完成登录，Pilot 不代填凭据。'
        : '',
      opened.outcome.adopted
        ? '这个窗口原本没有启动标记，已由用户认领给本账号；下次打开会直接复用。'
        : '',
      bind && host.sessionId ? `已把本会话的${account.platformLabel}定为「${account.label}」。` : '',
      replaced
        ? `本会话原来用的${account.platformLabel}账号「${replaced}」已解绑：一个会话的同一平台只绑一个号。`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
    metadata: {
      accountId: account.id,
      port: outcome.port,
      state: outcome.state,
      profileDir: account.profileDir,
      ...(outcome.pid ? { pid: outcome.pid } : {}),
    },
  }
}

/** 界面与工具共用同一套判定；面板直接引用 shared 的 resolveAccount。 */
