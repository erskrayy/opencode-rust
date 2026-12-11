export * as CouncilPlugin from "./council.js"

import path from "path"
import { define } from "@opencode/plugin/effect/plugin"
import { Permission } from "@opencode/schema/permission"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, FiberMap, Schema, Semaphore } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { SessionEvent } from "../session/event.js"
import { Council } from "../council.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"
import { Session } from "../session.js"

const AGENT = Agent.ID.make("fork-council")
const PREFIX = "session:"
const HELP =
  "/council <задача> — начать обсуждение; /council status | stop | resume | execute | help. Обсуждение не меняет файлы. Выполнение — только отдельной командой execute."
const DENY: Permission.Rule = { action: "*", resource: "*", effect: "deny" }

const Saved = Schema.Struct({
  state: Schema.Unknown,
  original: Schema.Struct({ agent: Agent.ID, model: Model.Ref, permissions: Permission.Ruleset }),
  locked: Schema.Boolean,
  executionStarted: Schema.Boolean,
})

export interface SavedCouncil {
  state: Council.CouncilState
  original: { agent: Agent.ID; model: Model.Ref; permissions: Permission.Ruleset }
  locked: boolean
  executionStarted: boolean
}

export function decodeSavedCouncil(value: unknown): SavedCouncil {
  const saved = Schema.decodeUnknownSync(Saved)(value)
  return { ...saved, state: Council.validateCouncilState(saved.state) }
}

export function councilStatus(saved: SavedCouncil) {
  return [
    `Совет: ${saved.state.status}; завершено ходов: ${saved.state.turns.length}/${saved.state.config.maxTurns}.`,
    ...(saved.state.plan ? ["Итоговый план сохранён. /council execute — выполнить его отдельным запросом."] : []),
    ...(saved.state.error ? [saved.state.error] : []),
    ...(saved.executionStarted ? ["Выполнение плана уже запускалось; повторная отправка запрещена."] : []),
  ].join("\n")
}

export const Plugin = define({
  id: "fork.council",
  effect: Effect.fn("CouncilPlugin")(function* (ctx) {
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const context = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(context)
    const jobs = yield* FiberMap.make<Session.ID>()
    const commandLocks = new Map<Session.ID, Semaphore.Semaphore>()
    const commandLock = (sessionID: Session.ID) => {
      const previous = commandLocks.get(sessionID)
      if (previous) return previous
      const created = Semaphore.makeUnsafe(1)
      commandLocks.set(sessionID, created)
      return created
    }
    const active = new Map<
      Session.ID,
      {
        saved: SavedCouncil
        controller: AbortController
        token?: string
        model?: Model.Ref
        requested: boolean
      }
    >()

    const read = Effect.fn("CouncilPlugin.read")(function* (sessionID: Session.ID) {
      const value = yield* ctx.storage.get(PREFIX + sessionID)
      if (value === undefined) return
      return yield* Effect.try({
        try: () => decodeSavedCouncil(value),
        catch: () => new Error("Сохранённое состояние совета повреждено. Запросы к моделям не отправлены."),
      })
    })
    const write = (sessionID: Session.ID, saved: SavedCouncil) =>
      ctx.storage.set(PREFIX + sessionID, Schema.decodeUnknownSync(Schema.Json)(saved))
    const notice = (sessionID: Session.ID, text: string) =>
      // A native transcript notice, not an inbox prompt: status must never schedule another model turn.
      bus
        .publish(SessionEvent.Synthetic, { sessionID, text, description: text, metadata: { source: "council-status" } })
        .pipe(Effect.asVoid)

    const idle = Effect.fn("CouncilPlugin.idle")(function* (sessionID: Session.ID) {
      if ((yield* sessions.active).has(sessionID))
        return yield* Effect.fail(new Error("Сессия ещё работает. Остановите текущий запрос перед запуском совета."))
      const inbox = yield* sessions.inbox(sessionID)
      if (inbox.some((item) => item.type === "user"))
        return yield* Effect.fail(new Error("В сессии есть ожидающие сообщения. Завершите их перед запуском совета."))
    })
    const restore = Effect.fn("CouncilPlugin.restore")(function* (sessionID: Session.ID, saved: SavedCouncil) {
      if (!saved.locked) return
      yield* sessions.interrupt(sessionID, { resume: false })
      yield* sessions.wait(sessionID)
      yield* sessions.switchAgent({ sessionID, agent: saved.original.agent })
      yield* sessions.switchModel({ sessionID, model: saved.original.model })
      yield* sessions.setPermissions({ sessionID, permissions: saved.original.permissions })
      saved.locked = false
      yield* write(sessionID, saved)
    })
    const recover = Effect.fn("CouncilPlugin.recover")(function* (sessionID: Session.ID, saved: SavedCouncil) {
      if (active.has(sessionID)) return
      if (saved.locked) yield* restore(sessionID, saved)
      if (saved.state.status === "running") {
        saved.state.status = "stopped"
        yield* write(sessionID, saved)
      }
    })

    yield* ctx.agent.transform((editor) => {
      editor.update(AGENT, (agent) => {
        agent.name = Agent.Name.make("Совет")
        agent.hidden = true
        agent.steps = 1
        agent.permissions = [DENY]
        agent.instructions =
          "Обсуждай задачу с другими участниками совета. Не вызывай инструменты, не меняй файлы и не выполняй команды. Следуй указанной роли и этапу."
      })
    })
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const current = active.get(event.sessionID)
        if (current) {
          if (!current.token || event.metadata?.councilToken !== current.token)
            return yield* Effect.fail(
              new Error("Идёт обсуждение совета. Используйте /council stop перед обычным сообщением."),
            )
          return
        }
        if ((yield* read(event.sessionID))?.locked)
          return yield* Effect.fail(
            new Error("Совет был прерван. Сначала /council stop или /council resume восстановит настройки сессии."),
          )
      }).pipe(Effect.orDie),
    )
    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        const current = active.get(event.sessionID)
        if (!current) {
          if ((yield* read(event.sessionID))?.locked)
            return yield* Effect.fail(
              new Error("Прерванный совет требует восстановления через /council stop или resume."),
            )
          return
        }
        event.tools = {}
        if (
          event.agent !== AGENT ||
          !current.model ||
          event.model.providerID !== current.model.providerID ||
          event.model.id !== current.model.id
        )
          return yield* Effect.fail(new Error("Настройки модели изменились во время совета; обсуждение остановлено."))
        if (current.requested)
          return yield* Effect.fail(new Error("Совет допускает один ответ модели на ход; повторный шаг остановлен."))
        current.requested = true
      }).pipe(Effect.orDie),
    )
    yield* ctx.session.hook("title", (event) =>
      Effect.sync(() => {
        if (active.has(event.sessionID)) event.result = "Совет: обсуждение задачи"
      }),
    )
    yield* ctx.session.hook("retry", (event) =>
      Effect.sync(() => {
        if (active.has(event.sessionID)) event.decision = { retry: false }
      }),
    )
    yield* ctx.session.hook("generate", (event) =>
      active.has(event.sessionID)
        ? Effect.die(new Error("Фоновые запросы к моделям отключены на время совета."))
        : Effect.void,
    )
    yield* ctx.session.hook("compaction", (event) =>
      active.has(event.sessionID)
        ? Effect.die(
            new Error("Совету требуется больше контекста. Автоматический дополнительный запрос на сжатие отключён."),
          )
        : Effect.void,
    )

    const launch = Effect.fn("CouncilPlugin.launch")(function* (sessionID: Session.ID, saved: SavedCouncil) {
      const controller = new AbortController()
      const current = { saved, controller, requested: false } as {
        saved: SavedCouncil
        controller: AbortController
        token?: string
        model?: Model.Ref
        requested: boolean
      }
      active.set(sessionID, current)
      const cleanup = Effect.gen(function* () {
        controller.abort()
        if (saved.state.status === "running") saved.state.status = "stopped"
        yield* restore(sessionID, saved)
        yield* write(sessionID, saved)
        active.delete(sessionID)
      })
      const job = Effect.tryPromise({
        try: async () => {
          await Council.runCouncil(
            saved.state.config,
            saved.state.task,
            {
              turn: async (input, signal) => {
                if (signal?.aborted) throw new Error("Council stopped")
                await run(idle(sessionID))
                const model = Model.Ref.make({
                  providerID: Provider.ID.make(input.participant.providerID),
                  id: Model.ID.make(input.participant.modelID),
                })
                current.model = model
                current.requested = false
                current.token = crypto.randomUUID()
                const before = new Set((await run(sessions.context(sessionID))).map((message) => message.id))
                await run(sessions.switchAgent({ sessionID, agent: AGENT }))
                await run(sessions.switchModel({ sessionID, model }))
                await run(
                  sessions.prompt({
                    sessionID,
                    text: input.prompt,
                    metadata: {
                      source: "council",
                      councilID: saved.state.id,
                      councilToken: current.token,
                      phase: input.phase,
                      round: input.round,
                      participant: input.participant.name,
                    },
                  }),
                  { signal },
                )
                await run(sessions.wait(sessionID), { signal })
                const replies = (await run(sessions.context(sessionID))).filter(
                  (message) => message.type === "assistant" && !before.has(message.id),
                )
                if (signal?.aborted || replies.length !== 1) throw new Error("Council turn did not finish once")
                const reply = replies[0]!
                if (reply.type !== "assistant" || reply.error) throw new Error("Council model failed")
                const session = await run(sessions.get(sessionID))
                if (session.outcome !== "succeeded") throw new Error("Council turn interrupted")
                return reply.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join("\n")
                  .trim()
              },
            },
            {
              state: saved.state,
              signal: controller.signal,
              onState: async (state) => {
                saved.state = state
                await run(write(sessionID, saved))
              },
            },
          )
        },
        catch: () => new Error("Совет остановлен. Состояние сохранено; используйте /council status."),
      }).pipe(
        Effect.catch(() => Effect.void),
        Effect.ensuring(cleanup.pipe(Effect.orDie)),
      )
      yield* FiberMap.run(jobs, sessionID, job, { onlyIfMissing: true })
    })

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "council",
        description: "совет нескольких моделей в этом чате [status|stop|resume|execute|help]",
        execute: (input) =>
          commandLock(input.sessionID).withPermits(1)(
            Effect.gen(function* () {
              const sessionID = input.sessionID
              const text = input.prompt.text.trim()
              if (!text || text === "help") return yield* notice(sessionID, HELP)
              const saved = yield* read(sessionID)
              if (text === "stop") {
                const current = active.get(sessionID)
                current?.controller.abort()
                if (current) {
                  yield* sessions.interrupt(sessionID, { resume: false })
                  yield* FiberMap.remove(jobs, sessionID)
                }
                const stopped = yield* read(sessionID)
                if (stopped) yield* recover(sessionID, stopped)
                return yield* notice(sessionID, "Совет остановлен. Исходные модель, агент и разрешения восстановлены.")
              }
              if (text === "status") {
                if (!saved) return yield* notice(sessionID, "В этой сессии ещё нет совета. " + HELP)
                if (!active.has(sessionID)) yield* recover(sessionID, saved)
                return yield* notice(sessionID, councilStatus(saved))
              }
              if (active.has(sessionID))
                return yield* Effect.fail(new Error("Совет уже работает в этой сессии. /council stop — остановить."))
              if (saved) yield* recover(sessionID, saved)
              yield* idle(sessionID)
              if (text === "execute") {
                if (!saved?.state.plan || saved.state.status !== "complete")
                  return yield* Effect.fail(new Error("Сначала завершите обсуждение и получите итоговый план."))
                if (saved.executionStarted)
                  return yield* Effect.fail(
                    new Error("Выполнение этого плана уже запускалось. Повторный запрос не отправлен."),
                  )
                saved.executionStarted = true
                yield* write(sessionID, saved)
                yield* sessions.switchAgent({ sessionID, agent: saved.original.agent })
                yield* sessions.switchModel({ sessionID, model: saved.original.model })
                yield* sessions.prompt({
                  sessionID,
                  text: `Пользователь явно запустил выполнение согласованного плана совета. Выполни план с обычными разрешениями сессии.\n\nЗадача: ${saved.state.task}\n\nПлан:\n${saved.state.plan}`,
                  metadata: { source: "council-execute", councilID: saved.state.id },
                })
                return
              }
              let next: SavedCouncil
              if (text === "resume") {
                if (!saved || saved.state.status === "complete" || saved.executionStarted)
                  return yield* Effect.fail(new Error("Нет прерванного обсуждения для продолжения."))
                next = saved
              } else {
                const run = yield* Effect.try({
                  try: () => Council.parseCouncilRun(text),
                  catch: () => new Error("Некорректная задача или состав совета. Выберите 2–4 разные модели."),
                })
                const raw = run ? undefined : yield* fs.readFileStringSafe(path.join(global.config, "council.json"))
                const config = yield* Effect.try({
                  try: () => run?.config ?? Council.validateCouncilConfig(JSON.parse(raw ?? "null")),
                  catch: () =>
                    new Error(
                      "Настройте council.json в каталоге конфигурации форка: 2–4 модели, synthesizer, rounds и maxTurns. Ключи API здесь не нужны.",
                    ),
                })
                const session = yield* sessions.get(sessionID)
                const selected = yield* agents.select(session.agent)
                const fallback = session.model ?? selected.info?.model
                const defaultModel = fallback ? undefined : yield* models.default()
                const model =
                  fallback ??
                  (defaultModel && Model.Ref.make({ providerID: defaultModel.providerID, id: defaultModel.id }))
                if (!model) return yield* Effect.fail(new Error("Сначала выберите исходную модель сессии."))
                next = {
                  state: Council.validateCouncilState({
                    version: 1,
                    id: `council_${crypto.randomUUID()}`,
                    config,
                    task: run?.task ?? text,
                    status: "running",
                    turns: [],
                  }),
                  original: { agent: selected.id, model, permissions: [...(session.permissions ?? [])] },
                  locked: false,
                  executionStarted: false,
                }
              }
              const available = yield* models.available()
              for (const member of next.state.config.participants)
                if (!available.some((model) => model.providerID === member.providerID && model.id === member.modelID))
                  return yield* Effect.fail(
                    new Error(
                      `Модель участника «${member.name}» недоступна. Настройте её профиль; запросы не отправлены.`,
                    ),
                  )
              next.locked = true
              yield* write(sessionID, next)
              yield* sessions.setPermissions({ sessionID, permissions: [...next.original.permissions, DENY] })
              yield* sessions.rename({ sessionID, title: `Совет: ${next.state.task.slice(0, 60)}` })
              yield* launch(sessionID, next)
            }),
          ),
      })
    })
  }),
})
