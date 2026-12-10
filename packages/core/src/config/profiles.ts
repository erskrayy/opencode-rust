export * as Profiles from "./profiles.js"

import path from "node:path"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { Schema } from "effect"
import { normalizeBaseUrl } from "./profile-url.js"

export type Protocol = "chat-completions" | "responses" | "upstream"
export type SecretRef = { type: "env"; name: string } | { type: "file"; path: string }
export type ProfileAuth =
  | { type: "bearer"; secret: SecretRef }
  | { type: "header"; name: string; secret: SecretRef }
  | { type: "none" }
  | { type: "upstream"; providerID: string }

export interface ProfileModel {
  id: string
  name?: string
  tools: boolean
  images: boolean
  context?: number
  output?: number
}

/** Persist this reference-only document, never a resolved provider config. */
export interface Profile {
  id: string
  name: string
  protocol: Protocol
  baseUrl?: string
  auth: ProfileAuth
  headers?: Record<string, SecretRef>
  models: ProfileModel[]
}

export interface CompiledProfile {
  providerID: string
  /** Absent for upstream mode: its integration, adapter and credentials remain untouched. */
  config?: ConfigProvider.Info
}

const fail = (): never => {
  throw new Error("Invalid API profile: check supported fields, model capabilities and secret references")
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail()
  return value as Record<string, unknown>
}
const keys = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some((key) => !allowed.includes(key))) fail()
}
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f{}]/u.test(value)
const headerName = (value: unknown): value is string =>
  typeof value === "string" && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(value)

function secret(value: unknown): SecretRef {
  const input = record(value)
  if (input.type === "env") {
    keys(input, ["type", "name"])
    if (typeof input.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(input.name)) return fail()
    return { type: "env", name: input.name }
  }
  if (input.type === "file") {
    keys(input, ["type", "path"])
    if (!text(input.path) || !path.isAbsolute(input.path)) return fail()
    return { type: "file", path: input.path }
  }
  return fail()
}

export function validateProfile(value: unknown): Profile {
  const input = record(value)
  keys(input, ["id", "name", "protocol", "baseUrl", "auth", "headers", "models"])
  if (typeof input.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(input.id) || !text(input.name)) return fail()
  if (!["chat-completions", "responses", "upstream"].includes(String(input.protocol))) return fail()
  const auth = record(input.auth)
  let validatedAuth: ProfileAuth
  switch (auth.type) {
    case "none":
      keys(auth, ["type"])
      validatedAuth = { type: "none" }
      break
    case "bearer":
      keys(auth, ["type", "secret"])
      validatedAuth = { type: "bearer", secret: secret(auth.secret) }
      break
    case "header":
      keys(auth, ["type", "name", "secret"])
      if (!headerName(auth.name)) return fail()
      validatedAuth = { type: "header", name: auth.name.toLowerCase(), secret: secret(auth.secret) }
      break
    case "upstream":
      keys(auth, ["type", "providerID"])
      if (!text(auth.providerID) || /[/#\s]/u.test(auth.providerID)) return fail()
      validatedAuth = { type: "upstream", providerID: auth.providerID }
      break
    default:
      return fail()
  }
  if ((input.protocol === "upstream") !== (validatedAuth.type === "upstream")) return fail()
  if (input.protocol !== "upstream") {
    if (typeof input.baseUrl !== "string") return fail()
    normalizeBaseUrl(input.baseUrl, input.protocol as "chat-completions" | "responses")
  }
  const headers: Record<string, SecretRef> = Object.create(null)
  if (input.headers !== undefined)
    for (const [name, value] of Object.entries(record(input.headers))) {
      if (
        !headerName(name) ||
        name.toLowerCase() === "authorization" ||
        name.toLowerCase() === "host" ||
        name.toLowerCase() === "content-length" ||
        Object.hasOwn(headers, name.toLowerCase()) ||
        (validatedAuth.type === "header" && name.toLowerCase() === validatedAuth.name)
      )
        return fail()
      headers[name.toLowerCase()] = secret(value)
    }
  if (!Array.isArray(input.models) || (input.protocol !== "upstream" && !input.models.length)) return fail()
  const seen = new Set<string>()
  const models = input.models.map((value): ProfileModel => {
    const model = record(value)
    keys(model, ["id", "name", "tools", "images", "context", "output"])
    if (
      !text(model.id) ||
      /[#\s]/u.test(model.id) ||
      seen.has(model.id) ||
      typeof model.tools !== "boolean" ||
      typeof model.images !== "boolean"
    )
      return fail()
    if (model.name !== undefined && !text(model.name)) return fail()
    for (const field of ["context", "output"])
      if (
        model[field] !== undefined &&
        (typeof model[field] !== "number" || !Number.isSafeInteger(model[field]) || model[field] <= 0)
      )
        return fail()
    seen.add(model.id)
    return {
      id: model.id,
      tools: model.tools,
      images: model.images,
      ...(model.name === undefined ? {} : { name: model.name as string }),
      ...(model.context === undefined ? {} : { context: model.context as number }),
      ...(model.output === undefined ? {} : { output: model.output as number }),
    }
  })
  return {
    id: input.id,
    name: input.name,
    protocol: input.protocol as Protocol,
    auth: validatedAuth,
    models,
    ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl as string }),
    ...(input.headers === undefined ? {} : { headers }),
  }
}

const reference = (ref: SecretRef) => (ref.type === "env" ? `{env:${ref.name}}` : `{file:${ref.path}}`)

/** Pure compilation: no filesystem, environment access, model discovery or HTTP requests. */
export function compileProfile(value: Profile): CompiledProfile {
  const profile = validateProfile(value)
  if (profile.auth.type === "upstream") return { providerID: profile.auth.providerID }
  const providerID = `fork-profile-${profile.id}`
  const headers = Object.fromEntries(Object.entries(profile.headers ?? {}).map(([name, ref]) => [name, reference(ref)]))
  if (profile.auth.type === "bearer") headers.authorization = `Bearer ${reference(profile.auth.secret)}`
  if (profile.auth.type === "header") headers[profile.auth.name] = reference(profile.auth.secret)
  // The existing ConfigVariable loader resolves these references only inside the server.
  return {
    providerID,
    config: Schema.decodeUnknownSync(ConfigProvider.Info)({
      name: profile.name,
      package:
        profile.protocol === "responses"
          ? "@opencode/ai/providers/openai-compatible/responses"
          : "@opencode/ai/providers/openai-compatible",
      settings: {
        provider: providerID,
        baseURL: normalizeBaseUrl(profile.baseUrl!, profile.protocol as "chat-completions" | "responses"),
        apiKey: false,
      },
      ...(Object.keys(headers).length ? { headers } : {}),
      models: Object.fromEntries(
        profile.models.map((model) => [
          model.id,
          {
            modelID: model.id,
            ...(model.name === undefined ? {} : { name: model.name }),
            capabilities: { tools: model.tools, input: model.images ? ["text", "image"] : ["text"], output: ["text"] },
            limit: {
              // Zero is upstream's unknown-limit sentinel; do not inherit an invented catalog default.
              context: model.context ?? 0,
              ...(model.output === undefined ? {} : { output: model.output }),
            },
          },
        ]),
      ),
    }),
  }
}
