import { expect, test } from "bun:test"
import { runCouncil, validateCouncilConfig, validateCouncilState, type CouncilConfig } from "../src/council"

const config = (): CouncilConfig => ({
  version: 1,
  participants: [
    { name: "Аналитик", providerID: "provider-a", modelID: "org/model-a" },
    { name: "Критик", providerID: "provider-b", modelID: "model-b" },
  ],
  synthesizer: 1,
  rounds: 1,
  maxTurns: 5,
})

test("two distinct models propose, critique one another, then synthesize a bounded plan", async () => {
  const calls: string[] = []
  const prompts: string[] = []
  const saved: number[] = []
  const result = await runCouncil(
    config(),
    "План улучшения поиска",
    {
      async turn(input) {
        calls.push(`${input.phase}:${input.participant.modelID}`)
        prompts.push(input.prompt)
        return input.phase === "synthesis" ? "Итоговый план" : "Предложение и замечания"
      },
    },
    {
      onState: async (state) => {
        saved.push(state.turns.length)
      },
    },
  )
  expect(calls).toEqual([
    "proposal:org/model-a",
    "proposal:model-b",
    "critique:org/model-a",
    "critique:model-b",
    "synthesis:model-b",
  ])
  expect(prompts[2]).toContain("других участников")
  expect(prompts.every((prompt) => prompt.includes("План улучшения поиска"))).toBe(true)
  expect(result).toMatchObject({ status: "complete", plan: "Итоговый план" })
  expect(result.turns).toHaveLength(5)
  expect(saved).toContain(0)
  expect(saved.at(-1)).toBe(5)
})

test("invalid team and insufficient turn budget fail before any model request", async () => {
  const valid = config()
  for (const value of [
    { ...valid, maxTurns: 4 },
    { ...valid, rounds: 3 },
    { ...valid, participants: [valid.participants[0], valid.participants[0]] },
    { ...valid, participants: [valid.participants[0]] },
    { ...valid, synthesizer: 8 },
    { ...valid, apiKey: "DO_NOT_PERSIST" },
  ])
    expect(() => validateCouncilConfig(value)).toThrow()
})

test("abort stops remaining turns and explicit resume keeps the saved models and results", async () => {
  const controller = new AbortController()
  let calls = 0
  const stopped = await runCouncil(
    config(),
    "Задача",
    {
      async turn() {
        calls++
        controller.abort()
        return "Уже полученный ответ"
      },
    },
    { signal: controller.signal },
  )
  expect(calls).toBe(1)
  expect(stopped.status).toBe("stopped")
  expect(stopped.turns).toHaveLength(1)
  const resumed = await runCouncil(
    config(),
    "Задача",
    {
      async turn() {
        calls++
        return "Продолжение"
      },
    },
    { state: stopped },
  )
  expect(resumed.status).toBe("complete")
  expect(calls).toBe(5)
  expect(resumed.id).toBe(stopped.id)
  expect(resumed.turns[0].text).toBe("Уже полученный ответ")
})

test("provider errors halt without fallback and are not copied into persisted errors", async () => {
  let calls = 0
  const result = await runCouncil(config(), "Задача", {
    async turn() {
      calls++
      throw new Error("Authorization: Bearer PRIVATE_CREDENTIAL")
    },
  })
  expect(calls).toBe(1)
  expect(result.status).toBe("failed")
  expect(JSON.stringify(result)).not.toContain("PRIVATE_CREDENTIAL")
  expect(result.turns).toHaveLength(0)
})

test("resume rejects changed teams, mismatched tasks and corrupted model order", async () => {
  const controller = new AbortController()
  controller.abort()
  const state = await runCouncil(
    config(),
    "Задача",
    {
      async turn() {
        throw new Error("must not run")
      },
    },
    { signal: controller.signal },
  )
  await expect(
    runCouncil(
      { ...config(), synthesizer: 0 },
      "Задача",
      {
        async turn() {
          return "x"
        },
      },
      { state },
    ),
  ).rejects.toThrow()
  await expect(
    runCouncil(
      config(),
      "Другая задача",
      {
        async turn() {
          return "x"
        },
      },
      { state },
    ),
  ).rejects.toThrow()
  expect(() =>
    validateCouncilState({
      ...state,
      turns: [{ phase: "proposal", round: 0, participant: config().participants[1], text: "wrong order" }],
    }),
  ).toThrow()
})

test("failed checkpoint prevents a model request and a finished council never runs twice", async () => {
  let calls = 0
  const driver = {
    async turn() {
      calls++
      return "Ответ"
    },
  }
  await expect(
    runCouncil(config(), "Задача", driver, {
      onState: async () => {
        throw new Error("disk full")
      },
    }),
  ).rejects.toThrow()
  expect(calls).toBe(0)
  const completed = await runCouncil(config(), "Задача", driver)
  expect(calls).toBe(5)
  const same = await runCouncil(config(), "Задача", driver, { state: completed })
  expect(same.status).toBe("complete")
  expect(calls).toBe(5)
})

test("an empty assistant response stops the team instead of inventing consensus", async () => {
  let calls = 0
  const result = await runCouncil(config(), "Задача", {
    async turn() {
      calls++
      return "   "
    },
  })
  expect(result.status).toBe("failed")
  expect(result.plan).toBeUndefined()
  expect(calls).toBe(1)
})

test("native Council mode supplies a per-run team and treats command words as tasks", async () => {
  const { parseCouncilRun } = await import("../src/council")
  const team = { ...config(), synthesizer: 0 }
  expect(parseCouncilRun(`run ${JSON.stringify({ config: team, task: "execute" })}`)).toEqual({
    config: team,
    task: "execute",
  })
  expect(parseCouncilRun("status")).toBeUndefined()
  expect(parseCouncilRun("run the existing checks")).toBeUndefined()
  for (const payload of [
    "{",
    JSON.stringify({ config: team, task: "" }),
    JSON.stringify({ config: team, task: "ok", apiKey: "secret" }),
  ]) {
    expect(() => parseCouncilRun(`run ${payload}`)).toThrow()
  }
})
