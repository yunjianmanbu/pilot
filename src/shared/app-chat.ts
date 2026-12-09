/**
 * 「用 Pilot 改造这个应用」的开场白。
 *
 * 桌面端卡片上的 Pilot 按钮与手机端（`apps.chat` 由电脑端返回同一段文案）
 * 必须说同一件事：先读懂现状、先问需求、不要直接改文件。文案只留一份，
 * 否则两端会慢慢漂成两种说法，模型收到的指令也随之不同。
 */
export interface AppChatTarget {
  id: string
  name: string
  /** 应用类型：小程序（mini）或网页应用（web）；没声明 app.json 时传 null。 */
  type?: 'mini' | 'web' | null
  /** 应用自己的目录，同时作为这个会话的工作区。 */
  dir: string
}

function typeLabel(type: AppChatTarget['type']): string {
  if (type === 'web') return '网页应用'
  if (type === 'mini') return '小程序'
  return '应用'
}

export function appChatPrompt(target: AppChatTarget): string {
  const name = target.name.trim() || target.id
  const dir = target.dir.trim()
  return [
    `请帮我定制改造应用「${name}」（id ${target.id}，类型 ${typeLabel(target.type)}，目录 ${dir}）。`,
    '先读 app.json（网页应用还要读 web/index.html）与它声明的接口、数据结构，用几句话说明它现在做什么、数据存在哪里、电脑端和手机端分别看到什么。',
    '然后列出你想改的地方并问我要改造或升级哪些内容；先不要改文件，等我确认清单再动手。',
  ].join('')
}
