import { expect, test } from "bun:test"
import { Council } from "@opencode/core/council"
import { CouncilPlugin } from "@opencode/core/plugin/council"

const config: Council.CouncilConfig = {
  version: 1,
  participants: [
    { name: "Автор", providerID: "test", modelID: "author" },
    { name: "Рецензент", providerID: "test", modelID: "reviewer" },
  ],
  synthesizer: 0,
  rounds: 1,
  maxTurns: 5,
}

function saved() {
  return {
    state: { version: 1, id: "council_test", config, task: "Обсудить parser", status: "stopped", turns: [] },
    original: {
      agent: "build",
      model: { providerID: "original-provider", id: "original-model", variant: "careful" },
      permissions: [{ action: "edit", resource: "src/*", effect: "ask" }],
    },
    locked: true,
    executionStarted: false,
  }
}

test("council recovery decodes exact original model, variant, permissions and lock", () => {
  const value = CouncilPlugin.decodeSavedCouncil(saved())
  expect(CouncilPlugin.decodeSavedCouncil(JSON.parse(JSON.stringify(value)))).toEqual(value)
})

test("council recovery refuses invalid state or missing permission snapshot", () => {
  expect(() =>
    CouncilPlugin.decodeSavedCouncil({ ...saved(), state: { ...saved().state, status: "ready-to-edit" } }),
  ).toThrow()
  expect(() =>
    CouncilPlugin.decodeSavedCouncil({ ...saved(), original: { agent: "build", model: saved().original.model } }),
  ).toThrow()
})

test("council status preserves explicit execution boundary without exposing plan text", async () => {
  const state = await Council.runCouncil(config, "Обсудить parser", { turn: async () => "Сохранённый план" })
  const record = CouncilPlugin.decodeSavedCouncil({ ...saved(), state, locked: false, executionStarted: true })
  const status = CouncilPlugin.councilStatus(record)
  expect(status).toContain("complete")
  expect(status).toContain("5/5")
  expect(status).toContain("/council execute")
  expect(status).toContain("повторная отправка запрещена")
  expect(status).not.toContain("Сохранённый план")
})
