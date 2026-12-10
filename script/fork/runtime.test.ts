import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function home() {
  const directory = await mkdtemp(path.join(tmpdir(), "fork-runtime-"))
  directories.push(directory)
  return directory
}

async function run(command: string, args: string[], directory: string, runtime?: string) {
  const child = Bun.spawn(["/bin/sh", path.join(import.meta.dir, command), ...args], {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: directory,
      ...(runtime ? { OPENCODE_FORK_BUN: runtime } : {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

test("launcher finds a standard home Bun installation when Bun is absent from PATH", async () => {
  const directory = await home()
  await mkdir(path.join(directory, ".bun/bin"), { recursive: true })
  await symlink(process.execPath, path.join(directory, ".bun/bin/bun"))
  const result = await run("opencode-fork", ["--help"], directory)
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("opencode-fork — Rust TUI")
})

test("backend uses the selected absolute Bun runtime independently of PATH and HOME", async () => {
  const result = await run("server", ["--version"], await home(), process.execPath)
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("opencode vlocal")
})
