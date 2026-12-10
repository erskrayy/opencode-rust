export * as ProfileUrl from "./profile-url.js"

/** A base URL is an API root; method paths are appended by the selected adapter. */
export function normalizeBaseUrl(input: string, _protocol: "chat-completions" | "responses"): string {
  if (typeof input !== "string" || input !== input.trim() || /[\s{}\\]/u.test(input))
    throw new Error("Invalid API base URL")
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error("Invalid API base URL")
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname)
    throw new Error("API base URL must use HTTP or HTTPS")
  if (url.username || url.password || url.search || url.hash)
    throw new Error("API base URL must not contain credentials, query parameters or fragments")
  const path = url.pathname.replace(/\/+$/u, "")
  if (/\/(?:chat\/completions|responses|models)$/iu.test(path))
    throw new Error("Enter an API base URL, without /chat/completions, /responses or /models")
  if (/\/v1\/v1(?:\/|$)/iu.test(path)) throw new Error("API base URL contains a duplicate /v1")
  // Never invent /v1 or use URL('/method', base): that would discard a proxy prefix.
  return `${url.origin}${path}`
}
