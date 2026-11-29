/**
 * 自进化功能的进程级闸门。
 *
 * 为什么不直接在调用点读 `processBuildChannel()`：`runner`、`diagnostics` 这些
 * 模块会被大量单元测试直接 import，而那两处都不该为了一个布尔值把 `electron`
 * 拉进测试环境。这里保存一个纯值，由 `index.ts` 在启动时按构建通道写入：
 * 产品化版 false（入口、通知、后台采样全部关闭），开发版 true。
 *
 * 默认 true：`pilot serve` 与测试沿用原有行为，只有明确判定为产品的进程才关。
 */
let enabled = true;

/** 启动时注入一次；之后整个进程生命周期内不变。 */
export function setEvolutionEnabled(value: boolean): void {
  enabled = value;
}

export function evolutionEnabled(): boolean {
  return enabled;
}

/**
 * 属于「进化」体系的通知主题。名单在 `shared/evolution`，渲染层与移动端看到的
 * 是同一份；这里只负责在广播口把它按门禁拦下。
 */
export {
  EVOLUTION_NOTICE_TOPICS,
  isEvolutionNoticeTopic,
} from "../shared/evolution";
