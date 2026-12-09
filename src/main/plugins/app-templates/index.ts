import type { PluginTemplate } from '../templates'
import { attendanceTemplate } from './attendance'
import { bookingTemplate } from './booking'
import { checkinTemplate } from './checkin'
import { checklistTemplate } from './checklist'
import { debtTemplate } from './debt'
import { directoryTemplate } from './directory'
import { expenseTemplate } from './expense'
import { expiryTemplate } from './expiry'
import { followupTemplate } from './followup'
import { lendTemplate } from './lend'
import { meterTemplate } from './meter'
import { queueTemplate } from './queue'
import { shiftTemplate } from './shift'
import { stockTemplate } from './stock'
import { ticketTemplate } from './ticket'
import { visitorTemplate } from './visitor'

/**
 * 应用（kind=app）标准模板集。
 *
 * 每一个都是**能直接干活**的完整应用，不是「示例代码」：有 app.json、有落盘、
 * 有幂等与去重，生成后勾选启用就能在手机和内置浏览器里用。用户按自己的场景挑
 * 一套，再让 Agent 在它上面改，比从空文件开始快得多。
 *
 * 为什么分散在四个文件里：每套的协议说明与「为什么这么写」都要写在代码旁边，
 * 堆在一个文件里就只剩骨架看不懂取舍。
 *
 * 新增一套模板时三处要一起改：
 * 1. 这里 import 并加进 `APP_TEMPLATES`；
 * 2. `src/shared/types.ts` 的 `PluginTemplateId` 联合类型；
 * 3. `tests/app-templates.test.ts` 的模板清单（它会逐套生成并真跑一遍）。
 */
export const APP_TEMPLATES: PluginTemplate[] = [
  directoryTemplate,
  checklistTemplate,
  stockTemplate,
  checkinTemplate,
  bookingTemplate,
  lendTemplate,
  followupTemplate,
  expenseTemplate,
  shiftTemplate,
  ticketTemplate,
  expiryTemplate,
  debtTemplate,
  visitorTemplate,
  meterTemplate,
  queueTemplate,
  attendanceTemplate,
]
