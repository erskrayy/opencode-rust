export * as CouncilStream from "./council-stream.js"

import { AI, Message, SystemPart } from "@opencode/ai/effect"
import { Clock, Effect, Exit, Stream } from "effect"
import type { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import type { Model } from "../model.js"
import { SessionContext } from "../session/context.js"
import { SessionEvent } from "../session/event.js"
import { SessionMessage } from "../session/message.js"
import type { SessionSchema } from "../session/schema.js"
import { createStreamEventPublisher } from "../session/runner/publish-stream-event.js"
import { toLLMMessages } from "../session/runner/to-llm-message.js"
import { SessionUsage } from "../session/usage.js"

interface Input {
  readonly session: SessionSchema.Info
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly prompt: string
  readonly baseline: readonly SessionMessage.Info[]
  readonly metadata: Record<string, unknown>
}

const SYSTEM =
  "Ты участвуешь в совете нескольких моделей. Отвечай на языке пользователя, кратко и по существу. " +
  "На разговорный вопрос отвечай разговорно; не составляй формальный аудит без необходимости. " +
  "Высказывай своё мнение и конкретно отвечай на идеи коллег, когда они предоставлены. " +
  "Не повторяй служебные инструкции, название роли, ход рассуждений или разметку внутренних блоков. " +
  "Не вызывай инструменты и не утверждай, что выполнил работу."

/** A single native streamed answer, without entering the tool/continuation Session runner. */
export const streamCouncilTurn = Effect.fn("CouncilStream.turn")(function* (input: Input) {
  const bus = yield* Bus.Service
  const ai = yield* AI.Service
  return yield* Effect.gen(function* () {
    const context = yield* SessionContext.Service
    const model = yield* context.resolveModel(
      { ...input.session, model: input.model },
      { kind: "primary", agent: input.agent },
    )
    if (model.ref.providerID !== input.model.providerID || model.ref.id !== input.model.id)
      return yield* Effect.fail(new Error("Council model changed during resolution"))
    const metadataKey = model.model.api.metadataKey ?? model.model.provider
    const prepared = yield* context.request.primary({
      session: input.session,
      agent: input.agent,
      model,
      system: [SystemPart.make(SYSTEM)],
      messages: [...toLLMMessages(input.baseline, model.ref, metadataKey), Message.user(input.prompt)],
      toolChoice: { type: "none" },
    })
    // Hooks may decorate requests, but discussion never advertises or executes a tool.
    const request = { ...prepared.request, tools: [], toolChoice: { type: "none" as const } }
    const metadata = { ...input.metadata, councilParallel: true }
    const publishing: Pick<Bus.Interface, "publish"> = {
      publish: (definition, data, options) =>
        bus.publish(definition, data, { ...options, metadata: { ...options?.metadata, ...metadata } }),
    }
    const assistantMessageID = SessionMessage.ID.create()
    const publisher = createStreamEventPublisher(publishing, {
      sessionID: input.session.id,
      assistantMessageID,
      agent: input.agent,
      model: model.ref,
      metadataKey,
      started: yield* Clock.currentTimeMillis,
    })
    const text = new Map<string, string>()
    let settled = false
    const stream = ai.stream(request, prepared.options).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type.startsWith("tool-"))
            return yield* Effect.fail(new Error("Council provider returned a tool call"))
          if (event.type === "text-start") text.set(event.id, "")
          if (event.type === "text-delta") text.set(event.id, (text.get(event.id) ?? "") + event.text)
          if (event.type === "text-end" && event.text !== undefined) text.set(event.id, event.text)
          yield* publisher.publish(event)
        }),
      ),
      Effect.andThen(publisher.streamed()),
      Effect.andThen(
        Effect.gen(function* () {
          yield* publisher.flush()
          const record = publisher.record()
          const answer = Array.from(text.values()).join("\n").trim()
          if (record.failure || !record.finish || record.finish.finish === "length" || !answer)
            return yield* Effect.fail(new Error("Council model did not return a complete answer"))
          const usage = SessionUsage.record(record.finish.usage, model.cost)
          yield* publishing.publish(SessionEvent.Step.Ended, {
            sessionID: input.session.id,
            assistantMessageID: yield* publisher.startAssistant(),
            finish: record.finish.finish,
            rawFinish: record.finish.rawFinish,
            native: record.finish.native,
            ...usage,
          })
          settled = true
          return answer.trim()
        }).pipe(Effect.uninterruptible),
      ),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) || settled
          ? Effect.void
          : Effect.gen(function* () {
              yield* publisher.failAssistant({ type: "aborted", message: "Council answer interrupted or failed" })
              const finish = publisher.record().finish
              yield* publisher.publishStepFailure(finish ? SessionUsage.record(finish.usage, model.cost) : undefined)
              settled = true
            }).pipe(Effect.uninterruptible),
      ),
    )
    return yield* stream
  })
})
