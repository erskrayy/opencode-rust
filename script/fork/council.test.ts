import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { handleCouncil } from "./council"
import { save } from "./store"

const directories: string[] = []
const output: string[] = []
const log = spyOn(console, "log").mockImplementation((...values) => output.push(values.join(" ")))
afterAll(() => log.mockRestore())
afterEach(async () => {
  output.length = 0
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "fork-council-"))
  directories.push(directory)
  await save(directory, "provider.one", {
    headers: { authorization: "Bearer {env:COUNCIL_UNUSED_REFERENCE}" },
    models: { "org/model-a": {}, "org/model-b": {} },
  })
  return directory
}

function config() {
  return {
    version: 1,
    participants: [
      { name: "Первый", providerID: "provider.one", modelID: "org/model-a" },
      { name: "Второй", providerID: "provider.one", modelID: "org/model-b" },
    ],
    synthesizer: 1,
    rounds: 1,
    maxTurns: 5,
  }
}

async function setupFile(directory: string, value: unknown) {
  const file = path.join(directory, "input.json")
  await writeFile(file, JSON.stringify(value))
  await handleCouncil(["setup", "--file", file], directory)
}

test("setup and show persist only model references without resolving credentials or contacting a model", async () => {
  const directory = await fixture()
  const original = await readFile(path.join(directory, "opencode-fork.json"), "utf8")
  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => {
        throw new Error("unexpected network")
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  )
  try {
    await setupFile(directory, config())
    await handleCouncil(["show"], directory)
    expect(network).not.toHaveBeenCalled()
  } finally {
    network.mockRestore()
  }
  const saved = await readFile(path.join(directory, "council.json"), "utf8")
  expect(JSON.parse(saved)).toEqual(config())
  expect(saved).not.toContain("COUNCIL_UNUSED_REFERENCE")
  expect(output.join("\n")).not.toContain("COUNCIL_UNUSED_REFERENCE")
  expect(output.join("\n")).toContain("Максимум логических ходов: 5")
  expect(output.join("\n")).toContain("не лимит HTTP-запросов")
  expect(output.join("\n")).toContain("org/model-a")
  expect(await readFile(path.join(directory, "opencode-fork.json"), "utf8")).toBe(original)
  if (process.platform !== "win32") {
    expect((await stat(path.join(directory, "council.json"))).mode & 0o777).toBe(0o600)
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
  }
  expect((await readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

test("unknown and duplicate model references cannot overwrite the existing council", async () => {
  const directory = await fixture()
  await setupFile(directory, config())
  const file = path.join(directory, "council.json")
  const original = await readFile(file, "utf8")
  const unknown = config()
  unknown.participants[0]!.modelID = "missing"
  await expect(setupFile(directory, unknown)).rejects.toThrow("Модель участника не найдена")
  const duplicate = config()
  duplicate.participants[1]!.modelID = duplicate.participants[0]!.modelID
  await expect(setupFile(directory, duplicate)).rejects.toThrow("Некорректный совет")
  expect(await readFile(file, "utf8")).toBe(original)
})

test("strict council validation rejects connection settings and invalid logical budgets", async () => {
  const directory = await fixture()
  for (const value of [
    { ...config(), baseUrl: "http://127.0.0.1:1234" },
    { ...config(), auth: { type: "none" } },
    { ...config(), synthesizer: 2 },
    { ...config(), rounds: 3 },
    { ...config(), maxTurns: 1 },
    { ...config(), maxTurns: 17 },
  ])
    await expect(setupFile(directory, value)).rejects.toThrow("Некорректный совет")
  expect(await Bun.file(path.join(directory, "council.json")).exists()).toBe(false)
})

test("malformed files and missing models yield safe errors and never echo raw input", async () => {
  const directory = await fixture()
  const file = path.join(directory, "council.json")
  await writeFile(file, "{BROKEN_CONFIGURATION_CONTENT")
  await expect(handleCouncil(["show"], directory)).rejects.toThrow("файл повреждён")
  expect(await readFile(file, "utf8")).toBe("{BROKEN_CONFIGURATION_CONTENT")
  await writeFile(path.join(directory, "input.json"), "{BROKEN_INPUT_CONTENT")
  await expect(handleCouncil(["setup", "--file", path.join(directory, "input.json")], directory)).rejects.toThrow(
    "Не удалось прочитать JSON",
  )
  expect(output.join("\n")).not.toContain("BROKEN_")
})

test("wizard requires two distinct configured models before setup and rejects unsupported commands", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "fork-council-empty-"))
  directories.push(directory)
  await expect(handleCouncil(["setup"], directory)).rejects.toThrow("минимум две различные модели")
  await save(directory, "single", { models: { exact: {} } })
  await expect(handleCouncil(["setup"], directory)).rejects.toThrow("минимум две различные модели")
  await expect(handleCouncil(["run", "task"], directory)).rejects.toThrow("Обсуждение запускается")
})
