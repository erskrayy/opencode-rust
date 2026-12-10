import { expect, test } from "bun:test"
import { readFile, readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { importProviderConfig } from "../../script/profile-import"
import { tmpdir } from "../fixture/tmpdir"

test("moves supported Bedrock credentials, including session tokens, into secret files", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "bedrock.json")
  const directory = path.join(tmp.path, "credentials")
  await writeFile(
    file,
    JSON.stringify({
      providers: {
        bedrock: {
          package: "@opencode/ai/providers/amazon-bedrock",
          settings: {
            credentials: {
              accessKeyId: "PRIVATE-ACCESS",
              secretAccessKey: "PRIVATE-SECRET",
              sessionToken: "PRIVATE-SESSION",
              expires: "2030-01-01",
            },
          },
        },
      },
    }),
  )
  const result = await importProviderConfig(file, "bedrock", directory)
  expect(JSON.stringify(result)).not.toContain("PRIVATE-")
  const files = await readdir(directory)
  expect(files).toHaveLength(4)
  const values = await Promise.all(files.map((name) => readFile(path.join(directory, name), "utf8")))
  expect(values).toContain("PRIVATE-ACCESS")
  expect(values).toContain("PRIVATE-SECRET")
  expect(values).toContain("PRIVATE-SESSION")
})

test("rolls back newly created credentials if persistence fails", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "source.json")
  const directory = path.join(tmp.path, "credentials")
  const source = JSON.stringify({ providers: { custom: { settings: { apiKey: "PRIVATE-ROLLBACK" } } } })
  await writeFile(file, source)
  let called = false
  await expect(
    importProviderConfig(file, "custom", directory, async (result) => {
      called = true
      expect(JSON.stringify(result)).not.toContain("PRIVATE-ROLLBACK")
      expect(await readdir(directory)).toHaveLength(1)
      throw new Error("PRIVATE-ERROR")
    }),
  ).rejects.toThrow("Cannot import selected provider")
  expect(called).toBe(true)
  expect(await readdir(directory)).toEqual([])
  expect(await readFile(file, "utf8")).toBe(source)
})

test("moves supported gateway API keys and TLS private keys", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "gateway.json")
  const directory = path.join(tmp.path, "credentials")
  await writeFile(
    file,
    JSON.stringify({
      providers: {
        custom: {
          settings: {
            gatewayApiKey: "PRIVATE-GATEWAY",
            tls: { cert: "public-certificate", key: "PRIVATE-TLS", passphrase: "PRIVATE-PASSPHRASE" },
          },
        },
      },
    }),
  )
  const result = await importProviderConfig(file, "custom", directory)
  expect(JSON.stringify(result)).not.toContain("PRIVATE-")
  expect(await readdir(directory)).toHaveLength(3)
})

test("imports only selected legacy provider, migrates aliases, moves inline secrets and leaves source unchanged", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "original.jsonc")
  const source = `// original installation\n${JSON.stringify({
    provider: {
      xingchi: {
        npm: "@ai-sdk/openai",
        options: {
          baseURL: "https://example.test/v1",
          apiKey: "PRIVATE-KEY",
          headers: { "x-openai-actor-authorization": "PRIVATE-ACTOR" },
        },
        models: { alias: { id: "exact-model", tool_call: true } },
      },
      ignored: { options: { apiKey: "DO-NOT-IMPORT" } },
    },
  })}`
  await writeFile(file, source)
  const directory = path.join(tmp.path, "credentials")
  const result = await importProviderConfig(file, "xingchi", directory)
  expect(result.providerID).toBe("xingchi")
  expect(result.config.package).toBe("aisdk:@ai-sdk/openai")
  expect(result.config.settings?.baseURL).toBe("https://example.test/v1")
  expect(String(result.config.models?.alias.modelID)).toBe("exact-model")
  expect(result.config.models?.alias.capabilities?.tools).toBe(true)
  expect(JSON.stringify(result)).not.toContain("PRIVATE-")
  expect(JSON.stringify(result)).not.toContain("DO-NOT-IMPORT")
  const secrets = await readdir(directory)
  expect(secrets).toHaveLength(2)
  expect((await Promise.all(secrets.map((name) => readFile(path.join(directory, name), "utf8")))).sort()).toEqual([
    "PRIVATE-ACTOR",
    "PRIVATE-KEY",
  ])
  for (const name of secrets) expect((await stat(path.join(directory, name))).mode & 0o777).toBe(0o600)
  expect((await stat(directory)).mode & 0o777).toBe(0o700)
  expect(await readFile(file, "utf8")).toBe(source)
})

test("preserves modern native adapters, env refs, source-relative file refs and model headers", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "original.json")
  const source = JSON.stringify({
    providers: {
      custom: {
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: { baseURL: "https://example.test/proxy/v1", apiKey: "{env:EXISTING_KEY}" },
        headers: { authorization: "Bearer {env:EXISTING_TOKEN}", "x-file": "{file:./actor-key}" },
        models: { manual: { headers: { "x-model-key": "PRIVATE-MODEL" } } },
      },
    },
  })
  await writeFile(file, source)
  const directory = path.join(tmp.path, "credentials")
  const result = await importProviderConfig(file, "custom", directory)
  expect(result.config.package).toBe("@opencode/ai/providers/openai-compatible/responses")
  expect(result.config.settings?.apiKey).toBe("{env:EXISTING_KEY}")
  expect(result.config.headers?.authorization).toBe("Bearer {env:EXISTING_TOKEN}")
  expect(result.config.headers?.["x-file"]).toBe(`{file:${path.join(tmp.path, "actor-key")}}`)
  expect(result.config.models?.manual.headers?.["x-model-key"]).toStartWith("{file:")
  expect(JSON.stringify(result)).not.toContain("PRIVATE-MODEL")
  expect(await readFile(file, "utf8")).toBe(source)
})

test("sanitizes parse/schema failures and does not create credential files before validation", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "broken.json")
  const directory = path.join(tmp.path, "credentials")
  for (const source of [
    '{"providers":{"custom":{"package":"PRIVATE-PARSE"',
    JSON.stringify({
      providers: { custom: { package: "PRIVATE-SCHEMA", models: { bad: { limit: { context: "PRIVATE-SCHEMA" } } } } },
    }),
  ]) {
    await writeFile(file, source)
    let message = ""
    try {
      await importProviderConfig(file, "custom", directory)
    } catch (error) {
      message = String(error)
    }
    expect(message).toContain("Cannot import selected provider")
    expect(message).not.toContain("PRIVATE-")
    expect(await readdir(directory).catch(() => [])).toEqual([])
  }
})
