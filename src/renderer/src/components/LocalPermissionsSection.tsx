import type {
  LocalPermissionId,
  LocalPermissionItem,
  LocalPermissionStatus,
} from '../../../shared/types'
import { t } from '../i18n'

interface PermissionCopy {
  title: string
  /** 不开启这项权限会失去什么能力。 */
  impact: string
  /** 「去开启」按钮文案。 */
  action: string
}

function permissionCopy(id: LocalPermissionId): PermissionCopy {
  switch (id) {
    case 'ssh':
      return {
        title: t('SSH 服务（远程登录）'),
        impact: t(
          '不开启时，另一台 Pilot 的「打开 SSH 终端」和 remote_ssh 的 SSH 直连隧道用不了（remote_ssh 仍可回落中继执行命令）。',
        ),
        action: t('打开 SSH 设置'),
      }
    case 'screen-recording':
      return {
        title: t('屏幕录制'),
        impact: t('不授权时，截图、列出窗口和抓帧得到的画面会缺失或全黑。'),
        action: t('打开屏幕录制设置'),
      }
    case 'automation':
      return {
        title: t('自动化（控制「终端」）'),
        impact: t('不授权时，在这台电脑上点「打开 SSH 终端」无法让「终端」应用新开标签执行 ssh。'),
        action: t('打开自动化设置'),
      }
    case 'notifications':
      return {
        title: t('系统通知'),
        impact: t('不开启时，任务完成、定时任务到点和审批请求的系统通知不会弹出。'),
        action: t('打开通知设置'),
      }
    case 'local-network':
      return {
        title: t('本地网络与防火墙'),
        impact: t('不放行时，手机或另一台 Pilot 不能在同一局域网直接连上这台电脑，只能走中继。'),
        action: t('打开网络放行设置'),
      }
    case 'full-disk-access':
      return {
        title: t('完全磁盘访问（文稿、桌面、下载）'),
        impact: t(
          '不授权时，Pilot 在「文稿」「桌面」「下载」里读写工作区文件、执行命令、导出和保存检查点会被系统拦下或反复弹窗（默认工作区就在「文稿 / Pilot」）。',
        ),
        action: t('打开完全磁盘访问设置'),
      }
    case 'login-item':
      return {
        title: t('开机自启（登录项）'),
        impact: t(
          '不开启时，电脑重启后 Pilot 不会自动启动，定时任务、设备互联和远程控制要等手动打开 Pilot 后才恢复。',
        ),
        action: t('打开启动项设置'),
      }
    case 'session-proxy':
      return {
        title: t('登录窗口会话代理（锁屏抓屏与解锁）'),
        impact: t(
          '没安装时，这台 mac 锁屏或停在登录窗口时抓不到画面、也送不进解锁密码；安装时要输入一次这台 mac 的管理员密码（代理跟着 Pilot 一起跑，不另装别的程序）。',
        ),
        action: t('安装会话代理'),
      }
  }
}

function statusLabel(status: LocalPermissionStatus): string {
  if (status === 'ready') return t('已就绪')
  if (status === 'missing') return t('未开启')
  return t('需确认')
}

export interface LocalPermissionsSectionProps {
  items: LocalPermissionItem[]
  /** 正在打开设置页的那一项；请求期间该行按钮禁用。 */
  busyId?: LocalPermissionId | null
  /** 上一步操作的提示：已打开设置页，或打不开时的原因与替代命令。 */
  notice?: string
  onOpen: (id: LocalPermissionId) => void
}

/**
 * 「手机连接」弹窗里的本机权限与授权区块。
 *
 * 每一行写明这项权限没开时会影响 Pilot 的什么能力，并给一颗「去开启」按钮，
 * 把本机系统设置页直接带到对应开关；真正拨开关仍由这台电脑前的人完成。
 */
export function LocalPermissionsSection({
  items,
  busyId = null,
  notice = '',
  onOpen,
}: LocalPermissionsSectionProps) {
  if (items.length === 0) return null
  return (
    <section className="companion-section" data-local-permissions="1">
      <div className="companion-section-head">
        <div>
          <h3>{t('本机权限与授权')}</h3>
          <p>
            {t(
              '下面是这台电脑上 Pilot 依赖、需要你在系统设置里亲自开启的权限。不开启只影响对应能力，其余功能照常可用。',
            )}
          </p>
        </div>
      </div>
      <div className="companion-devices">
        {items.map((item) => {
          const copy = permissionCopy(item.id)
          const warn = item.status !== 'ready'
          return (
            <div className="companion-device" key={item.id} data-permission-id={item.id}>
              <div className="companion-device-body">
                <strong>{copy.title}</strong>
                <span className={warn ? 'is-warn' : undefined}>{statusLabel(item.status)}</span>
                <span>{copy.impact}</span>
                {item.hint ? <span className="companion-root-path">{item.hint}</span> : null}
              </div>
              {item.canOpen ? (
                <button
                  type="button"
                  className="button ghost small"
                  disabled={busyId === item.id}
                  onClick={() => onOpen(item.id)}
                >
                  {busyId === item.id ? <i className="spinner small" /> : null}
                  {copy.action}
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
      {notice ? <div className="companion-error">{notice}</div> : null}
    </section>
  )
}
