import { access, cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

export interface SelfSourceOptions {
  /** True when running from an installed build instead of the source tree. */
  packaged: boolean
  /** Directory that contains the running app: the client dir in dev. */
  appPath: string
  /** Electron's resources directory; holds the embedded source when packaged. */
  resourcesPath: string
  /** Electron userData directory; writable and outside the install location. */
  userDataPath: string
  /**
   * Pristine tree to seed the userData copy from when the bundle carries no
   * source (product builds sync the official repository instead of shipping it).
   */
  seedFrom?: string
}

export interface SelfSourceResult {
  /** Workspace root that the renderer should open. */
  path: string
  /** True when the embedded source was copied into userData by this call. */
  copied: boolean
  /** True when the returned path is a userData copy instead of the live repo. */
  packaged: boolean
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Source root inside the app bundle, or the live client directory in dev. */
export function selfSourceRoot(options: Pick<SelfSourceOptions, 'packaged' | 'appPath' | 'resourcesPath'>): string {
  return options.packaged ? join(options.resourcesPath, 'source') : options.appPath
}

/** Both markers must exist: a product install ships only a README under resources/source. */
export async function isUsableSource(root: string): Promise<boolean> {
  return (await exists(join(root, 'package.json'))) && (await exists(join(root, 'src')))
}

/**
 * Resolve a workspace that contains Pilot's own desktop source.
 *
 * Development runs use the live repository so edits are picked up by the next
 * build. Development installers carry a read-only copy under resources/source;
 * the first call copies it to userData so the agent can edit it without touching
 * Program Files (and so the copy survives reinstalls).
 *
 * Product builds ship no source at all: `resources/source` holds only a README.
 * There the copy the user syncs from the official repository (`seedFrom`) or an
 * existing `self-src` created by an earlier sync is the editable tree.
 */
export async function prepareSelfSource(options: SelfSourceOptions): Promise<SelfSourceResult> {
  const root = selfSourceRoot(options)
  const target = join(options.userDataPath, 'self-src')
  if (options.packaged && !(await isUsableSource(root))) {
    if (await isUsableSource(target)) return { path: target, copied: false, packaged: true }
    if (options.seedFrom && (await isUsableSource(options.seedFrom))) {
      await mkdir(options.userDataPath, { recursive: true })
      await cp(options.seedFrom, target, { recursive: true, force: true })
      return { path: target, copied: true, packaged: true }
    }
    throw new Error(
      '这个安装包不内置源码（产品化版只带编译产物）。请先在「自身源码」里同步官方源码或指定本地源码目录，再打开源码工作区。',
    )
  }
  if (!options.packaged) {
    if (!(await isUsableSource(root))) {
      throw new Error('找不到当前源码目录，无法打开自身源码工作区。')
    }
    return { path: root, copied: false, packaged: false }
  }

  if (await exists(join(target, 'package.json'))) {
    return { path: target, copied: false, packaged: true }
  }
  await mkdir(options.userDataPath, { recursive: true })
  await cp(root, target, { recursive: true, force: true })
  return { path: target, copied: true, packaged: true }
}
