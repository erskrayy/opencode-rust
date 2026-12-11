#!/usr/bin/env bun
import { createInterface } from "node:readline/promises"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { compileProfile, validateProfile, type Profile, type SecretRef } from "../../packages/core/src/config/profiles"
import { activate, list, save } from "./store"
import { CouncilUsageError, handleCouncil } from "./council"

class UsageError extends Error {}

const root = path.resolve(import.meta.dir, "../..")
const directory =
  process.env.OPENCODE_FORK_CONFIG_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode-rust-fork")
const help = `opencode-fork — Rust TUI with an isolated OpenCode backend

  opencode-fork [directory]               Start the Rust TUI
  opencode-fork profile add               Interactive API profile wizard
  opencode-fork profile add --file FILE   Add a reference-only profile JSON
  opencode-fork profile list              List profiles and exact model IDs
  opencode-fork profile use ID MODEL      Select a model for the next launch
  opencode-fork profile import FILE ID    Import only one provider, preserving its adapter
  opencode-fork council setup            Choose models for a discussion team
  opencode-fork council show             Show the team and logical turn limit
  opencode-fork --help                    Show this help

In a session, use /models to switch models between turns, /connect for native logins.
Use /council TASK to discuss, then /council execute to implement the final plan.
Adding a profile makes no network requests. API keys are referenced by env/file, never CLI arguments.
`

async function wizard(): Promise<Profile> {
  if (!process.stdin.isTTY) throw new UsageError("Interactive input requires a terminal; use profile add --file FILE")
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const ask = async (label: string, fallback = "") =>
      (await input.question(`${label}${fallback ? ` [${fallback}]` : ""}: `)).trim() || fallback
    const id = await ask("Profile ID (lowercase letters, digits, hyphens)")
    const name = await ask("Profile name", id)
    const protocol = await ask("Protocol: chat-completions or responses", "chat-completions")
    const baseUrl = await ask("Base URL (not the full method URL)")
    const authType = await ask("Authentication: bearer, header, none", "bearer")
    const secret = async (): Promise<SecretRef> => {
      const type = await ask("Secret reference: env or file", "env")
      if (type === "env") return { type, name: await ask("Environment variable NAME (not its value)") }
      if (type === "file") return { type, path: await ask("Absolute secret file path") }
      throw new UsageError("Secret reference must be env or file")
    }
    const auth =
      authType === "none"
        ? { type: "none" }
        : authType === "header"
          ? { type: "header", name: await ask("Documented authentication header name"), secret: await secret() }
          : authType === "bearer"
            ? { type: "bearer", secret: await secret() }
            : undefined
    if (!auth) throw new UsageError("Choose bearer, header or none")
    const model = await ask("Exact model ID")
    const tools = (await ask("Model supports tool calls? yes/no", "no")) === "yes"
    const images = (await ask("Model supports image input? yes/no", "no")) === "yes"
    const context = await ask("Known context limit in tokens (leave empty if unknown)")
    return validateProfile({
      id,
      name,
      protocol,
      baseUrl,
      auth,
      models: [{ id: model, tools, images, ...(context ? { context: Number(context) } : {}) }],
    })
  } finally {
    input.close()
  }
}

async function checkReferences(value: unknown): Promise<void> {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\{(env|file):([^}]+)\}/g)) {
      if (match[1] === "env" && !process.env[match[2]!])
        throw new UsageError("A referenced secret environment variable is missing")
      if (match[1] === "file") {
        const content = await readFile(match[2]!, "utf8").catch(() => {
          throw new UsageError("A referenced secret file cannot be read")
        })
        if (!content.trim()) throw new UsageError("A referenced secret file is empty")
      }
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) await checkReferences(entry)
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) await checkReferences(entry)
  }
}

async function importProvider(file: string, id: string) {
  const { importProviderConfig } = await import("../../packages/core/script/profile-import")
  await importProviderConfig(file, id, path.join(directory, "credentials"), async (compiled) => {
    await save(directory, compiled.providerID, compiled.config as Record<string, unknown>)
  })
  console.log(
    `Imported ${id}. Original adapter and header references preserved. Run profile list, then profile use ID MODEL.`,
  )
}

async function main(args: string[]) {
  if (args[0] === "council") {
    await handleCouncil(args.slice(1), directory)
    return
  }
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(help)
    return
  }
  if (args[0] === "profile") {
    if (args[1] === "list") {
      for (const profile of await list(directory))
        console.log(`${profile.active ? "*" : " "} ${profile.id} (${profile.name})\n  ${profile.models.join("\n  ")}`)
      return
    }
    if (args[1] === "add") {
      let profile: Profile
      if (args.length === 2) profile = await wizard()
      else if (args.length === 4 && args[2] === "--file")
        profile = validateProfile(JSON.parse(await readFile(args[3]!, "utf8")))
      else throw new UsageError("Usage: profile add [--file FILE]")
      const compiled = compileProfile(profile)
      if (!compiled.config)
        throw new UsageError("Use profile import or native /connect to preserve an upstream integration")
      await save(directory, compiled.providerID, compiled.config as Record<string, unknown>)
      console.log(`Saved ${compiled.providerID}. No network requests made. Select it with profile use or /models.`)
      return
    }
    if (args[1] === "use" && args.length === 4) {
      await activate(directory, args[2]!, args[3]!)
      console.log("Model selected for the next launch. In a running session use /models between turns.")
      return
    }
    if (args[1] === "import" && args.length === 4) {
      await importProvider(path.resolve(args[2]!), args[3]!)
      return
    }
    throw new UsageError("Usage: profile add|list|use|import (see --help)")
  }
  const commands = new Set([
    "run",
    "models",
    "session",
    "auth",
    "api",
    "stats",
    "reload",
    "mini",
    "debug",
    "acp",
    "service",
    "serve",
    "upgrade",
    "uninstall",
    "plugin",
    "mcp",
    "machine",
    "pair",
  ])
  const config = path.join(directory, "opencode-fork.json")
  const requestsModel =
    !args[0] || args[0] === "run" || args[0] === "mini" || (!args[0].startsWith("-") && !commands.has(args[0]))
  if (
    requestsModel &&
    !args.some((arg) => arg === "--server" || arg.startsWith("--server=")) &&
    (await Bun.file(config).exists())
  ) {
    const settings = JSON.parse(await readFile(config, "utf8"))
    const option = args.findIndex((arg) => arg === "--model" || arg === "-m")
    const model =
      args.find((arg) => arg.startsWith("--model="))?.slice(8) ?? (option >= 0 ? args[option + 1] : settings.model)
    const selected = typeof model === "string" ? model.split("/")[0] : undefined
    if (selected) await checkReferences(settings.providers?.[selected])
  }
  const executable = path.join(root, "packages/cli-rs/target/release/opencode-native")
  if (!(await Bun.file(executable).exists())) throw new UsageError("Rust client is not built. Run: bun run fork:build")
  const explicitServer = args.some((arg) => arg === "--server" || arg.startsWith("--server="))
  const privateMode =
    !explicitServer &&
    (!args[0] ||
      !commands.has(args[0]) ||
      ["run", "models", "session", "auth", "api", "stats", "reload", "mini"].includes(args[0]))
  const child = Bun.spawn(
    [executable, ...args, ...(privateMode && !args.includes("--standalone") ? ["--standalone"] : [])],
    {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        OPENCODE_FORK_BUN: process.execPath,
        OPENCODE_FORK_CONFIG_DIR: directory,
        OPENCODE_FORK_TS_BIN: path.join(root, "script/fork/server"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      },
    },
  )
  const forward = (signal: NodeJS.Signals) => child.kill(signal)
  process.on("SIGINT", forward)
  process.on("SIGTERM", forward)
  try {
    process.exitCode = await child.exited
  } finally {
    process.off("SIGINT", forward)
    process.off("SIGTERM", forward)
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  // Config/schema errors may contain credential values: do not print arbitrary error causes.
  console.error(
    error instanceof UsageError || error instanceof CouncilUsageError
      ? error.message
      : "Command failed. Check profile fields, secret references and file permissions. Use --help for usage.",
  )
  process.exitCode = 1
}
