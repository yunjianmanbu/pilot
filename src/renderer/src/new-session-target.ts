/**
 * 「新建任务」该落到哪个工作区。
 *
 * 判定顺序必须与主进程 `Store.defaultWorkspacePath()` 保持一致，否则会出现
 * 「界面切到了 A，文件却写进了 B」这种对不上的情况：
 *
 *   1. 调用方明确给了路径（侧栏分组头的 ＋、选完文件夹之后）→ 就用它；
 *   2. 否则落到默认工作区，但只认「已登记、且不是任务子目录」的那一条：
 *      设置里留着一个已经被删掉的路径时，不能拿它去建会话；
 *   3. 默认工作区不可用时退回当前打开的工作区，老用户不会突然被告知「没有工作区」；
 *   4. 都没有才返回 null，由调用方弹选文件夹。
 *
 * 为什么第 2 步优先于第 3 步：设置页对用户承诺的就是「点新建任务，文件落在默认
 * 工作区里」。如果这里退回「当前打开的工作区」，用户打开别的目录处理文件之后，
 * 下一次新建任务就会静默地落在那个目录里，和承诺相反。
 */

/** 与侧栏、知识面板里的路径比较保持同一口径：忽略分隔符差异、尾斜杠与大小写。 */
function pathKey(path: string): string {
  return path
    .trim()
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export interface NewSessionTargetInput {
  /** 调用方明确要求的路径；空串视为「没要求」。 */
  requested?: string | null;
  /** 设置里的默认工作区位置（`SettingsView.defaultWorkspacePath`）。 */
  defaultWorkspacePath?: string | null;
  /** 已登记的工作区列表，用来确认默认工作区仍然有效。 */
  workspaces: ReadonlyArray<{ path: string; parentPath?: string }>;
  /** 当前界面上打开的工作区。 */
  activeWorkspace?: string | null;
}

export function resolveNewSessionTarget(input: NewSessionTargetInput): string | null {
  const requested = input.requested?.trim();
  if (requested) return requested;

  const configured = input.defaultWorkspacePath?.trim();
  if (configured) {
    const key = pathKey(configured);
    // 带 parentPath 的是「每个任务一个文件夹」建出来的任务目录，不是用户的
    // 默认工作区；把它当落点会把下一个任务建进上一个任务目录里。
    const match = input.workspaces.find(
      (workspace) => !workspace.parentPath && pathKey(workspace.path) === key,
    );
    if (match) return match.path;
  }

  const active = input.activeWorkspace?.trim();
  return active || null;
}
