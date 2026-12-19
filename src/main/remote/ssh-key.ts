/**
 * 控制端的 SSH 公钥：把本机 `~/.ssh/id_ed25519.pub` 授权到被控端后，
 * 系统终端里 `ssh user@host` 就能免密进被控端，不用每次手输密码。
 *
 * 与 `remote-ssh.ts` 的关系：那里走中继执行单条命令，不依赖 sshd；
 * 这里是给「打开 SSH 终端」那条路（系统 ssh 客户端直连）铺路。
 * 本机已经有 `~/.ssh/id_ed25519` 就用它（多数开发机都有），没有才生成一份，
 * 不覆盖用户已有的密钥。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const PILOT_SSH_KEY_NAME = 'id_ed25519'

export function defaultSshKeyPath(home: string = homedir()): string {
  return join(home, '.ssh', PILOT_SSH_KEY_NAME)
}

/** 读本机公钥；没有就现生成一把 ed25519（无口令）。返回整行公钥文本。 */
export function pilotSshPublicKey(
  home: string = homedir(),
  keyPath: string = defaultSshKeyPath(home),
): string {
  const pub = `${keyPath}.pub`
  if (!existsSync(pub)) {
    mkdirSync(dirname(keyPath), { recursive: true })
    if (existsSync(keyPath)) {
      // 已有私钥但丢了 .pub：从私钥派生公钥（无口令的密钥才能派生，失败就走下面重新生成）。
      try {
        const derived = execFileSync('ssh-keygen', ['-y', '-f', keyPath], { encoding: 'utf8' }).trim()
        if (derived) writeFileSync(pub, `${derived} pilot-agent\n`, 'utf8')
      } catch {
        // 派生失败（例如私钥带口令）：不覆盖用户已有私钥，交给调用方报错。
      }
    }
    if (!existsSync(pub)) {
      execFileSync(
        'ssh-keygen',
        ['-t', 'ed25519', '-N', '', '-C', 'pilot-agent', '-f', keyPath],
        { stdio: 'ignore' },
      )
    }
  }
  const key = readFileSync(pub, 'utf8').trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!key) throw new Error('读不到本机 SSH 公钥')
  return key
}

/** 看起来是不是一条合法的 OpenSSH 公钥行（被控端收到后还要再校验一次）。 */
export function looksLikeSshPublicKey(key: string): boolean {
  const text = (key ?? '').trim()
  if (!text || text.length > 2048 || /[\r\n]/.test(text)) return false
  const [type, body] = text.split(/\s+/)
  if (!type || !body) return false
  if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521)$/.test(type)) {
    return false
  }
  return /^[A-Za-z0-9+/]+={0,2}$/.test(body)
}
