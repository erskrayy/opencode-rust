import { expect, test } from "bun:test"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { Schema } from "effect"
import { compileProfile, validateProfile, type Profile } from "../../src/config/profiles"

const profile = (id = "one"): Profile => ({
  id,
  name: "Custom",
  protocol: "chat-completions",
  baseUrl: "https://example.test/proxy/v1/",
  auth: { type: "bearer", secret: { type: "env", name: "CUSTOM_KEY" } },
  models: [{ id: "unknown/exact-model", tools: true, images: false, context: 32768 }],
})

test("compiles explicit protocols, exact IDs and separate provider identities without reading secrets", () => {
  const first = compileProfile(profile())
  const second = compileProfile({ ...profile("two"), protocol: "responses" })
  expect(first.providerID).not.toBe(second.providerID)
  expect(first.config?.package).toBe("@opencode/ai/providers/openai-compatible")
  expect(second.config?.package).toBe("@opencode/ai/providers/openai-compatible/responses")
  expect(first.config?.settings).toEqual({
    provider: first.providerID,
    baseURL: "https://example.test/proxy/v1",
    apiKey: false,
  })
  expect(first.config?.headers).toEqual({ authorization: "Bearer {env:CUSTOM_KEY}" })
  expect(() => Schema.decodeUnknownSync(ConfigProvider.Info)(first.config)).not.toThrow()
  expect(() => Schema.decodeUnknownSync(ConfigProvider.Info)(second.config)).not.toThrow()
  expect(first.config?.models?.["unknown/exact-model"]).toMatchObject({
    modelID: "unknown/exact-model",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 32768 },
  })
})

test("supports a documented header and anonymous local endpoints without ambient auth", () => {
  const header = compileProfile({
    ...profile(),
    auth: { type: "header", name: "x-api-key", secret: { type: "file", path: "/run/secrets/custom-key" } },
  })
  expect(header.config?.headers).toEqual({ "x-api-key": "{file:/run/secrets/custom-key}" })
  const none = compileProfile({ ...profile(), auth: { type: "none" } })
  expect(none.config?.headers).toBeUndefined()
  expect(none.config?.settings?.apiKey).toBe(false)
})

test("marks an unknown context limit as zero instead of inheriting a catalog default", () => {
  const known = compileProfile(profile())
  const unknown = compileProfile({ ...profile(), models: [{ id: "manual", tools: true, images: false }] })
  expect(known.config?.models?.["unknown/exact-model"].limit?.context).toBe(32768)
  expect(unknown.config?.models?.manual.limit).toEqual({ context: 0 })
})

test("upstream mode preserves the selected provider without replacing adapters or credentials", () => {
  expect(
    compileProfile({ ...profile(), protocol: "upstream", auth: { type: "upstream", providerID: "xingchi" } }),
  ).toEqual({ providerID: "xingchi" })
})

test("rejects plaintext secrets, invalid and duplicate model IDs, conflicting auth and unknown parameters", () => {
  const valid = profile()
  for (const input of [
    { ...valid, apiKey: "DO-NOT-PRINT" },
    { ...valid, auth: { type: "bearer", secret: "DO-NOT-PRINT" } },
    { ...valid, models: [valid.models[0], valid.models[0]] },
    { ...valid, models: [{ ...valid.models[0], id: "bad#variant" }] },
    { ...valid, models: [{ ...valid.models[0], tools: undefined }] },
    { ...valid, headers: { authorization: { type: "env", name: "OTHER_KEY" } } },
    { ...valid, headers: { "x-key\r\nAuthorization": { type: "env", name: "OTHER_KEY" } } },
    { ...valid, auth: { type: "bearer", secret: { type: "env", name: "BROKEN}INJECT" } } },
  ]) {
    expect(() => validateProfile(input)).toThrow()
    try {
      validateProfile(input)
    } catch (error) {
      expect(String(error)).not.toContain("DO-NOT-PRINT")
    }
  }
})
