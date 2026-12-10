export * as A2APush from "./push.js"

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Clock, Context, Duration, Effect, Layer, Option, Queue, Schema, Scope, Semaphore, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

/**
 * Webhooks for A2A push notifications. Each task OpenCode follows gets its own registration: a random ID for the
 * webhook's path and a random token the agent sends back. A push is only a wake-up: its body names the task, which
 * must be the registration's, and the waiter then reads the task from the agent itself, so a push can neither forge
 * a result nor reach another task.
 */

/** Live registrations at most, so a stuck caller can't grow the table without bound. */
export const MAX_REGISTRATIONS = 256
/** A registration is forgotten this long after it was made, whatever its task does. */
export const TTL = Duration.hours(24)
/** Pushes one registration may deliver per second; more are answered 429. */
export const MAX_PER_SECOND = 10
/** Pushes read at once, across all registrations; more are answered 429. */
export const MAX_CONCURRENT = 32
/** The largest push body read. A2A pushes carry one stream event. */
export const MAX_BODY_BYTES = 1024 * 1024

export class FullError extends Schema.TaggedError<FullError>()("A2APush.FullError", {}) {
  override get message() {
    return `OpenCode already follows ${MAX_REGISTRATIONS} A2A tasks with push notifications`
  }
}

export interface Registration {
  /** The webhook's path segment. */
  readonly id: string
  /** The secret the agent sends back, as a bearer token or in X-A2A-Notification-Token. */
  readonly token: string
  /** Waits for the next push. Pushes that arrive while nobody waits collapse into one. */
  readonly next: Effect.Effect<void>
}

/** What a push got: accepted, or why it was refused. The route answers each with its own status. */
export type Outcome = "accepted" | "unauthorized" | "invalid" | "mismatch" | "tooLarge" | "limited"

export interface Interface {
  /** Registers a webhook for one task, removed when the scope closes. */
  readonly register: (taskId: string) => Effect.Effect<Registration, FullError, Scope.Scope>
  /** Checks a push's token before reading its body, then wakes the registration's waiter. */
  readonly receive: (input: {
    readonly id: string
    readonly token: string | undefined
    readonly body: Stream.Stream<Uint8Array, unknown>
  }) => Effect.Effect<Outcome>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/A2APush") {}

interface Entry {
  readonly taskId: string
  readonly hash: Buffer
  readonly expires: number
  readonly wake: Queue.Queue<void>
  window: { start: number; count: number }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const entries = new Map<string, Entry>()
    const reading = yield* Semaphore.make(MAX_CONCURRENT)
    const live = Effect.fnUntraced(function* (id: string) {
      const entry = entries.get(id)
      if (!entry) return undefined
      if (entry.expires > (yield* Clock.currentTimeMillis)) return entry
      entries.delete(id)
      return undefined
    })

    const register = Effect.fn("A2APush.register")(function* (taskId: string) {
      const now = yield* Clock.currentTimeMillis
      for (const [id, entry] of entries) if (entry.expires <= now) entries.delete(id)
      if (entries.size >= MAX_REGISTRATIONS) return yield* new FullError()
      const id = randomBytes(16).toString("base64url")
      const token = randomBytes(32).toString("base64url")
      const wake = yield* Queue.sliding<void>(1)
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          entries.set(id, {
            taskId,
            hash: digest(token),
            expires: now + Duration.toMillis(TTL),
            wake,
            window: { start: 0, count: 0 },
          }),
        ),
        () => Effect.sync(() => entries.delete(id)),
      )
      return { id, token, next: Queue.take(wake).pipe(Effect.asVoid) }
    })

    const receive = Effect.fn("A2APush.receive")(function* (input: Parameters<Interface["receive"]>[0]) {
      const entry = yield* live(input.id)
      // Unknown IDs and wrong tokens look the same, so a caller learns nothing about which IDs exist.
      if (!entry || input.token === undefined || !timingSafeEqual(entry.hash, digest(input.token)))
        return "unauthorized" as const
      const now = yield* Clock.currentTimeMillis
      if (now - entry.window.start >= 1000) entry.window = { start: now, count: 0 }
      entry.window.count++
      if (entry.window.count > MAX_PER_SECOND) return "limited" as const
      const read = yield* Semaphore.withPermitsIfAvailable(reading, 1)(readBody(input.body))
      if (Option.isNone(read)) return "limited" as const
      if (read.value === "tooLarge") return "tooLarge" as const
      const taskId = Schema.decodeUnknownOption(Schema.fromJsonString(Body))(read.value).pipe(
        Option.flatMapNullishOr(pushedTaskId),
      )
      if (Option.isNone(taskId)) return "invalid" as const
      if (taskId.value !== entry.taskId) return "mismatch" as const
      yield* Queue.offer(entry.wake, undefined)
      return "accepted" as const
    })

    return Service.of({ register, receive })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })

// The task a push is about. 1.0 sends a StreamResponse, one member set; 0.3 sends the task or event itself.
const Body = Schema.Struct({
  task: Schema.Struct({ id: Schema.String }).pipe(Schema.optional),
  statusUpdate: Schema.Struct({ taskId: Schema.String }).pipe(Schema.optional),
  artifactUpdate: Schema.Struct({ taskId: Schema.String }).pipe(Schema.optional),
  message: Schema.Struct({ taskId: Schema.String.pipe(Schema.optional) }).pipe(Schema.optional),
  kind: Schema.String.pipe(Schema.optional),
  id: Schema.String.pipe(Schema.optional),
  taskId: Schema.String.pipe(Schema.optional),
})

function pushedTaskId(body: typeof Body.Type) {
  return (
    body.task?.id ??
    body.statusUpdate?.taskId ??
    body.artifactUpdate?.taskId ??
    body.message?.taskId ??
    body.taskId ??
    (body.kind === "task" ? body.id : undefined)
  )
}

function digest(token: string) {
  return createHash("sha256").update(token).digest()
}

/** The body as text, or "tooLarge" as soon as it passes the cap. A body that fails to arrive reads as empty. */
function readBody(body: Stream.Stream<Uint8Array, unknown>) {
  return body.pipe(
    Stream.runFoldEffect(
      () => ({ size: 0, chunks: [] as Uint8Array[] }),
      (read, chunk) =>
        read.size + chunk.byteLength > MAX_BODY_BYTES
          ? Effect.fail("tooLarge" as const)
          : Effect.succeed({ size: read.size + chunk.byteLength, chunks: [...read.chunks, chunk] }),
    ),
    Effect.map((read) => Buffer.concat(read.chunks).toString("utf8")),
    Effect.catch((error) => Effect.succeed(error === "tooLarge" ? ("tooLarge" as const) : "")),
  )
}
