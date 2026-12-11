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
  expect(calls).toBe(2)
  expect(result.status).toBe("failed")
  expect(JSON.stringify(result)).not.toContain("PRIVATE_CREDENTIAL")
  expect(result.turns).toHaveLength(0)
})

test("resume rejects changed teams, mismatched tasks and rounds crossing an unfinished barrier", async () => {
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
      turns: [{ phase: "critique", round: 1, participant: config().participants[1], text: "missing proposals" }],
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
  expect(calls).toBe(2)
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

test("parallel rounds isolate proposals, wait for every member, and exchange frozen prior rounds", async () => {
  const first = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  const bothStarted = Promise.withResolvers<void>()
  const critiqueStarted = Promise.withResolvers<void>()
  const critiques = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const starts: string[] = []
  const histories: (readonly import("../src/council").CouncilTurn[])[] = []
  const run = runCouncil(config(), "Что полезного сделать?", {
    async turn(input) {
      starts.push(input.phase)
      histories.push(input.history)
      expect(Object.isFrozen(input.history)).toBe(true)
      if (input.phase === "proposal") {
        expect(input.history).toHaveLength(0)
        expect(input.prompt).not.toContain("fast second")
        if (starts.length === 2) bothStarted.resolve()
        return input.participant.modelID === "model-b" ? second.promise : first.promise
      }
      if (input.phase === "critique") {
        expect(input.history.map((turn) => turn.text)).toEqual(["slow first", "fast second"])
        expect(input.prompt).toContain("fast second")
        expect(input.prompt).toContain("slow first")
        if (starts.length === 4) critiqueStarted.resolve()
        return critiques[input.participant.modelID === "model-b" ? 1 : 0].promise
      }
      expect(input.history).toHaveLength(4)
      return "Итог"
    },
  })
  await bothStarted.promise
  second.resolve("fast second")
  await Promise.resolve()
  await Promise.resolve()
  expect(starts).toEqual(["proposal", "proposal"])
  first.resolve("slow first")
  await critiqueStarted.promise
  expect(starts).toEqual(["proposal", "proposal", "critique", "critique"])
  critiques[1].resolve("second critique")
  await Promise.resolve()
  expect(starts).toHaveLength(4)
  critiques[0].resolve("first critique")
  const result = await run
  expect(result.status).toBe("complete")
  expect(result.turns.map((turn) => turn.text)).toEqual([
    "slow first",
    "fast second",
    "first critique",
    "second critique",
    "Итог",
  ])
  expect(histories[0]).toHaveLength(0)
  expect(histories[2]).toHaveLength(2)
})

test("resume preserves a fast sibling's answer and reruns only the unfinished member", async () => {
  const controller = new AbortController()
  const fastSaved = Promise.withResolvers<void>()
  const original = runCouncil(
    config(),
    "Задача",
    {
      async turn(input, signal) {
        if (input.participant.modelID === "model-b") return "Already finished B"
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }))
        throw new Error("aborted A")
      },
    },
    {
      signal: controller.signal,
      onState: async (state) => {
        if (state.turns.length === 1) fastSaved.resolve()
      },
    },
  )
  await fastSaved.promise
  controller.abort()
  const stopped = await original
  expect(stopped.status).toBe("stopped")
  expect(stopped.turns.map((turn) => turn.text)).toEqual(["Already finished B"])
  expect(validateCouncilState(stopped)).toEqual(stopped)
  const calls: string[] = []
  const resumed = await runCouncil(
    config(),
    "Задача",
    {
      async turn(input) {
        calls.push(`${input.phase}:${input.participant.modelID}`)
        if (input.phase === "proposal") expect(input.history).toHaveLength(0)
        return "Resumed"
      },
    },
    { state: stopped },
  )
  expect(calls).toEqual(["proposal:org/model-a", "critique:org/model-a", "critique:model-b", "synthesis:model-b"])
  expect(resumed.status).toBe("complete")
  expect(resumed.turns[1].text).toBe("Already finished B")
})

test("a failed member aborts and joins siblings before ending the round", async () => {
  const bothStarted = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const cleanup = Promise.withResolvers<void>()
  let calls = 0
  let finished = false
  const run = runCouncil(config(), "Задача", {
    async turn(input, signal) {
      calls++
      if (calls === 2) bothStarted.resolve()
      if (input.participant.modelID === "org/model-a") {
        await bothStarted.promise
        throw new Error("Provider failed")
      }
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }))
      aborted.resolve()
      await cleanup.promise
      throw new Error("Cancelled")
    },
  }).then((result) => {
    finished = true
    return result
  })
  await aborted.promise
  expect(finished).toBe(false)
  cleanup.resolve()
  const result = await run
  expect(calls).toBe(2)
  expect(result.status).toBe("failed")
  expect(result.turns).toHaveLength(0)
})

test("parallel completions serialize durable checkpoints without losing either member", async () => {
  let saving = 0
  let overlap = false
  const checkpoints: number[] = []
  const result = await runCouncil(
    config(),
    "Задача",
    {
      async turn() {
        return "Ответ"
      },
    },
    {
      onState: async (state) => {
        saving++
        if (saving > 1) overlap = true
        await Promise.resolve()
        checkpoints.push(state.turns.length)
        saving--
        validateCouncilState(state)
      },
    },
  )
  expect(overlap).toBe(false)
  expect(checkpoints).toEqual([0, 1, 2, 3, 4, 5, 5])
  expect(result.status).toBe("complete")
})
