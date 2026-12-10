import { expect, test } from "bun:test"
import { normalizeBaseUrl } from "../../src/config/profile-url"

test("preserves proxy prefixes and a single explicit v1", () => {
  expect(normalizeBaseUrl("https://example.test/proxy/v1/", "responses")).toBe("https://example.test/proxy/v1")
  expect(normalizeBaseUrl("http://localhost:1234/proxy", "chat-completions")).toBe("http://localhost:1234/proxy")
})

test("rejects method URLs, credentials, query secrets, fragments and unsupported schemes", () => {
  for (const url of [
    "https://example.test/v1/chat/completions",
    "https://example.test/v1/responses/",
    "https://example.test/v1/models",
    "https://user:DO-NOT-PRINT@example.test/v1",
    "https://example.test/v1?key=DO-NOT-PRINT",
    "https://example.test/v1#DO-NOT-PRINT",
    "file:///DO-NOT-PRINT",
    "https://example.test/v1/v1",
  ]) {
    expect(() => normalizeBaseUrl(url, "responses")).toThrow()
    try {
      normalizeBaseUrl(url, "responses")
    } catch (error) {
      expect(String(error)).not.toContain("DO-NOT-PRINT")
    }
  }
})
