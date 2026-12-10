import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { activate, list, save } from "./store"

const directories: string[] = []
async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "fork-profiles-"))
  directories.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test("imported upstream IDs may contain dots", async () => {
  const dir = await directory()
  await save(dir, "my.provider", { models: { exact: {} } })
  await activate(dir, "my.provider", "exact")
  expect((await list(dir))[0]).toMatchObject({ id: "my.provider", active: true })
})

test("saving profiles preserves other settings and does not activate a new model silently", async () => {
  const dir = await directory()
  await writeFile(path.join(dir, "opencode-fork.json"), JSON.stringify({ model: "existing/one", permissions: {} }))
  await save(dir, "fork-profile-a", { name: "A", models: { exact: {} } })
  await save(dir, "fork-profile-b", { name: "B", models: { other: {} } })
  const config = JSON.parse(await readFile(path.join(dir, "opencode-fork.json"), "utf8"))
  expect(config.model).toBe("existing/one")
  expect(config.permissions).toEqual({})
  expect((await list(dir)).map((item) => item.id)).toEqual(["fork-profile-a", "fork-profile-b"])
  if (process.platform !== "win32") expect((await stat(path.join(dir, "opencode-fork.json"))).mode & 0o777).toBe(0o600)
})

test("activation validates model membership and keeps exact model IDs containing slashes", async () => {
  const dir = await directory()
  await save(dir, "fork-profile-a", { models: { "org/model": {} } })
  await expect(activate(dir, "fork-profile-a", "missing")).rejects.toThrow("Model is not configured")
  await activate(dir, "fork-profile-a", "org/model")
  expect((await list(dir))[0]).toMatchObject({ active: true, models: ["org/model"] })
  const config = JSON.parse(await readFile(path.join(dir, "opencode-fork.json"), "utf8"))
  expect(config.model).toBe("fork-profile-a/org/model")
})

test("invalid config is not overwritten and listed profiles never expose credentials", async () => {
  const dir = await directory()
  await save(dir, "fork-profile-a", {
    name: "A",
    headers: { authorization: "Bearer DO_NOT_DISPLAY" },
    models: { exact: {} },
  })
  expect(JSON.stringify(await list(dir))).not.toContain("DO_NOT_DISPLAY")
  const file = path.join(dir, "opencode-fork.json")
  await writeFile(file, "{broken")
  await expect(save(dir, "fork-profile-b", { models: {} })).rejects.toThrow("Cannot read fork configuration")
  expect(await readFile(file, "utf8")).toBe("{broken")
})
