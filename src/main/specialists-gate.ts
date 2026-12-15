/**
 * 专员（独立工作台会话与派单）的进程级门禁。
 *
 * 规则只有一条：产品化版暂时隐藏专员功能，开发版照常开放。判定在启动时做一次
 * 并注入这里（`index.ts` 调用 `setSpecialistsEnabled(processSpecialistsEnabled())`），
 * 之后整个进程生命周期内不变。
 *
 * 默认 `true`：`pilot serve`、单测与不经过 `index.ts` 的脚本没有注入这一步，
 * 保持专员可用；只有明确判定为产品版的进程（打包后的 `Pilot`）才关。
 */
let enabled = true;

/** 启动时注入一次；之后整个进程生命周期内不变。 */
export function setSpecialistsEnabled(value: boolean): void {
  enabled = value;
}

export function specialistsEnabled(): boolean {
  return enabled;
}
