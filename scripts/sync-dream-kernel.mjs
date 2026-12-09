#!/usr/bin/env node
/**
 * 内核改动后把 pilot 的智能体内核同步到 dream（单向，正本永远是 pilot）。
 *
 * 用法（仓库根目录或任意目录都能跑，路径按脚本自身位置推导）：
 *   node pilot/scripts/sync-dream-kernel.mjs              # 同步：把漂移的内核文件写进 dream
 *   node pilot/scripts/sync-dream-kernel.mjs --check      # 只读体检，不写文件
 *   node pilot/scripts/sync-dream-kernel.mjs --json       # 机读报告
 *   node pilot/scripts/sync-dream-kernel.mjs --only=desktop
 *   node pilot/scripts/sync-dream-kernel.mjs --root=<dir> # 测试用：换一个工作区根
 *
 * 这是一个薄包装，不是第二份同步实现：文件清单、品牌替换、定位覆盖、覆盖前备份
 * 全部在 dream/scripts/sync-heartbeat.mjs，规则在 dream/sync/heartbeat.config.mjs。
 * 本脚本只做三件事——找到那份副本、把参数与退出码透传、在没有 dream 副本时明确跳过，
 * 让 pilot 单独检出（拆仓、别人的机器）跑构建不会因为缺 dream 而失败。
 *
 * 退出码：0 已同步 / 无漂移 / 无 dream 副本（跳过）；1 体检发现漂移；2 参数或运行错误。
 * 环境变量 PILOT_SKIP_DREAM_SYNC=1 时直接跳过（CI、或只想看构建结果时用）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** pilot/scripts → pilot → 工作区根。 */
const WORKSPACE_ROOT = path.resolve(HERE, '..', '..');

function parseArgs(argv) {
  const opts = { check: false, root: null, forward: [] };
  for (const arg of argv) {
    if (arg === '--check' || arg === '--no-apply') opts.check = true;
    else if (arg.startsWith('--root=')) opts.root = arg.slice('--root='.length);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    // --json / --only= / --all / --source= 原样交给 sync-heartbeat.mjs
    else opts.forward.push(arg);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*?/, '').trim());
    return 0;
  }

  if (process.env.PILOT_SKIP_DREAM_SYNC === '1') {
    console.log('[dream-sync] PILOT_SKIP_DREAM_SYNC=1，跳过内核同步。');
    return 0;
  }

  const workspaceRoot = opts.root ? path.resolve(opts.root) : WORKSPACE_ROOT;
  const heartbeat = path.join(workspaceRoot, 'dream', 'scripts', 'sync-heartbeat.mjs');
  if (!fs.existsSync(heartbeat)) {
    // 没有 dream 副本不是错误：拆仓后的 pilot、别人的机器、CI 都长这样。
    console.log(`[dream-sync] 未找到 ${path.join('dream', 'scripts', 'sync-heartbeat.mjs')}，跳过内核同步。`);
    return 0;
  }

  const args = [heartbeat, ...opts.forward];
  if (!opts.check) args.push('--apply');
  const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (res.error) {
    console.error(`[dream-sync] 无法执行 sync-heartbeat.mjs：${res.error.message}`);
    return 2;
  }
  return res.status ?? 2;
}

process.exit(main());
