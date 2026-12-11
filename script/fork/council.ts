import { createInterface } from "node:readline/promises"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { validateCouncilConfig, type CouncilConfig } from "../../packages/core/src/council"
import { list } from "./store"

/** Messages contain no raw configuration values or underlying parse/schema errors. */
export class CouncilUsageError extends Error {}

const usage = "Использование: council setup [--file FILE] | council show. Обсуждение запускается через /council в TUI."
const safeLabel = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/gu, "")
const reference = (providerID: string, modelID: string) => JSON.stringify([providerID, modelID])

async function models(directory: string) {
  try {
    const seen = new Set<string>()
    return (await list(directory)).flatMap((provider) =>
      provider.models.flatMap((modelID) => {
        const key = reference(provider.id, modelID)
        if (seen.has(key)) return []
        seen.add(key)
        return [{ providerID: provider.id, modelID }]
      }),
    )
  } catch {
    throw new CouncilUsageError("Не удалось прочитать список профилей форка. Исходная конфигурация сохранена.")
  }
}

function validated(value: unknown): CouncilConfig {
  try {
    return validateCouncilConfig(value)
  } catch {
    throw new CouncilUsageError(
      "Некорректный совет: нужны 2–4 различные модели, корректный участник синтеза, 1–2 раунда и допустимый лимит ходов. Только ссылки на профили; ключи и URL здесь не поддерживаются.",
    )
  }
}

async function checkModels(directory: string, config: CouncilConfig) {
  const available = new Set((await models(directory)).map((model) => reference(model.providerID, model.modelID)))
  if (config.participants.some((participant) => !available.has(reference(participant.providerID, participant.modelID))))
    throw new CouncilUsageError(
      "Модель участника не найдена в профилях форка. Настройте profile add/import, затем council setup.",
    )
}

async function wizard(directory: string): Promise<CouncilConfig> {
  const available = await models(directory)
  if (available.length < 2)
    throw new CouncilUsageError(
      "Нужны минимум две различные модели в профилях форка. Добавьте их через profile add или profile import FILE ID. Сетевых запросов не было.",
    )
  if (!process.stdin.isTTY)
    throw new CouncilUsageError("Мастер требует терминал; для автоматизации используйте council setup --file FILE.")
  const input = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const ask = async (label: string, fallback: string) =>
      (await input.question(`${label} [${fallback}]: `)).trim() || fallback
    console.log("Выберите существующие модели. Подключение и ключи останутся в профилях:")
    available.forEach((model, index) =>
      console.log(`  ${index + 1}. ${safeLabel(model.providerID)} / ${safeLabel(model.modelID)}`),
    )
    let indexes: number[]
    while (true) {
      const selected = await ask("Номера 2–4 различных моделей через запятую", "1,2")
      indexes = selected.split(",").map((item) => (/^\d+$/u.test(item.trim()) ? Number(item.trim()) - 1 : -1))
      if (
        indexes.length >= 2 &&
        indexes.length <= 4 &&
        new Set(indexes).size === indexes.length &&
        indexes.every((index) => index >= 0 && index < available.length)
      )
        break
      console.log("Укажите 2–4 разных номера из списка.")
    }
    const participants = []
    for (const [order, index] of indexes.entries()) {
      const model = available[index]!
      const name = await ask(
        `Имя участника ${order + 1}`,
        safeLabel(`${order + 1}: ${model.modelID} (${model.providerID})`).slice(0, 80),
      )
      participants.push({ name, ...model })
    }
    let synthesizer: number
    while (true) {
      const value = await ask(`Кто соберёт итог? Номер участника 1–${participants.length}`, String(participants.length))
      synthesizer = /^\d+$/u.test(value) ? Number(value) - 1 : -1
      if (synthesizer >= 0 && synthesizer < participants.length) break
      console.log("Выберите номер участника совета.")
    }
    let rounds: number
    while (true) {
      const value = await ask("Раундов взаимной критики: 1 или 2", "1")
      rounds = Number(value)
      if (value === "1" || value === "2") break
      console.log("Допустим один или два раунда.")
    }
    return validated({
      version: 1,
      participants,
      synthesizer,
      rounds,
      maxTurns: participants.length * (1 + rounds) + 1,
    })
  } finally {
    input.close()
  }
}

function show(config: CouncilConfig) {
  config.participants.forEach((participant, index) => {
    const suffix = index === config.synthesizer ? " — итоговый синтез" : ""
    console.log(
      `${index + 1}. ${safeLabel(participant.name)}: ${safeLabel(participant.providerID)} / ${safeLabel(participant.modelID)}${suffix}`,
    )
  })
  console.log(`Раундов критики: ${config.rounds}. Максимум логических ходов: ${config.maxTurns}.`)
  console.log(
    "Это не лимит HTTP-запросов и не денежный бюджет. Стоимость неизвестна; обсуждение запускается явно через /council в TUI.",
  )
  console.log(
    "Настройка и просмотр не делают модельных запросов. Совет составляет план; исполнение требует отдельного действия.",
  )
}

async function save(directory: string, config: CouncilConfig) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, "council.json")
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Configuration only: no backend launch, credential resolution or model requests. */
export async function handleCouncil(args: string[], directory: string): Promise<void> {
  if (args.length === 1 && args[0] === "show") {
    let value: unknown
    try {
      value = JSON.parse(await readFile(path.join(directory, "council.json"), "utf8"))
    } catch {
      throw new CouncilUsageError(
        "Совет ещё не настроен или файл повреждён. Запустите council setup; исходный файл сохранён.",
      )
    }
    const config = validated(value)
    await checkModels(directory, config)
    show(config)
    return
  }
  if (args[0] !== "setup" || !(args.length === 1 || (args.length === 3 && args[1] === "--file")))
    throw new CouncilUsageError(usage)
  let config: CouncilConfig
  if (args.length === 1) config = await wizard(directory)
  else {
    let value: unknown
    try {
      value = JSON.parse(await readFile(path.resolve(args[2]!), "utf8"))
    } catch {
      throw new CouncilUsageError("Не удалось прочитать JSON совета. Исходная конфигурация сохранена.")
    }
    config = validated(value)
  }
  await checkModels(directory, config)
  try {
    await save(directory, config)
  } catch {
    throw new CouncilUsageError("Не удалось сохранить совет. Проверьте права на каталог конфигурации форка.")
  }
  show(config)
  console.log("Совет сохранён. Для обсуждения задачи используйте /council в TUI.")
}
