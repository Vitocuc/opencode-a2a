export * as A2AClient from "./client.js"

import {
  AgentCard,
  CancelTaskRequest,
  GetTaskRequest,
  ListTasksRequest,
  ListTasksResponse,
  Message,
  SendMessageRequest,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
} from "@a2a-js/sdk"
import {
  type Client,
  ClientFactory,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from "@a2a-js/sdk/client"
import { A2AError } from "@a2a-js/sdk/errors"
import { A2A } from "@opencode/schema/a2a"
import { Effect, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2ACodec } from "./codec.js"

/**
 * OpenCode's A2A client: a thin Effect wrapper around `@a2a-js/sdk`'s client, which speaks 1.0 and, through its
 * compatibility layer, 0.3, over JSON-RPC or HTTP+JSON. Values cross the SDK boundary as 1.0 wire JSON: requests are
 * written by `A2ACodec` and read with the SDK's `fromJSON`, and results leave through `toJSON` back into `A2ACodec`'s
 * model. Building the SDK's protobuf shapes by hand would mis-encode any field left out.
 */

export class RequestError extends Schema.TaggedError<RequestError>()("A2AClient.RequestError", {
  message: Schema.String,
  /** The A2A error reason, such as `TASK_NOT_FOUND` or `TASK_NOT_CANCELABLE`, when the remote sent one. */
  reason: Schema.String.pipe(Schema.optional),
}) {}

/** Cards and answers come from remote agents, so a body is read up to this size. */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

export interface Remote {
  /** An Agent Card URL, or a base URL whose card is at `/.well-known/agent-card.json`. */
  readonly url: string
  /** Sent with every request to the agent, the card's included. */
  readonly headers?: Readonly<Record<string, string>>
}

/** An Agent Card in the SDK's 1.0 shape; a 0.3 card is translated into it. */
export type Card = AgentCard

export interface Target extends Remote {
  readonly card: Card
  readonly client: Client
  /** The interface the client sends to. */
  readonly endpoint: string
  readonly binding: string
  readonly version: A2ACodec.Version
}

/** Reads the remote Agent Card and connects to the interface it prefers. */
export const discover = Effect.fn("A2AClient.discover")(function* (
  remote: Remote,
): Effect.fn.Return<Target, RequestError> {
  const resolver = new DefaultAgentCardResolver({
    fetchImpl: wrapFetch(yield* FetchHttpClient.Fetch, remote),
    legacyCompat,
  })
  const card = yield* Effect.tryPromise({
    // A URL with a path is the card itself; a bare host gets the well-known path.
    try: () => (hasPath(remote.url) ? resolver.resolve(remote.url, "") : resolver.resolve(remote.url)),
    catch: (error) => toError(undefined, error),
  })
  // The resolver passes a 1.0 card without security schemes through as it came, so a round trip fills its defaults.
  return yield* connect(remote, AgentCard.fromJSON(AgentCard.toJSON(card)))
})

/**
 * A client for a card already in hand, in the SDK's 1.0 shape. JSON-RPC is preferred, and a card that lists several
 * versions of a binding gets its 1.0 interface.
 */
export const connect: (remote: Remote, card: Card) => Effect.Effect<Target, RequestError> = Effect.fn(
  "A2AClient.connect",
)(function* (remote, card) {
  const fetchImpl = wrapFetch(yield* FetchHttpClient.Fetch, remote)
  const factory = new ClientFactory({
    transports: [
      new JsonRpcTransportFactory({ fetchImpl, legacyCompat }),
      new RestTransportFactory({ fetchImpl, legacyCompat }),
    ],
    preferredTransports: ["JSONRPC"],
  })
  const client = yield* Effect.tryPromise({
    try: () => factory.createFromAgentCard(card),
    catch: (error) => toError(card.name, error),
  })
  const version = client.protocolVersion.startsWith("0.") ? "0.3" : "1.0"
  const binding = client.transport.protocolName
  const selected = card.supportedInterfaces.filter(
    (item) => item.protocolBinding.toUpperCase() === binding.toUpperCase(),
  )
  return {
    ...remote,
    card,
    client,
    endpoint: (selected.find((item) => item.protocolVersion === client.protocolVersion) ?? selected[0])?.url ?? "",
    binding,
    version,
  } satisfies Target
})

export interface SendInput {
  /** The message to send; its `messageId` and `role` are set here. */
  readonly parts: readonly A2ACodec.Part[]
  readonly contextId?: string
  readonly taskId?: string
  /** Media types the caller can use, most preferred first. */
  readonly acceptedOutputModes?: readonly string[]
  /** Answer as soon as the task exists rather than when it settles. */
  readonly returnImmediately?: boolean
}

/** Sends a message and returns the agent's answer: a reply message or the task. Blocks until it settles by default. */
export const send = Effect.fn("A2AClient.send")(function* (target: Target, input: SendInput) {
  const result = yield* call(target, (signal) => target.client.sendMessage(sendRequest(input), { signal }))
  const event = yield* decodeEvent(
    target,
    "messageId" in result ? { message: Message.toJSON(result) } : { task: Task.toJSON(result) },
  )
  if (event.type === "message") return event.message
  if (event.type === "task") return event.task
  return yield* new RequestError({ message: `${target.card.name} sent a ${event.type} event as a send result` })
})

/**
 * Sends a message and streams the task's events until it settles. An agent whose card doesn't offer streaming
 * answers with one event, from a blocking send.
 */
export const stream = (target: Target, input: SendInput) =>
  events(target, (signal) => target.client.sendMessageStream(sendRequest(input), { signal }))

/**
 * Streams a running task's events. A 0.3 agent doesn't send the task first, so callers that need its current state
 * read it with `get`.
 */
export const subscribe = (target: Target, id: string) =>
  events(target, (signal) => target.client.resubscribeTask(SubscribeToTaskRequest.fromJSON({ id }), { signal }))

export const get = Effect.fn("A2AClient.get")(function* (
  target: Target,
  input: { readonly id: string; readonly historyLength?: number },
) {
  const task = yield* call(target, (signal) => target.client.getTask(GetTaskRequest.fromJSON(input), { signal }))
  return yield* decodeTask(target, Task.toJSON(task))
})

/** Asks the agent to cancel a task and returns the task as the agent left it. */
export const cancel = Effect.fn("A2AClient.cancel")(function* (target: Target, id: string) {
  const task = yield* call(target, (signal) => target.client.cancelTask(CancelTaskRequest.fromJSON({ id }), { signal }))
  return yield* decodeTask(target, Task.toJSON(task))
})

export interface ListInput {
  readonly contextId?: string
  readonly state?: A2ACodec.State
  readonly pageSize?: number
  readonly pageToken?: string
  readonly historyLength?: number
  readonly includeArtifacts?: boolean
}

const ListResult = Schema.Struct({
  tasks: Schema.Array(A2A.WireTask).pipe(Schema.optional),
  nextPageToken: Schema.String.pipe(Schema.optional),
  totalSize: Schema.Number.pipe(Schema.optional),
})

/** Lists the agent's tasks, newest first. 0.3 defines no list method, so 0.3 agents refuse it. */
export const list = Effect.fn("A2AClient.list")(function* (target: Target, input: ListInput) {
  const request = ListTasksRequest.fromJSON({
    ...input,
    state: undefined,
    ...(input.state ? { status: A2ACodec.encodeState("1.0", input.state) } : {}),
  })
  const response = yield* call(target, (signal) => target.client.listTasks(request, { signal }))
  const decoded = yield* Schema.decodeUnknownEffect(ListResult)(ListTasksResponse.toJSON(response)).pipe(
    Effect.mapError(() => new RequestError({ message: `${target.card.name} sent an invalid task list` })),
  )
  return {
    tasks: (decoded.tasks ?? []).map(A2ACodec.normalizeTask),
    nextPageToken: decoded.nextPageToken || undefined,
    totalSize: decoded.totalSize,
  }
})

const legacyCompat = { enabled: true }

function sendRequest(input: SendInput) {
  const message: A2ACodec.Message = {
    messageId: crypto.randomUUID(),
    role: "user",
    parts: input.parts,
    contextId: input.contextId,
    taskId: input.taskId,
  }
  return SendMessageRequest.fromJSON({
    message: A2ACodec.encodeMessage("1.0", message),
    configuration: {
      acceptedOutputModes: input.acceptedOutputModes ?? [],
      returnImmediately: input.returnImmediately ?? false,
    },
  })
}

function call<A>(target: Target, run: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (error) => toError(target.card.name, error) })
}

/** Events of one SDK stream, which is aborted when the Effect stream ends early or is interrupted. */
function events(target: Target, open: (signal: AbortSignal) => AsyncIterable<StreamResponse>) {
  return Stream.unwrap(
    Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller) => Effect.sync(() => controller.abort()),
    ).pipe(
      Effect.map((controller) =>
        Stream.fromAsyncIterable(open(controller.signal), (error) => toError(target.card.name, error)),
      ),
    ),
  ).pipe(Stream.mapEffect((event) => decodeEvent(target, StreamResponse.toJSON(event))))
}

function decodeEvent(target: Target, json: unknown) {
  return Schema.decodeUnknownEffect(A2A.WireResult)(json).pipe(
    Effect.map(A2ACodec.normalizeResult),
    Effect.mapError(() => new RequestError({ message: `${target.card.name} sent an invalid result` })),
  )
}

function decodeTask(target: Target, json: unknown) {
  return Schema.decodeUnknownEffect(A2A.WireTask)(json).pipe(
    Effect.map(A2ACodec.normalizeTask),
    Effect.mapError(() => new RequestError({ message: `${target.card.name} sent an invalid task` })),
  )
}

/**
 * OpenCode's fetch with the agent's configured headers, which the SDK's call interceptors would not add to the card
 * request, and the response size cap. Headers the SDK sets, such as `A2A-Version`, win over configured ones.
 */
function wrapFetch(fetch: typeof globalThis.fetch, remote: Remote): typeof globalThis.fetch {
  return Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(remote.headers)
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      // Bun's fetch ends a request after five quiet minutes; a blocking send or a stream may wait longer.
      return bounded(await fetch(input, { ...init, headers, timeout: false } as BunFetchRequestInit))
    },
    { preconnect: fetch.preconnect },
  )
}

/**
 * The response with its body cut off past `MAX_RESPONSE_BYTES`. An event stream may stay open for as long as the task
 * runs, so it is left whole: the SDK caps each of its events at 4 MB itself.
 */
function bounded(response: Response) {
  const tooLarge = () => new RequestError({ message: `Response exceeds ${MAX_RESPONSE_BYTES} bytes` })
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw tooLarge()
  if (!response.body || response.headers.get("content-type")?.includes("text/event-stream")) return response
  const read = { bytes: 0 }
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        read.bytes += chunk.byteLength
        if (read.bytes > MAX_RESPONSE_BYTES) return controller.error(tooLarge())
        controller.enqueue(chunk)
      },
    }),
  )
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function hasPath(url: string) {
  const parsed = new URL(url)
  return parsed.pathname !== "/" && parsed.pathname !== ""
}

function toError(agent: string | undefined, error: unknown) {
  if (error instanceof RequestError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new RequestError({
    message: agent ? `${agent}: ${message}` : message,
    ...(error instanceof A2AError ? { reason: error.reason } : {}),
  })
}
