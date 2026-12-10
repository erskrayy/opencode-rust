import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { Schema } from "effect"
import { parse, type ParseError } from "jsonc-parser"
import { ConfigMigrateV1 } from "../src/v1/config/migrate"
import { ConfigProviderV1 } from "../src/v1/config/provider"

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const secretFields = new Set([
  "apikey",
  "authtoken",
  "token",
  "accesstoken",
  "refreshtoken",
  "clientsecret",
  "accesskeyid",
  "secretaccesskey",
  "sessiontoken",
  "credentials",
  "gatewayapikey",
  "privatekey",
  "key",
  "password",
  "passphrase",
])

export interface ImportedProvider {
  providerID: string
  config: ConfigProvider.Info
}

/** Import one explicitly selected provider without reading or changing source credentials. */
export async function importProviderConfig(
  file: string,
  id: string,
  secretDirectory: string,
  persist?: (result: ImportedProvider) => Promise<void>,
): Promise<ImportedProvider> {
  const written: string[] = []
  try {
    if (!/^[A-Za-z0-9._-]+$/u.test(id) || !path.isAbsolute(secretDirectory) || /[{}\r\n]/u.test(secretDirectory))
      throw new Error()
    const errors: ParseError[] = []
    const document: unknown = parse(await readFile(file, "utf8"), errors, { allowTrailingComma: true })
    if (errors.length || !object(document)) throw new Error()
    const modern = object(document.providers)
    const providers = modern ? document.providers : document.provider
    if (!object(providers) || !Object.hasOwn(providers, id) || !object(providers[id])) throw new Error()
    // Validate before creating files. Only this provider is cloned, migrated and sanitized.
    const selected = structuredClone(providers[id])
    const validated = modern
      ? Schema.decodeUnknownSync(ConfigProvider.Info)(selected)
      : ConfigMigrateV1.migrateProvider(id, Schema.decodeUnknownSync(ConfigProviderV1.Info)(selected))
    const config = structuredClone(validated)
    const pending: { target: string; value: string }[] = []
    const references = (value: string) =>
      value.replace(/\{(env|file):([^}]+)\}/gu, (_, type: string, name: string) => {
        if (type === "env") {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error()
          return `{env:${name}}`
        }
        const target = name.startsWith("~/")
          ? path.join(homedir(), name.slice(2))
          : path.resolve(path.dirname(file), name)
        if (/[{}\r\n]/u.test(target)) throw new Error()
        return `{file:${target}}`
      })
    const sanitize = (value: unknown, sensitive = false): unknown => {
      if (typeof value === "string") {
        if (!sensitive) return references(value)
        if (/^(?:Bearer\s+)?\{(?:env|file):[^}]+\}$/iu.test(value)) return references(value)
        // A file containing nested references would no longer interpolate them. Reject ambiguous mixed secrets.
        if (/\{(?:env|file):/u.test(value)) throw new Error()
        const target = path.join(secretDirectory, crypto.randomUUID())
        pending.push({ target, value })
        return `{file:${target}}`
      }
      if (Array.isArray(value)) return value.map((entry) => sanitize(entry, sensitive))
      if (!object(value)) return value
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, entry]) => entry !== undefined)
          .map(([key, entry]) => [
            key,
            sanitize(
              entry,
              sensitive || key.toLowerCase() === "headers" || secretFields.has(key.replace(/[_-]/gu, "").toLowerCase()),
            ),
          ]),
      )
    }
    const result = Schema.decodeUnknownSync(ConfigProvider.Info)(sanitize(config))
    if (pending.length) {
      await mkdir(secretDirectory, { recursive: true, mode: 0o700 })
      await chmod(secretDirectory, 0o700)
      for (const item of pending) {
        await writeFile(item.target, item.value, { mode: 0o600, flag: "wx" })
        written.push(item.target)
      }
    }
    const imported = { providerID: id, config: result }
    if (persist) await persist(imported)
    return imported
  } catch {
    await Promise.all(written.map((target) => unlink(target).catch(() => undefined)))
    // Do not expose parser excerpts, schema received values, paths or source secrets.
    throw new Error("Cannot import selected provider: check its configuration and credential directory")
  }
}
