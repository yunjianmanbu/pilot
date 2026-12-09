/**
 * 临时 dev 实例的自退开关。
 *
 * 起因：做界面验证时会 `electron-vite dev` 拉起一份临时客户端，验证完常常忘了关，
 * 后台就留一串 electron 进程占着 CDP 端口和 userDataDir（`pilot/scripts/dev-instances.mjs`
 * 负责盘点与清理）。更彻底的做法是让这一份实例自己到点退出。
 *
 * 只在**未打包**且显式设置 `PILOT_DEV_EXIT_MINUTES` 时生效，默认行为完全不变：
 * 用户自己在 dev 里长时间工作时不会被意外关掉。
 */
export const DEV_EXIT_MINUTES_ENV = "PILOT_DEV_EXIT_MINUTES";

/** 上限一天，防手误把分钟当秒写成天文数字。 */
export const MAX_DEV_EXIT_MINUTES = 24 * 60;

export interface DevExitGuardOptions {
  isPackaged: boolean;
  env: Record<string, string | undefined>;
  quit: () => void;
  /** 注册成功时回调一次，调用方用来写启动日志。 */
  onScheduled?: (minutes: number) => void;
  /** 测试注入，默认用全局 setTimeout。 */
  setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  /** 测试注入，默认用全局 clearTimeout。 */
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface DevExitGuard {
  minutes: number;
  cancel: () => void;
}

export function registerDevExitGuard(options: DevExitGuardOptions): DevExitGuard | null {
  if (options.isPackaged) return null;
  const raw = options.env[DEV_EXIT_MINUTES_ENV]?.trim();
  if (!raw) return null;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const capped = Math.min(minutes, MAX_DEV_EXIT_MINUTES) as number;
  const schedule = options.setTimeoutFn ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const unschedule = options.clearTimeoutFn ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  const timer = schedule(() => options.quit(), Math.round(capped * 60_000));
  options.onScheduled?.(capped);
  return { minutes: capped, cancel: () => unschedule(timer) };
}
