/**
 * Vitest configuration for the desktop test suite.
 *
 * Two knobs, both measured on a 16-core Windows machine where a full run used
 * to fail with a different "Test timed out in 5000ms" file on almost every
 * attempt:
 *
 * `maxWorkers: 8` — vitest defaults to one worker per core (16 here) and every
 * test file gets a fresh worker (~1.35s startup). Several cases do real work
 * instead of faking it: `sandbox.status` launches `wsl.exe` to probe bubblewrap,
 * `runShell` spawns a shell, the checkpoint watcher waits out a retry budget.
 * All of them pass alone (1.2–3.4s) but starve under 16-way parallel load and
 * cross the 5s default: companion-server, checkpoint-watch and workspace.runShell
 * were each observed failing this way. Halving the pool took the full run from
 * 52s/1 failed to 58s/0 failed, so the 6s is the price of a deterministic run.
 *
 * `testTimeout: 15_000` — a safety net, not the fix: it is 3x the slowest
 * observed single-file runtime and does not relax a single assertion. The
 * companion tests keep their own tighter waits (8s per WebSocket frame, 30s for
 * the sandbox probe), so a genuine hang still fails quickly and loudly.
 *
 * `include: tests` — the default glob picks up every test file under the
 * project root, and `tmp/` lives there too: a UI session started with a
 * relative `PILOT_USER_DATA_DIR=./tmp/<name>` leaves a user-data directory
 * holding a full copy of this tree, tests included. The default glob then runs
 * those stale copies against a different `src/` and reports failures nobody can
 * fix (50 of them, once). Every real suite lives in `tests/`, so pin the glob
 * there instead of making the copies special.
 */
export default {
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    // 应用跟人走（`~/.pilot/apps`）：每个测试文件从干净的 `~/.pilot` 开始，
    // 既不读用户真实的 16 个应用，也不会往里写。
    setupFiles: ['tests/setup-pilot-home.ts'],
    maxWorkers: 8,
    testTimeout: 15_000,
  },
}
