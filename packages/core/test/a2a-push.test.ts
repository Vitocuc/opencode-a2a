import { describe, expect } from "bun:test"
import { Effect, Exit, Fiber, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { A2APush } from "@opencode/core/a2a/push"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([A2APush.node])))

const body = (value: unknown) => Stream.make(new TextEncoder().encode(JSON.stringify(value)))
const status = (taskId: string) => body({ statusUpdate: { taskId, status: { state: "TASK_STATE_COMPLETED" } } })

const receive = (input: { id: string; token: string | undefined; body?: Stream.Stream<Uint8Array> }) =>
  A2APush.Service.use((pushes) => pushes.receive({ ...input, body: input.body ?? status("task-1") }))

const register = (taskId = "task-1") => A2APush.Service.use((pushes) => pushes.register(taskId))

describe("A2APush", () => {
  it.effect("wakes the waiter for a push with the webhook's token and the task's ID", () =>
    Effect.gen(function* () {
      const registration = yield* register()
      const waiting = yield* registration.next.pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* receive({ id: registration.id, token: registration.token })).toBe("accepted")
      yield* Fiber.join(waiting)
      // 1.0 sends a StreamResponse; 0.3 sends the task or event itself.
      for (const pushed of [
        { task: { id: "task-1" } },
        { artifactUpdate: { taskId: "task-1" } },
        { kind: "task", id: "task-1" },
        { kind: "status-update", taskId: "task-1" },
      ])
        expect(yield* receive({ id: registration.id, token: registration.token, body: body(pushed) })).toBe("accepted")
      // Pushes nobody waited for collapse into one wake-up.
      yield* registration.next
      const again = yield* registration.next.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(again.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(again)
    }).pipe(Effect.scoped),
  )

  it.effect("refuses a missing or wrong token, an unknown webhook and another task", () =>
    Effect.gen(function* () {
      const registration = yield* register()
      const other = yield* register("task-2")
      expect(yield* receive({ id: registration.id, token: undefined })).toBe("unauthorized")
      expect(yield* receive({ id: registration.id, token: "wrong" })).toBe("unauthorized")
      expect(yield* receive({ id: registration.id, token: other.token })).toBe("unauthorized")
      expect(yield* receive({ id: "unknown", token: registration.token })).toBe("unauthorized")
      expect(yield* receive({ id: registration.id, token: registration.token, body: status("task-2") })).toBe(
        "mismatch",
      )
      expect(
        yield* receive({ id: registration.id, token: registration.token, body: Stream.make(new Uint8Array([123])) }),
      ).toBe("invalid")
      expect(yield* receive({ id: registration.id, token: registration.token, body: body({ kind: "task" }) })).toBe(
        "invalid",
      )
    }).pipe(Effect.scoped),
  )

  it.effect("caps the body and the pushes per second", () =>
    Effect.gen(function* () {
      const registration = yield* register()
      const large = Stream.make(new Uint8Array(A2APush.MAX_BODY_BYTES), new Uint8Array(1))
      expect(yield* receive({ id: registration.id, token: registration.token, body: large })).toBe("tooLarge")
      const outcomes = yield* Effect.forEach(Array.from({ length: A2APush.MAX_PER_SECOND }), () =>
        receive({ id: registration.id, token: registration.token }),
      )
      // The oversized push counted too.
      expect(outcomes.filter((outcome) => outcome === "accepted")).toHaveLength(A2APush.MAX_PER_SECOND - 1)
      expect(outcomes.at(-1)).toBe("limited")
      yield* TestClock.adjust("1 second")
      expect(yield* receive({ id: registration.id, token: registration.token })).toBe("accepted")
    }).pipe(Effect.scoped),
  )

  it.effect("reads a bounded number of push bodies at once", () =>
    Effect.gen(function* () {
      // Each webhook takes MAX_PER_SECOND pushes a second, so the slow bodies are spread over several.
      const registrations = yield* Effect.forEach(Array.from({ length: 4 }), () => register())
      const slow = yield* Effect.forEach(Array.from({ length: A2APush.MAX_CONCURRENT }), (_, index) => {
        const registration = registrations[index % registrations.length]!
        return receive({ id: registration.id, token: registration.token, body: Stream.never }).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
      })
      const spare = yield* register()
      expect(yield* receive({ id: spare.id, token: spare.token })).toBe("limited")
      yield* Effect.forEach(slow, Fiber.interrupt)
      expect(yield* receive({ id: spare.id, token: spare.token })).toBe("accepted")
    }).pipe(Effect.scoped),
  )

  it.effect("forgets a webhook when its scope closes or its time is up, and caps how many are live", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const closed = yield* register().pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      expect(yield* receive({ id: closed.id, token: closed.token })).toBe("unauthorized")

      const expiring = yield* register()
      yield* TestClock.adjust(A2APush.TTL)
      expect(yield* receive({ id: expiring.id, token: expiring.token })).toBe("unauthorized")

      yield* Effect.forEach(Array.from({ length: A2APush.MAX_REGISTRATIONS }), () => register())
      const full = yield* register().pipe(Effect.flip)
      expect(full._tag).toBe("A2APush.FullError")
    }).pipe(Effect.scoped),
  )
})
