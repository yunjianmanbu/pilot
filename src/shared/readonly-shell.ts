/**
 * Shell command lines that only read: the single source for both hosts.
 *
 * The permission layer (main/agent/permissions.ts) auto-allows these through
 * the sandbox, and the transcript (renderer/src/ui.ts) uses the same predicate
 * to tell a read-only follow-up from the run still working: a report followed
 * only by look-ups and plan updates is still the answer, not a mid-run note.
 * Extracted from permissions.ts so the two sides cannot drift.
 */
export const READ_ONLY_COMMANDS = new Set([
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'du',
  'df',
  'which',
  'where',
  'whoami',
  'hostname',
  'echo',
  'tree',
  // `test -f path` / `[ -f path ]` only look at the filesystem; they are how
  // real inspection probes for a config file.
  'test',
  '[',
  // Plain text filters and probes with no write switch of their own. They are
  // the ones real inspection lines are made of (`grep -c x f | sort | uniq -c`,
  // `cut -d: -f1`, `md5sum f`, `basename p`). Anything that *can* be pointed at
  // an output file keeps a branch of its own in `isReadOnlyArgv`: `sort -o`,
  // `uniq in out`, `diff --to-file`, `date -s`.
  'cut',
  'tr',
  'comm',
  'cmp',
  'nl',
  'rev',
  'seq',
  'fold',
  'expand',
  'basename',
  'dirname',
  'md5sum',
  'sha256sum',
  'printf',
  'od',
  'hexdump',
])


/**
 * Read-only commands where the short `-o` names an output *file*. For every
 * other command on the read-only list `-o` means something else — `find -o` is
 * a logical OR, `grep -o` prints only the match, `ls -o` drops the group
 * column — so the check has to be per command instead of line-wide.
 */
export const OUTPUT_FILE_SHORT_OPTION = new Set(['sort', 'tree'])

/**
 * Split a command line into simple commands on `&&`, `||`, `;`, `|`,
 * redirections, subshell parentheses and newlines, honouring quotes. Returns
 * null when the line cannot be parsed (unclosed quote or a nested command
 * substitution), so callers can fall back to a conservative text check.
 */
export function splitCommandSegments(command: string): string[][] | null {
  const segments: string[][] = []
  let tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  const flushToken = (): void => {
    if (current) {
      tokens.push(current)
      current = ''
    }
  }
  const flushSegment = (): void => {
    flushToken()
    if (tokens.length > 0) segments.push(tokens)
    tokens = []
  }
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? ''
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      else if (char === '\\' && /["\\$`]/.test(command[index + 1] ?? '')) escaped = true
      else current += char
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    // A nested command substitution hides another command line; do not guess.
    if (char === '`' || (char === '$' && command[index + 1] === '(')) return null
    if (/\s/.test(char)) {
      flushToken()
      continue
    }
    if (
      char === '&' ||
      char === '|' ||
      char === ';' ||
      char === '>' ||
      char === '<' ||
      char === '(' ||
      char === ')'
    ) {
      flushSegment()
      continue
    }
    current += char
  }
  if (escaped || quote) return null
  flushSegment()
  return segments
}

export function executableBase(token: string): string {
  return basename(token).replace(/\.(?:cmd|exe|bat|ps1)$/i, '')
}

/** Skip leading `VAR=value` assignments and transparent command wrappers. */
export function commandStart(tokens: string[]): number {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index] ?? ''
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1
      continue
    }
    const name = executableBase(token)
    if (['env', 'command', 'exec', 'nohup', 'time', 'nice'].includes(name)) {
      index += 1
      continue
    }
    // `timeout 170 find …` / `timeout -s KILL 5 cmd`: the duration and its own
    // options belong to timeout, not to the command it wraps. Without this the
    // wrapped command looked like an unknown executable and every read such as
    // `timeout 60 find . -name .git -prune` was treated as a possible rewrite.
    if (name === 'timeout' && index + 1 < tokens.length) {
      let cursor = index + 1
      while (cursor < tokens.length) {
        const arg = tokens[cursor] ?? ''
        if (/^(?:-s|--signal|-k|--kill-after)$/.test(arg)) {
          cursor += 2
          continue
        }
        if (arg.startsWith('-')) {
          cursor += 1
          continue
        }
        if (/^\d+(?:\.\d+)?[smhd]?$/.test(arg)) cursor += 1
        break
      }
      index = cursor
      continue
    }
    break
  }
  return index
}

export function shellTokens(command: string): string[] | null {
  if (/[|&;<>()`$\r\n]/.test(command)) return null
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char ?? '')) {
      if (current) tokens.push(current)
      current = ''
      continue
    }
    if (char === '\\') {
      index += 1
      current += command[index] ?? ''
      continue
    }
    current += char
  }
  if (quote) return null
  if (current) tokens.push(current)
  return tokens.length > 0 ? tokens : null
}

export function basename(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
}

export function gitSubcommand(tokens: string[]): string | null {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token || token.startsWith('-')) continue
    return token.toLowerCase()
  }
  return null
}

export const READ_ONLY_GIT = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'branch',
  'remote',
  'describe',
  'check-ignore',
  'tag',
])

/**
 * `ssh host 'ls -d .git; cat package.json'` 本身只建立连接，真正要判的是远端那条命令
 * 行。日常排查里这种只读 ssh 很多，整条当成「可能改写」会把它硬拒在受保护路径规则上。
 * 选项只承认白名单：`-o ProxyCommand=…`、`-E logfile` 这类能在**本地**执行或写文件的
 * 选项一律不算只读；没有远端命令（单纯登入）也不算。
 */
export const SSH_FLAGS = new Set(['-t', '-T', '-n', '-q', '-v', '-4', '-6', '-C'])
export const SSH_VALUE_OPTIONS = new Set(['-o', '-p', '-i', '-l', '-F'])

export function isReadOnlySsh(tokens: string[], depth: number): boolean {
  if (depth > 2) return false
  let index = 1
  let host: string | null = null
  while (index < tokens.length) {
    const token = tokens[index] ?? ''
    if (token === '--') {
      index += 1
      host = tokens[index] ?? null
      index += 1
      break
    }
    if (SSH_VALUE_OPTIONS.has(token)) {
      const value = tokens[index + 1] ?? ''
      if (token === '-o' && /^(?:ProxyCommand|LocalCommand|PermitLocalCommand|RemoteCommand)(=|$)/i.test(value)) {
        return false
      }
      index += 2
      continue
    }
    if (SSH_FLAGS.has(token)) {
      index += 1
      continue
    }
    if (token.startsWith('-')) return false
    host = token
    index += 1
    break
  }
  if (!host) return false
  const remote = tokens.slice(index).join(' ').trim()
  if (!remote) return false
  return isReadOnlyShellText(remote, depth + 1)
}

export function isReadOnlyArgv(tokens: string[], depth = 0): boolean {
  const start = commandStart(tokens)
  // `timeout 60 find …` / `env FOO=1 git log`: the wrapper and its options run
  // nothing by themselves, so the command it wraps is what has to be judged.
  if (start > 0 && start < tokens.length && depth < 4) {
    return isReadOnlyArgv(tokens.slice(start), depth + 1)
  }
  const executable = basename(tokens[0] ?? '')
  if (!executable) return false
  if (executable === 'ssh') return isReadOnlySsh(tokens, depth)
  // Some otherwise read-only commands can write through an output option.
  // `--output=…` is unambiguous wherever it appears; the short `-o` is not.
  if (tokens.some((token) => /^--output(=|$)/.test(token))) return false
  if (OUTPUT_FILE_SHORT_OPTION.has(executable) && tokens.some((token) => token === '-o')) {
    return false
  }
  if (executable === 'git') {
    const sub = gitSubcommand(tokens)
    if (!sub || !READ_ONLY_GIT.has(sub)) return false
    // Options that write files, run helpers/config or open a pager can turn a
    // read-only git subcommand into arbitrary execution or out-of-workspace IO.
    if (
      tokens.some(
        (token) =>
          /^(--output|--ext-diff|--textconv|--exec-path|--config-env|--git-dir|--work-tree)(=|$)/.test(
            token,
          ) ||
          token === '-c',
      )
    ) {
      return false
    }
    if (sub === 'branch') {
      const rest = tokens.slice(2)
      return rest.every(
        (token) => /^(?:-[arvl]+|--(?:all|remotes|verbose|list|show-current))$/.test(token),
      )
    }
    if (sub === 'tag') {
      const rest = tokens.slice(2)
      return rest.length === 0 || (rest.length === 1 && /^(?:-l|--list)$/.test(rest[0] ?? ''))
    }
    if (sub === 'remote') {
      const rest = tokens.slice(2)
      return rest.length === 0 || (rest.length === 1 && /^(?:-v|--verbose)$/.test(rest[0] ?? ''))
    }
    return true
  }
  if (executable === 'node' || executable === 'npm' || executable === 'pnpm') {
    return tokens.slice(1).every((token) => token === '--version' || token === '-v')
  }
  if (executable === 'sort') {
    // `-o`/`--output` are already rejected for every command above. What is
    // left are the two switches that reach outside sort's own stdout: a
    // temporary directory and a program to compress spills with.
    return !tokens.some((token) =>
      /^(?:-T$|--temporary-directory(?:=|$)|--compress-program(?:=|$))/.test(token),
    )
  }
  if (executable === 'uniq') {
    // `uniq in.txt out.txt` writes its second positional argument.
    return tokens.slice(1).filter((token) => !token.startsWith('-')).length <= 1
  }
  if (executable === 'diff') {
    return !tokens.some((token) => /^--to-file(=|$)/.test(token))
  }
  if (executable === 'date') {
    // `date -s` / `date --set=...` changes the system clock.
    return !tokens.some((token) => token === '-s' || /^--set(=|$)/.test(token))
  }
  if (executable === 'grep' || executable === 'rg') {
    // grep/rg can execute helpers; only allow the plain search forms.
    return !tokens.some((token) => /^(?:-e|--exec|-P|--pre)$|^--pre=/.test(token))
  }
  if (executable === 'find') {
    // find walks directories unless a predicate writes or runs something.
    return !tokens.some((token) =>
      /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)(?:=|$)/.test(token) ||
      token === '-delete',
    )
  }
  if (executable === 'sed') {
    return sedArguments(tokens, false) !== null
  }
  return READ_ONLY_COMMANDS.has(executable)
}

/** Shell builtins that only change the interpreter's own state. */
export const READ_ONLY_SEGMENT_HEADS = new Set(['cd', 'pushd', 'popd'])

/**
 * Compound-statement structure. `for`/`case` headers only list words, so they are
 * read-only by themselves; the remaining keywords are prefixes whose body is a
 * separate command and must still be judged (`do rm -rf .pilot` writes).
 */
export const SHELL_HEADER_SEGMENTS = new Set(['for', 'case', 'select'])
export const SHELL_KEYWORD_PREFIXES = new Set([
  'do',
  'done',
  'then',
  'else',
  'elif',
  'fi',
  'esac',
  'while',
  'until',
  'if',
  'in',
  '{',
  '}',
  '!',
])

/**
 * Redirections that cannot create a file: `2>/dev/null`, `>NUL`, `2>&1`.
 * Dropping them keeps `cd X && ls 2>/dev/null` recognisable as a read, while a
 * real `> out.txt` still produces a segment that fails the read-only test.
 */
export const HARMLESS_REDIRECT = /(?:\d*&?(?:>>?)\s*(?:\/dev\/null|NUL|nul)(?=$|[\s;&|]))|(?:\d*>&\d+)/gi

export function isReadOnlySegment(tokens: string[], depth = 0): boolean {
  const start = commandStart(tokens)
  // A segment made only of `VAR=value` assignments runs no command at all.
  if (start >= tokens.length) return true
  const head = tokens.slice(start)
  const name = executableBase(head[0] ?? '')
  if (READ_ONLY_SEGMENT_HEADS.has(name) || SHELL_HEADER_SEGMENTS.has(name)) return true
  if (SHELL_KEYWORD_PREFIXES.has(name) && depth < 4) {
    // 剥掉关键字后看剩下的命令；`do rm -rf .pilot` 剩下的就是一条写命令。
    return head.length === 1 || isReadOnlySegment(head.slice(1), depth + 1)
  }
  return isReadOnlyArgv(head)
}

/**
 * A shell line is read-only when every simple command in it is. Composition is
 * the normal shape of real inspection (`cd other-repo && git log`, `ls | head`),
 * so refusing to classify composited lines made every such read look like it
 * might rewrite files — which then hit the protected-path rule as a hard denial
 * with no approval prompt. Command substitution, quotes left open and anything
 * unparseable stay non-read-only.
 */
/**
 * Command substitution runs another command line. Refusing every line that
 * contains one turned ordinary reads (`printf '%s' "$(git show HEAD:x)"`,
 * `echo "now=$(date +%H:%M)"`) into hard denials of the protected-path rule,
 * because the whole line fell back to a text check. Unwrap it only when the
 * inner line is itself provably read-only; anything unparseable or writable
 * keeps the whole line non-read-only, exactly as before.
 */
export function unwrapReadOnlySubstitutions(command: string, depth = 0): string | null {
  if (!command.includes('$(') && !command.includes('`')) return command
  if (depth > 3) return null
  let output = ''
  let index = 0
  let inSingle = false
  while (index < command.length) {
    const char = command[index] ?? ''
    // 单引号内 bash 不解析任何替换：`grep -rn "['\"`]" src` 里的反引号只是字面
    // 字符，把它当成开的命令替换会让整条纯读 grep 变成强拒。
    if (inSingle) {
      output += char
      if (char === "'") inSingle = false
      index += 1
      continue
    }
    if (char === "'") {
      inSingle = true
      output += char
      index += 1
      continue
    }
    if (char === '`' || (char === '$' && command[index + 1] === '(')) {
      const backtick = char === '`'
      let cursor = index + (backtick ? 1 : 2)
      let open = 0
      let end = -1
      while (cursor < command.length) {
        const inner = command[cursor] ?? ''
        if (inner === '\\') {
          cursor += 2
          continue
        }
        if (backtick) {
          if (inner === '`') {
            end = cursor
            break
          }
        } else if (inner === '(') {
          open += 1
        } else if (inner === ')') {
          if (open === 0) {
            end = cursor
            break
          }
          open -= 1
        }
        cursor += 1
      }
      if (end < 0) return null
      const inner = unwrapReadOnlySubstitutions(
        command.slice(index + (backtick ? 1 : 2), end),
        depth + 1,
      )
      if (inner === null || !isReadOnlyShellText(inner)) return null
      output += ' '
      index = end + 1
      continue
    }
    output += char
    index += 1
  }
  return output
}

export function isReadOnlyShellText(command: string, depth = 0): boolean {
  const text = command.replace(HARMLESS_REDIRECT, ' ')
  const tokens = shellTokens(text)
  if (tokens) return isReadOnlyArgv(tokens, depth)
  const segments = splitCommandSegments(text)
  if (!segments || segments.length === 0) return false
  return segments.every((segment) => isReadOnlySegment(segment))
}

export function isReadOnlyShellCommand(command: string): boolean {
  const unwrapped = unwrapReadOnlySubstitutions(command)
  return unwrapped !== null && isReadOnlyShellText(unwrapped)
}

/** True for a sed script/address token, as opposed to a file path. */
export function isSedExpression(token: string): boolean {
  // s/foo/bar/, s|foo|bar|g, y/a/b/ — the delimiter must be punctuation,
  // otherwise a path such as secret/../../outside could be mistaken for a script.
  if (/^[sy][^A-Za-z0-9\s](?:.*)[^A-Za-z0-9\s][gpi0-9]*$/.test(token)) return true
  // Addresses such as 1d, 1,5p, /pattern/d
  if (/^[0-9,$]+[dps]$/.test(token)) return true
  if (/^\/[^/]*\/[dps]$/.test(token)) return true
  return false
}

/**
 * Validate sed invocations. The first non-option argument is a script, so a
 * token such as `w/tmp/out` must be rejected instead of being treated as a
 * relative file path. -f/--file and --expression= are rejected because they
 * hide an arbitrary script; only explicit, parseable expressions are allowed.
 */
export function sedArguments(
  tokens: string[],
  allowInPlace: boolean,
): { files: string[] } | null {
  let scriptSeen = false
  const files: string[] = []
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? ''
    if (token === '--') {
      files.push(...tokens.slice(index + 1))
      break
    }
    if (token.startsWith('-')) {
      if (/^(?:--in-place|--file)|^-[if]/.test(token)) {
        if (allowInPlace && /^(?:--in-place|-[i])/.test(token)) continue
        return null
      }
      if (token === '-e') {
        const script = tokens[index + 1]
        index += 1
        if (!script || !isSedExpression(script)) return null
        scriptSeen = true
        continue
      }
      if (token.startsWith('--expression=')) {
        const script = token.slice('--expression='.length)
        if (!isSedExpression(script)) return null
        scriptSeen = true
        continue
      }
      continue
    }
    if (!scriptSeen) {
      if (!isSedExpression(token)) return null
      scriptSeen = true
      continue
    }
    files.push(token)
  }
  return scriptSeen ? { files } : null
}
