import { app } from 'electron'
import {
  evolutionEnabledFor,
  productNameOf,
  resolveBuildChannel,
  specialistsEnabledFor,
  type BuildChannel,
} from '../shared/build-channel'

/**
 * Which build this process is: the product one that ships, or a local dev build.
 *
 * Computed from the running app rather than from a compile-time constant, so
 * the same `out/` payload can be packaged either way (see
 * `scripts/package-dev.mjs`). `PILOT_BUILD_CHANNEL` overrides it for tests and
 * for running the product identity straight from source.
 */
export function processBuildChannel(): BuildChannel {
  return resolveBuildChannel({
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    env: process.env,
  })
}

/**
 * Display name for this build: `Pilot` for the product, `Pilot Dev` for a dev
 * build. Used for the window title and the tray tooltip so two installed
 * copies are told apart at a glance.
 */
export function processProductName(): string {
  return productNameOf(processBuildChannel())
}

/**
 * 本进程是否开放自进化：只有开发版开放，产品化版整套关闭（见 `evolution-gate`）。
 */
export function processEvolutionEnabled(): boolean {
  return evolutionEnabledFor(processBuildChannel())
}

/**
 * 本进程是否开放专员功能：暂时只在开发版开放，产品化版隐藏入口与相关工具
 * （见 `specialists-gate`）。
 */
export function processSpecialistsEnabled(): boolean {
  return specialistsEnabledFor(processBuildChannel())
}
