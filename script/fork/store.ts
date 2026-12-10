import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

type Provider = Record<string, unknown> & { name?: string; models?: Record<string, unknown> }
type Config = Record<string, unknown> & { providers?: Record<string, Provider>; model?: string }

async function read(directory: string): Promise<Config> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, "opencode-fork.json"), "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error()
    const config = parsed as Config
    if (
      config.providers !== undefined &&
      (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers))
    )
      throw new Error()
    return config
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new Error("Cannot read fork configuration; the existing file was preserved")
  }
}

async function write(directory: string, config: Config) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, "opencode-fork.json")
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function save(directory: string, providerID: string, provider: Provider) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(providerID)) throw new Error("Invalid provider ID")
  const config = await read(directory)
  await write(directory, { ...config, providers: { ...config.providers, [providerID]: provider } })
}

export async function activate(directory: string, providerID: string, model: string) {
  const config = await read(directory)
  if (!Object.hasOwn(config.providers ?? {}, providerID)) throw new Error("Profile is not configured")
  const models = config.providers?.[providerID]?.models
  if (!models || !Object.hasOwn(models, model)) throw new Error("Model is not configured in this profile")
  await write(directory, { ...config, model: `${providerID}/${model}` })
}

export async function list(directory: string) {
  const config = await read(directory)
  return Object.entries(config.providers ?? {}).map(([id, provider]) => ({
    id,
    name: typeof provider.name === "string" ? provider.name : id,
    models: Object.keys(provider.models ?? {}),
    active: typeof config.model === "string" && config.model.startsWith(`${id}/`),
  }))
}
