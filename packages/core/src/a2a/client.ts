export * as A2AClient from "./client.js"

import {
  AgentCard,
  CancelTaskRequest,
  DeleteTaskPushNotificationConfigRequest,
  GetTaskRequest,
  ListTasksRequest,
  ListTasksResponse,
  Message,
  SendMessageRequest,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
  TaskPushNotificationConfig,
  verifyAgentCardSignature,
} from "@a2a-js/sdk"
import {
  type AuthenticationHandler,
  type Client,
  ClientFactory,
  createAuthenticatingFetchWithRetry,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  type RequestOptions,
  RestTransportFactory,
  ServiceParameters,
  withA2AExtensions,
} from "@a2a-js/sdk/client"
import { A2AError } from "@a2a-js/sdk/errors"
import { A2A } from "@opencode/schema/a2a"
import type { ConfigA2A } from "@opencode/schema/config/a2a"
import { Effect, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2ACodec } from "./codec.js"
import { A2AGuard } from "./guard.js"
import { A2AOidc } from "./oidc.js"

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
  /** Credentials for a security scheme of the card, also sent with every request. */
  readonly auth?: ConfigA2A.Auth
  /** A client certificate for mutual TLS, and a CA for an agent with a private one. */
  readonly tls?: ConfigA2A.Tls
  /** Origins besides the URL's that may receive the headers, credentials and client certificate. */
  readonly origins?: readonly string[]
  /** The signed-in user's tokens, for an `oidc` auth with the authorization code flow. */
  readonly signIn?: SignIn
  /** URIs of A2A extensions to ask the agent to use. */
  readonly extensions?: readonly string[]
  /** A JSON Web Key Set URL. When set, the card must be signed with one of its keys. */
  readonly jwks?: string
}

/** Access tokens from a browser sign-in, which OpenCode's credential store keeps and renews. */
export interface SignIn {
  /** The current access token, renewed when it is due; undefined until the user signs in. */
  readonly token: () => Promise<string | undefined>
  /** A token to replace one the agent refused, or undefined when only a new sign-in helps. */
  readonly renew: (rejected: string | undefined) => Promise<string | undefined>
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

/**
 * Reads the remote Agent Card, checks its signature when the agent has a trusted key set, and connects to the
 * interface it prefers. A card that offers an extended card is replaced by it when the agent answers with one.
 */
export const discover = Effect.fn("A2AClient.discover")(function* (
  remote: Remote,
): Effect.fn.Return<Target, RequestError> {
  const fetch = yield* FetchHttpClient.Fetch
  // One fetch for the card and the calls, so an OAuth2 token is shared between them.
  const access = yield* agentAccess(fetch, remote)
  const fetchImpl = access.fetch
  const resolver = new DefaultAgentCardResolver({ fetchImpl, legacyCompat })
  const resolved = yield* Effect.tryPromise({
    // A URL with a path is the card itself; a bare host gets the well-known path.
    try: () => (hasPath(remote.url) ? resolver.resolve(remote.url, "") : resolver.resolve(remote.url)),
    catch: (error) => toError(undefined, error),
  })
  // The resolver passes a 1.0 card without security schemes through as it came, so a round trip fills its defaults.
  const card = AgentCard.fromJSON(AgentCard.toJSON(resolved))
  const jwks = remote.jwks
  if (jwks)
    yield* Effect.tryPromise({
      try: () => verifyAgentCardSignature((kid) => trustedKey(fetch, jwks, kid))(card),
      catch: (error) => toError(card.name, error),
    }).pipe(
      Effect.mapError(
        (error) =>
          new RequestError({
            message: `${card.name}: the card isn't signed with a key from ${jwks}: ${error.message}`,
          }),
      ),
    )
  const target = yield* connectWith(access, remote, card)
  if (!card.capabilities?.extendedAgentCard) return target
  // The extended card may need credentials the user hasn't set yet; the public card still works without them.
  const extended = yield* call(target, (signal) => target.client.getAgentCard(options(target, signal))).pipe(
    Effect.map((value) => AgentCard.fromJSON(AgentCard.toJSON(value))),
    Effect.option,
  )
  return extended._tag === "Some" ? { ...target, card: extended.value } : target
})

/**
 * A client for a card already in hand, in the SDK's 1.0 shape. JSON-RPC is preferred, and a card that lists several
 * versions of a binding gets its 1.0 interface.
 */
export const connect: (remote: Remote, card: Card) => Effect.Effect<Target, RequestError> = Effect.fn(
  "A2AClient.connect",
)(function* (remote, card) {
  return yield* connectWith(yield* agentAccess(yield* FetchHttpClient.Fetch, remote), remote, card)
})

function connectWith(access: Access, remote: Remote, card: Card) {
  return Effect.gen(function* () {
    const fetchImpl = access.fetch
    // gRPC needs Node-only modules, so they load only for an agent that offers nothing else.
    const bindings = card.supportedInterfaces.map((item) => item.protocolBinding.toUpperCase())
    const grpc =
      bindings.includes("GRPC") && !bindings.some((binding) => binding === "JSONRPC" || binding === "HTTP+JSON")
    const transports = [
      new JsonRpcTransportFactory({ fetchImpl, legacyCompat }),
      new RestTransportFactory({ fetchImpl, legacyCompat }),
    ]
    if (grpc) {
      const { A2AGrpc } = yield* Effect.tryPromise({
        try: () => import("./grpc.js"),
        catch: (error) => toError(card.name, error),
      })
      transports.push(A2AGrpc.transport({ policy: access.policy, headers: access.headers }))
    }
    const factory = new ClientFactory({ transports, preferredTransports: ["JSONRPC"] })
    const client = yield* Effect.tryPromise({
      try: () => factory.createFromAgentCard(card),
      catch: (error) => toError(card.name, error),
    })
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
      version: client.protocolVersion.startsWith("0.") ? "0.3" : "1.0",
    } satisfies Target
  })
}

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
  const result = yield* call(target, (signal) => target.client.sendMessage(sendRequest(input), options(target, signal)))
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
  events(target, (signal) => target.client.sendMessageStream(sendRequest(input), options(target, signal)))

/**
 * Streams a running task's events. A 0.3 agent doesn't send the task first, so callers that need its current state
 * read it with `get`.
 */
export const subscribe = (target: Target, id: string) =>
  events(target, (signal) =>
    target.client.resubscribeTask(SubscribeToTaskRequest.fromJSON({ id }), options(target, signal)),
  )

export const get = Effect.fn("A2AClient.get")(function* (
  target: Target,
  input: { readonly id: string; readonly historyLength?: number },
) {
  const task = yield* call(target, (signal) =>
    target.client.getTask(GetTaskRequest.fromJSON(input), options(target, signal)),
  )
  return yield* decodeTask(target, Task.toJSON(task))
})

/** Asks the agent to cancel a task and returns the task as the agent left it. */
export const cancel = Effect.fn("A2AClient.cancel")(function* (target: Target, id: string) {
  const task = yield* call(target, (signal) =>
    target.client.cancelTask(CancelTaskRequest.fromJSON({ id }), options(target, signal)),
  )
  return yield* decodeTask(target, Task.toJSON(task))
})

/**
 * Asks the agent to push a task's updates to a webhook, which it calls with the token. The config takes the webhook's
 * ID, so it can be deleted without trusting the agent to echo one.
 */
export const watch = Effect.fn("A2AClient.watch")(function* (
  target: Target,
  input: { readonly taskId: string; readonly id: string; readonly url: string; readonly token: string },
) {
  yield* call(target, (signal) =>
    target.client.createTaskPushNotificationConfig(TaskPushNotificationConfig.fromJSON(input), options(target, signal)),
  )
})

/** Deletes a push config made with `watch`. */
export const unwatch = Effect.fn("A2AClient.unwatch")(function* (
  target: Target,
  input: { taskId: string; id: string },
) {
  yield* call(target, (signal) =>
    target.client.deleteTaskPushNotificationConfig(
      DeleteTaskPushNotificationConfigRequest.fromJSON(input),
      options(target, signal),
    ),
  )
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
  const response = yield* call(target, (signal) => target.client.listTasks(request, options(target, signal)))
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

/** Per-call SDK options: the abort signal, and the extensions the agent is asked to use. */
function options(target: Target, signal: AbortSignal): RequestOptions {
  return {
    signal,
    ...(target.extensions?.length
      ? { serviceParameters: ServiceParameters.create(withA2AExtensions(...target.extensions)) }
      : {}),
  }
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

interface Access {
  readonly fetch: typeof globalThis.fetch
  readonly policy: A2AGuard.Policy
  /** The configured headers and credentials, for a binding that doesn't go through `fetch`. */
  readonly headers: () => Promise<Record<string, string>>
}

/**
 * OpenCode's fetch with the agent's configured headers and credentials, which the SDK's call interceptors would not
 * add to the card request, and the response size cap. Headers the SDK sets, such as `A2A-Version`, win over
 * configured ones. Everything the user configured stays within the agent's origins, whatever the card says.
 */
function agentAccess(fetch: typeof globalThis.fetch, remote: Remote) {
  return Effect.tryPromise({
    try: () => A2AGuard.loadTls(remote.tls),
    catch: (error) => toError(remote.url, error),
  }).pipe(
    Effect.map((tls): Access => {
      const plain = limited(fetch)
      const policy = A2AGuard.policy(remote, tls)
      const guarded = A2AGuard.fetch(plain, policy)
      const configured = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(remote.headers)
          new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
          return guarded(input, { ...init, headers })
        },
        { preconnect: fetch.preconnect },
      )
      const auth = remote.auth ? authentication(remote.auth, remote.signIn, plain) : undefined
      return {
        policy,
        fetch: auth ? createAuthenticatingFetchWithRetry(configured, auth) : configured,
        headers: async () => ({ ...remote.headers, ...(auth ? await auth.headers() : {}) }),
      }
    }),
  )
}

/** OpenCode's fetch with the response size cap, and without Bun's request timeout. */
export function limited(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return Object.assign(
    async (input: string | URL | Request, init?: RequestInit) =>
      // Bun's fetch ends a request after five quiet minutes; a blocking send or a stream may wait longer.
      bounded(await fetch(input, { ...init, timeout: false } as BunFetchRequestInit)),
    { preconnect: fetch.preconnect },
  )
}

const TokenResponse = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number.pipe(Schema.optional) })

/**
 * The credentials for each request. A client credentials token, OAuth2 or OpenID, is fetched on first use, kept until
 * shortly before it expires, and fetched again when the agent answers 401. A signed-in user's token comes from the
 * credential store; without a sign-in the request goes out anonymous, and the agent decides.
 */
function authentication(
  auth: ConfigA2A.Auth,
  signIn: SignIn | undefined,
  fetch: typeof globalThis.fetch,
): AuthenticationHandler {
  if (auth.type === "oidc" && auth.flow !== "clientCredentials")
    return {
      headers: async () => bearer(await signIn?.token()),
      shouldRetryWithHeaders: async (request, response) => {
        if (response.status !== 401 || !signIn) return undefined
        const sent = new Headers(request.headers).get("authorization")?.replace(/^Bearer\s+/i, "")
        const renewed = await signIn.renew(sent)
        return renewed && renewed !== sent ? bearer(renewed) : undefined
      },
    }
  if (auth.type === "oauth2" || auth.type === "oidc") {
    const cache: { token?: Promise<{ readonly value: string; readonly expires: number }> } = {}
    const token = async (renew: boolean) => {
      const current = renew ? undefined : await cache.token?.catch(() => undefined)
      if (current && current.expires > Date.now()) return current.value
      cache.token =
        auth.type === "oauth2"
          ? requestToken(auth, fetch)
          : A2AOidc.clientCredentials(auth, fetch).then((body) => ({
              value: body.access_token,
              expires: Date.now() + ((body.expires_in ?? 3600) - 30) * 1000,
            }))
      return (await cache.token).value
    }
    return {
      headers: async () => bearer(await token(false)),
      shouldRetryWithHeaders: async (_, response) => (response.status === 401 ? bearer(await token(true)) : undefined),
    }
  }
  const headers: Record<string, string> =
    auth.type === "bearer"
      ? bearer(auth.token)
      : auth.type === "basic"
        ? { Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` }
        : { [auth.header]: auth.key }
  return { headers: async () => headers, shouldRetryWithHeaders: async () => undefined }
}

function bearer(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function requestToken(auth: Extract<ConfigA2A.Auth, { type: "oauth2" }>, fetch: typeof globalThis.fetch) {
  const url = new URL(auth.tokenUrl)
  if (url.protocol !== "https:" && !A2AGuard.isLoopback(url.hostname))
    throw new Error(`Refused to send the OAuth2 client secret to ${url.origin} without TLS; use https`)
  const response = await fetch(url, {
    method: "POST",
    // The client secret goes to the configured token endpoint only.
    redirect: "error",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(auth.clientId)}:${encodeURIComponent(auth.clientSecret)}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      ...(auth.scopes?.length ? { scope: auth.scopes.join(" ") } : {}),
    }),
  })
  if (!response.ok) throw new Error(`Could not get an OAuth2 token from ${auth.tokenUrl}: HTTP ${response.status}`)
  const body = Schema.decodeUnknownOption(TokenResponse)(await response.json().catch(() => undefined))
  if (body._tag === "None") throw new Error(`${auth.tokenUrl} sent no access_token`)
  // Renew a little before the token expires, so a request doesn't start with a token about to lapse.
  return { value: body.value.access_token, expires: Date.now() + ((body.value.expires_in ?? 3600) - 30) * 1000 }
}

const JsonWebKeySet = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })

/**
 * The key a card signature names, looked up only in the key set the user configured. The signature's own `jku` comes
 * from the card's author, so it is never followed.
 */
async function trustedKey(fetch: typeof globalThis.fetch, jwks: string, kid: string) {
  const response = await limited(fetch)(jwks, { headers: { accept: "application/json" } })
  if (!response.ok) throw new Error(`Could not read ${jwks}: HTTP ${response.status}`)
  const set = Schema.decodeUnknownOption(JsonWebKeySet)(await response.json().catch(() => undefined))
  const key = set._tag === "Some" ? set.value.keys.find((item) => item.kid === kid) : undefined
  if (!key) throw new Error(`${jwks} has no key ${kid}`)
  return key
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
