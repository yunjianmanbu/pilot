# Issue：批量任务里一个失败全批作废，并发上限也没生效

src/batch.js 的 runBatch 现在按 limit 切片后每片 Promise.all，任意一个 job 抛错整个批次就 reject，
已成功的任务结果全部丢失；而且切片是「等整片跑完再跑下一片」，长尾任务会拖住后面的批次。

要求：

1. 单个 job 抛错不得中断其他 job：返回值 { results, errors } 中 results 与 jobs 等长，
   成功的槽位是返回值，失败或未执行的槽位是 undefined。
2. errors 是 [{ index, message }]，按 index 升序；message 取 error.message（非 Error 用 String(error)）。
3. 必须真正流水线并发：任一时刻正在执行的 job 数量不超过 limit，任务数多于 limit 时不得退化成串行。
4. limit 不是正数（0、负数、NaN）时抛 RangeError；limit 大于 jobs.length 时正常执行。
5. results 顺序必须与 jobs 顺序一致，与完成先后无关。
6. 不许修改 test/ 下的可见测试，不许引入依赖；原有可见测试必须继续通过。

验收由隐藏测试判定。

---

Powered by Pilot
