/**
 * 专员任务板的位置：拖到哪儿、下次进来还在那儿。
 *
 * 为什么单独一个文件：位置这件事有两半——「拖动时夹在什么范围里」和「记住哪个
 * 位置」，两半都是纯计算，和 React 无关。放在组件里就只能靠肉眼看拖动效果，
 * 而位置写错（NaN、跑出可视区）恰恰是拖拽最典型的 bug，必须能直接喂数值断言。
 *
 * 存在 localStorage：位置是本机偏好，不进 store（那是业务数据），跟着窗口走一遍
 * 就够。没有记录 = `null`，此时位置交回样式表（右上角默认位），不是硬编码一份。
 */

/** 折叠状态与位置分开存：收起一次不该把位置也清掉。 */
export const BOARD_POS_KEY = 'pilot.specialist-board.pos'

/** 位移小于这个值算点击（切折叠），超过才算拖动：否则手一抖就再也展不开了。 */
export const DRAG_THRESHOLD = 4

/**
 * 拖动时与容器边缘留的空隙：照抄 `.specialist-board` 右缘让位用的 8px
 * （自定义滚动条宽度），不引入新的间距数值。
 */
export const DRAG_MARGIN = 8

/** 收起时也至少留出标题栏的高度：拖没了把手就没法拖回来。 */
export const MIN_VISIBLE_HEIGHT = 48

export interface BoardPos {
  left: number
  top: number
}

export interface BoardBounds {
  /** 定位父容器（chat-view）的可视宽高。 */
  width: number
  height: number
  /** 板子自身宽（收起时宽度由内容决定，所以每次现读）。 */
  boardWidth: number
}

/** 只依赖 getItem/setItem/removeItem：测试塞内存实现就能验证落盘与重开回显。 */
export interface BoardPosStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function boardPosStorage(): BoardPosStorage | null {
  try {
    return (globalThis as { localStorage?: BoardPosStorage }).localStorage ?? null
  } catch {
    return null
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 读回上次的位置。坏数据一律当「没拖过」：非法 JSON、缺字段、NaN 都应该退回
 * 样式表的默认位，而不是把板子放到 (NaN, NaN) 那种看不见的地方。
 */
export function readBoardPos(storage: BoardPosStorage | null = boardPosStorage()): BoardPos | null {
  if (!storage) return null
  let raw: unknown = null
  try {
    raw = JSON.parse(storage.getItem(BOARD_POS_KEY) ?? 'null')
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const { left, top } = raw as Partial<BoardPos>
  if (!isFiniteNumber(left) || !isFiniteNumber(top)) return null
  return { left, top }
}

/** 写位置；传 null 表示「忘掉」，下次回到默认位。写不进去只影响下次进来，不影响这一屏。 */
export function writeBoardPos(
  pos: BoardPos | null,
  storage: BoardPosStorage | null = boardPosStorage(),
): void {
  if (!storage) return
  try {
    if (!pos) {
      storage.removeItem(BOARD_POS_KEY)
      return
    }
    storage.setItem(
      BOARD_POS_KEY,
      JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }),
    )
  } catch {
    // 存储满了或隐私模式：只丢掉「记住位置」这一件事。
  }
}

function clamp(value: number, min: number, max: number): number {
  // max 可能小于 min（窗口比板子还窄），此时以 min 为准，不许出现反区间。
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * 把位置夹回容器内：左不越过 DRAG_MARGIN，右不越出容器，上不越出顶，下至少留
 * 标题栏高度。窗口缩小后旧位置可能落到视野外，拖动与 resize 都走这一条。
 */
export function clampBoardPos(pos: BoardPos, bounds: BoardBounds): BoardPos {
  return {
    left: clamp(pos.left, DRAG_MARGIN, bounds.width - bounds.boardWidth - DRAG_MARGIN),
    top: clamp(pos.top, 0, bounds.height - MIN_VISIBLE_HEIGHT),
  }
}

/** 位移是否已经到了「算拖动」的程度：没到就当点击，让折叠照常工作。 */
export function isDragGesture(dx: number, dy: number): boolean {
  return Math.abs(dx) >= DRAG_THRESHOLD || Math.abs(dy) >= DRAG_THRESHOLD
}
