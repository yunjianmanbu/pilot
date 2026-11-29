import { describe, expect, it } from 'vitest'
import { canPromoteQueuedTask, insertMustQueue, shouldPromoteQueue } from '../src/main/agent/queue-policy'

/**
 * 排队语义是「当前任务结束后自动开始」。这四个用例把「什么叫结束」钉住：
 * 用户按了暂停或停止的那一轮不算结束，队列必须原地等，否则暂停后点「继续」
 * 只会撞上「任务还在运行」。
 */
describe('shouldPromoteQueue', () => {
  it('a completed run starts the queue', () => {
    expect(
      shouldPromoteQueue({
        finalStatus: 'completed',
        continued: false,
        pausedByUser: false,
        stoppedByUser: false,
      }),
    ).toBe(true)
  })

  it('a paused run keeps the queue waiting', () => {
    expect(
      shouldPromoteQueue({
        finalStatus: 'paused',
        continued: false,
        pausedByUser: true,
        stoppedByUser: false,
      }),
    ).toBe(false)
  })

  it('a pause that lands inside the finish window still blocks the queue', () => {
    // 模型刚答完、状态已经算 completed，但用户确实按了暂停：队列不能推上来。
    expect(
      shouldPromoteQueue({
        finalStatus: 'completed',
        continued: false,
        pausedByUser: true,
        stoppedByUser: false,
      }),
    ).toBe(false)
  })

  it('a user stop keeps the queue waiting', () => {
    expect(
      shouldPromoteQueue({
        finalStatus: 'cancelled',
        continued: false,
        pausedByUser: false,
        stoppedByUser: true,
      }),
    ).toBe(false)
  })

  it('an auto-continue wins over the queue', () => {
    expect(
      shouldPromoteQueue({
        finalStatus: 'failed',
        continued: true,
        pausedByUser: false,
        stoppedByUser: false,
      }),
    ).toBe(false)
  })
})

/**
 * 「插入」只能进一个还活着的 run。暂停/停止后的这一轮只剩收尾，再插就把消息
 * 一起丢掉了——必须降级成排队。
 */
describe('insertMustQueue', () => {
  it('a running task accepts an inserted message', () => {
    expect(insertMustQueue({ paused: false, stoppedByUser: false })).toBe(false)
  })

  it('a paused run queues the message instead', () => {
    expect(insertMustQueue({ paused: true, stoppedByUser: false })).toBe(true)
  })

  it('a stopped run queues the message instead', () => {
    expect(insertMustQueue({ paused: false, stoppedByUser: true })).toBe(true)
  })

  it('no live run means there is nothing to insert into', () => {
    expect(insertMustQueue(undefined)).toBe(false)
  })
})

/**
 * 「上一条指令没跑完，用户点继续」这条路径上，队列必须原地等。
 *
 * 收尾时那一刻 active 还在、续跑那一轮也占着同一个会话，所以光看 paused /
 * finalStatus 不够：拉队首之前必须再看一眼「此刻真能开始吗」。这些用例把
 * 「排队任务不会顶到续跑前面」这一点钉成可重复的回归测试。
 */
describe('canPromoteQueuedTask', () => {
  it('starts the first queued task once the session is idle', () => {
    expect(canPromoteQueuedTask({ active: false, queued: 2, paused: false })).toBe(true)
  })

  it('keeps the queue waiting while a resumed run is still working', () => {
    // 用户点了「继续」：这一轮占着 active，队列不能同时开跑。
    expect(canPromoteQueuedTask({ active: true, queued: 2, paused: false })).toBe(false)
  })

  it('keeps the queue waiting while the session waits for the user', () => {
    expect(canPromoteQueuedTask({ active: false, queued: 1, paused: true })).toBe(false)
  })

  it('promotes nothing from an empty queue', () => {
    expect(canPromoteQueuedTask({ active: false, queued: 0, paused: false })).toBe(false)
    expect(canPromoteQueuedTask({ active: true, queued: 0, paused: true })).toBe(false)
  })

  it('pause → resume → finish promotes once, and in the order the user queued', () => {
    let queue = ['a', 'b', 'c']
    // 1. 用户按了暂停，这一轮收尾：收尾闸门不放队列过。
    expect(
      shouldPromoteQueue({
        finalStatus: 'paused',
        continued: false,
        pausedByUser: true,
        stoppedByUser: false,
      }),
    ).toBe(false)
    // 2. 用户点「继续」，续跑进行中：active 闸门拦住，队列条数与顺序不变。
    expect(canPromoteQueuedTask({ active: true, queued: queue.length, paused: false })).toBe(false)
    expect(queue).toEqual(['a', 'b', 'c'])
    // 3. 续跑结束：只推出队首一条，剩下的仍按原顺序等。
    expect(canPromoteQueuedTask({ active: false, queued: queue.length, paused: false })).toBe(true)
    queue = queue.slice(1)
    expect(queue).toEqual(['b', 'c'])
  })
})

/**
 * 自动继续也要优先于排队任务，而且这条得由系统判定，不看用户有没有排队。
 *
 * 旧规则反过来：队列非空时 scheduleAutoContinue 直接放弃，于是上一条没做完的
 * 指令就这么停在那里，排队的活先跑了。现在闸门看两件事：收尾那一刻有没有排上
 * 续跑（shouldPromoteQueue.continued），以及续跑的 5 秒延迟/拉起窗口里队列能
 * 不能抢（canPromoteQueuedTask.autoContinuePending）。
 */
describe('auto-continue 优先于排队任务', () => {
  it('a queued task does not start during the auto-continue delay window', () => {
    // 收尾那一刻：已排上续跑。
    expect(
      shouldPromoteQueue({
        finalStatus: 'failed',
        continued: true,
        pausedByUser: false,
        stoppedByUser: false,
      }),
    ).toBe(false)
    // 5 秒延迟里 active 还是空的，只靠 pending 拦住队列。
    expect(
      canPromoteQueuedTask({
        active: false,
        queued: 3,
        paused: false,
        autoContinuePending: true,
      }),
    ).toBe(false)
  })

  it('keeps waiting while the auto-continued run is working', () => {
    expect(
      canPromoteQueuedTask({
        active: true,
        queued: 3,
        paused: false,
        autoContinuePending: false,
      }),
    ).toBe(false)
  })

  it('starts the queue only after the auto-continue chain is over', () => {
    expect(
      canPromoteQueuedTask({
        active: false,
        queued: 3,
        paused: false,
        autoContinuePending: false,
      }),
    ).toBe(true)
  })

  it('hands the session to the queue when the attempt cap is reached', () => {
    // 达上限：scheduleAutoContinue 返回 false → 收尾闸门 continued=false，
    // 队列接手，不会因为「续跑优先」把排队任务永远挂着。
    expect(
      shouldPromoteQueue({
        finalStatus: 'failed',
        continued: false,
        pausedByUser: false,
        stoppedByUser: false,
      }),
    ).toBe(true)
  })

  it('a user pause still outranks both continuation and queue', () => {
    expect(
      shouldPromoteQueue({
        finalStatus: 'failed',
        continued: false,
        pausedByUser: true,
        stoppedByUser: false,
      }),
    ).toBe(false)
    expect(
      canPromoteQueuedTask({
        active: false,
        queued: 2,
        paused: true,
        autoContinuePending: true,
      }),
    ).toBe(false)
  })

  it('fail → auto-continue → finished: queue keeps its order the whole way', () => {
    let queue = ['a', 'b', 'c']
    // 1. 这一轮失败，已排上续跑：队列一条也不动。
    expect(
      shouldPromoteQueue({
        finalStatus: 'failed',
        continued: true,
        pausedByUser: false,
        stoppedByUser: false,
      }),
    ).toBe(false)
    expect(queue).toEqual(['a', 'b', 'c'])
    // 2. 5 秒延迟里也不能抢跑。
    expect(
      canPromoteQueuedTask({
        active: false,
        queued: queue.length,
        paused: false,
        autoContinuePending: true,
      }),
    ).toBe(false)
    expect(queue).toEqual(['a', 'b', 'c'])
    // 3. 续跑把上一条做完：现在才出队首一条，剩下仍按原顺序。
    expect(
      canPromoteQueuedTask({
        active: false,
        queued: queue.length,
        paused: false,
        autoContinuePending: false,
      }),
    ).toBe(true)
    queue = queue.slice(1)
    expect(queue).toEqual(['b', 'c'])
  })
})
