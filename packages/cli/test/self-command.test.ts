import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { selfCommand } from "../src/util/process"

function command(flags: string[]) {
  const original = process.execArgv
  process.execArgv = flags
  try {
    return selfCommand().slice(1, -1)
  } finally {
    process.execArgv = original
  }
}

test("Bun child keeps explicit preload modules without forwarding evaluated code", () => {
  expect(command(["--preload", "/fork/preload.js", "-e", "throw new Error()", "--inspect"])).toEqual([
    "--preload",
    "/fork/preload.js",
  ])
  expect(command(["--preload=/fork/one.js", "--preload", "/fork/two.js"])).toEqual([
    "--preload=/fork/one.js",
    "--preload",
    "/fork/two.js",
  ])
})

test("Bun child omits incomplete preload options", () => {
  expect(command(["--preload=", "--preload", "--inspect", "--preload"])).toEqual([])
})

test("Bun source child executes its parent's preload", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fork-self-command-"))
  try {
    const preload = path.join(directory, "preload.js")
    const entrypoint = path.join(directory, "parent.ts")
    fs.writeFileSync(preload, 'globalThis.forkPreloaded = "ready"')
    fs.writeFileSync(
      entrypoint,
      `import { selfCommand } from ${JSON.stringify(path.join(import.meta.dir, "../src/util/process.ts"))}
       if (process.argv[2] === "child") process.stdout.write(globalThis.forkPreloaded ?? "missing")
       else {
         const child = Bun.spawnSync([...selfCommand(), "child"])
         process.stdout.write(child.stdout)
         process.stderr.write(child.stderr)
         process.exit(child.exitCode)
       }`,
    )
    const result = Bun.spawnSync([process.execPath, "--preload", preload, entrypoint])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(result.stdout.toString()).toBe("ready")
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
