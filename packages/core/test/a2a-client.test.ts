import { describe, expect } from "bun:test"
import { Effect, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2AClient } from "../src/a2a/client"
import { it } from "./lib/effect"

// A fake remote agent: each test answers requests with its own function and sees every request it got.
type Sent = {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: { method?: string; id?: unknown }
}
const remote = (answer: (request: Sent) => Response) => {
  const requests: Sent[] = []
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = {
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
      }
      requests.push(request)
      return answer(request)
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
  return { requests, provide }
}

const card10 = {
  name: "Echo",
  supportedInterfaces: [{ url: "http://echo.test/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: true },
}
const task = (state: string, text = "done") => ({
  id: "t1",
  contextId: "c1",
  status: { state },
  artifacts: [{ artifactId: "a", parts: [{ text }] }],
})
const sse = (frames: unknown[]) =>
  new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
const say = { parts: [{ type: "text" as const, text: "hi" }] }

describe("A2AClient", () => {
  it.live("reads the card at the well-known path and sends the configured headers with every request", () =>
    Effect.gen(function* () {
      const agent = remote((request) =>
        request.method === "GET"
          ? Response.json(card10)
          : Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } }),
      )
      const target = yield* agent.provide(
        A2AClient.discover({
          url: "http://echo.test",
          headers: { Authorization: "Bearer secret", "A2A-Version": "9.9" },
        }),
      )
      expect(target).toMatchObject({ version: "1.0", binding: "JSONRPC", endpoint: "http://echo.test/rpc" })
      expect(yield* A2AClient.send(target, say)).toMatchObject({ id: "t1", status: { state: "completed" } })
      expect(agent.requests.map((request) => request.url)).toEqual([
        "http://echo.test/.well-known/agent-card.json",
        "http://echo.test/rpc",
      ])
      // The configured headers reach the card request too; the protocol version stays the SDK's.
      for (const request of agent.requests) {
        expect(request.headers.get("authorization")).toBe("Bearer secret")
        expect(request.headers.get("a2a-version")).toBe("1.0")
      }
    }),
  )

  it.live("speaks 0.3 to an agent whose card is 0.3 only", () =>
    Effect.gen(function* () {
      const agent = remote((request) =>
        request.method === "GET"
          ? Response.json({
              name: "Legacy",
              description: "A Python a2a-sdk 0.3 agent",
              version: "1.0.0",
              protocolVersion: "0.3.0",
              url: "http://legacy.test/",
              preferredTransport: "JSONRPC",
              capabilities: {},
              defaultInputModes: ["text/plain"],
              defaultOutputModes: ["text/plain"],
              skills: [],
            })
          : Response.json({
              jsonrpc: "2.0",
              id: request.body.id,
              result: { kind: "message", messageId: "m1", role: "agent", parts: [{ kind: "text", text: "hello" }] },
            }),
      )
      const target = yield* agent.provide(A2AClient.discover({ url: "http://legacy.test/card.json" }))
      expect(target).toMatchObject({ version: "0.3", endpoint: "http://legacy.test/" })
      expect(yield* A2AClient.send(target, say)).toMatchObject({ role: "agent", parts: [{ text: "hello" }] })
      expect(agent.requests[0]?.url).toBe("http://legacy.test/card.json")
      expect(agent.requests[1]?.body).toMatchObject({
        method: "message/send",
        params: { configuration: { blocking: true } },
      })
    }),
  )

  // The SDK caps each stream event at 4 MB itself.
  it.live("cuts off an answer over 5 MB, and a stream event over 4 MB, but not a long stream", () =>
    Effect.gen(function* () {
      const big = "x".repeat(A2AClient.MAX_RESPONSE_BYTES)
      const agent = remote((request) => {
        if (request.method === "GET") return Response.json(card10)
        if (request.body.method === "SendMessage")
          return Response.json({
            jsonrpc: "2.0",
            id: request.body.id,
            result: { task: task("TASK_STATE_COMPLETED", big) },
          })
        // Seven events of 1 MB each, then the final status, or one event over the cap.
        const chunk = "y".repeat(1024 * 1024)
        const long = JSON.stringify(request.body).includes("long")
        return sse(
          long
            ? [
                ...Array.from({ length: 7 }, (_, index) => ({
                  jsonrpc: "2.0",
                  id: request.body.id,
                  result: {
                    artifactUpdate: {
                      taskId: "t1",
                      contextId: "c1",
                      append: index > 0,
                      artifact: { artifactId: "a", parts: [{ text: chunk }] },
                    },
                  },
                })),
                {
                  jsonrpc: "2.0",
                  id: request.body.id,
                  result: {
                    statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_COMPLETED" } },
                  },
                },
              ]
            : [{ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED", big) } }],
        )
      })
      const target = yield* agent.provide(A2AClient.discover({ url: "http://echo.test" }))
      const tooBig = yield* A2AClient.send(target, say).pipe(Effect.flip)
      expect(tooBig.message).toContain(`exceeds ${A2AClient.MAX_RESPONSE_BYTES} bytes`)
      const bigEvent = yield* A2AClient.stream(target, say).pipe(Stream.runCollect, Effect.flip)
      expect(bigEvent.message).toContain("exceeded the maximum allowed size")
      const events = Array.from(
        yield* A2AClient.stream(target, { parts: [{ type: "text", text: "long" }] }).pipe(Stream.runCollect),
      )
      expect(events).toHaveLength(8)
      expect(events.at(-1)).toMatchObject({ type: "status", status: { state: "completed" } })
    }),
  )
})
