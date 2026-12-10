import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test("CLI adds two protocols, lists profiles without secrets, and switches exact models offline", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fork-cli-"))
  directories.push(dir)
  const cli = path.join(import.meta.dir, "cli.ts")
  const run = async (...args: string[]) => {
    const process = Bun.spawn([Bun.which("bun")!, cli, ...args], {
      env: { ...globalThis.process.env, OPENCODE_FORK_CONFIG_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ])
    return { stdout, stderr, code }
  }
  for (const protocol of ["chat-completions", "responses"]) {
    const file = path.join(dir, `${protocol}.json`)
    await writeFile(
      file,
      JSON.stringify({
        id: protocol,
        name: protocol,
        protocol,
        baseUrl: "http://127.0.0.1:1234/proxy/v1",
        auth: { type: "bearer", secret: { type: "env", name: "FORK_TEST_KEY" } },
        models: [{ id: "org/exact-model", tools: true, images: false }],
      }),
    )
    expect(await run("profile", "add", "--file", file)).toMatchObject({ code: 0 })
  }
  expect(await run("profile", "use", "fork-profile-responses", "org/exact-model")).toMatchObject({ code: 0 })
  const profiles = await run("profile", "list")
  expect(profiles.code).toBe(0)
  expect(profiles.stdout).toContain("* fork-profile-responses")
  expect(profiles.stdout).not.toContain("FORK_TEST_KEY")
  const config = JSON.parse(await readFile(path.join(dir, "opencode-fork.json"), "utf8"))
  expect(config.providers["fork-profile-responses"].package).toBe("@opencode/ai/providers/openai-compatible/responses")
  expect(config.providers["fork-profile-chat-completions"].settings.baseURL).toBe("http://127.0.0.1:1234/proxy/v1")
  const launch = await run()
  expect(launch.code).toBe(1)
  expect(launch.stderr).toContain("referenced secret environment variable is missing")
  const metadata = await run("auth", "--help")
  expect(metadata.stderr).not.toContain("referenced secret environment variable is missing")
})

test("invalid profile never prints supplied credential-shaped fields", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fork-cli-"))
  directories.push(dir)
  const file = path.join(dir, "invalid.json")
  await writeFile(file, JSON.stringify({ apiKey: "DO_NOT_PRINT_CREDENTIAL" }))
  const process = Bun.spawn(
    [Bun.which("bun")!, path.join(import.meta.dir, "cli.ts"), "profile", "add", "--file", file],
    { env: { ...globalThis.process.env, OPENCODE_FORK_CONFIG_DIR: dir }, stdout: "pipe", stderr: "pipe" },
  )
  const [out, error, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  expect(code).toBe(1)
  expect(out + error).not.toContain("DO_NOT_PRINT_CREDENTIAL")
})
