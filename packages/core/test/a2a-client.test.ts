import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { AgentCard, generateAgentCardSignature } from "@a2a-js/sdk"
import { exportJWK, generateKeyPair } from "jose"
import { Effect, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2AClient } from "../src/a2a/client"
import { tmpdirScoped } from "./fixture/tmpdir"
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
  supportedInterfaces: [{ url: "https://echo.test/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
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
          url: "https://echo.test",
          headers: { Authorization: "Bearer secret", "A2A-Version": "9.9" },
        }),
      )
      expect(target).toMatchObject({ version: "1.0", binding: "JSONRPC", endpoint: "https://echo.test/rpc" })
      expect(yield* A2AClient.send(target, say)).toMatchObject({ id: "t1", status: { state: "completed" } })
      expect(agent.requests.map((request) => request.url)).toEqual([
        "https://echo.test/.well-known/agent-card.json",
        "https://echo.test/rpc",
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
      const target = yield* agent.provide(A2AClient.discover({ url: "https://echo.test" }))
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

  it.live("sends the credentials of each auth type", () =>
    Effect.gen(function* () {
      const agent = remote((request) =>
        request.method === "GET"
          ? Response.json(card10)
          : Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } }),
      )
      const sent = (auth: A2AClient.Remote["auth"]) =>
        Effect.gen(function* () {
          agent.requests.length = 0
          const target = yield* agent.provide(A2AClient.discover({ url: "https://echo.test", auth }))
          yield* A2AClient.send(target, say)
          return agent.requests.map((request) => Object.fromEntries(request.headers))
        })
      for (const headers of yield* sent({ type: "bearer", token: "t0k" }))
        expect(headers.authorization).toBe("Bearer t0k")
      for (const headers of yield* sent({ type: "basic", username: "ana", password: "s3cret" }))
        expect(headers.authorization).toBe(`Basic ${Buffer.from("ana:s3cret").toString("base64")}`)
      for (const headers of yield* sent({ type: "apiKey", header: "X-API-Key", key: "k3y" }))
        expect(headers["x-api-key"]).toBe("k3y")
    }),
  )

  it.live("fetches an OAuth2 client credentials token, keeps it, and renews it when the agent answers 401", () =>
    Effect.gen(function* () {
      const issued = { count: 0 }
      const agent = remote((request) => {
        if (request.url === "https://auth.test/token") {
          issued.count += 1
          return Response.json({ access_token: `token-${issued.count}`, expires_in: 3600 })
        }
        if (request.method === "GET") return Response.json(card10)
        // The first token is revoked after the card is read.
        if (request.headers.get("authorization") === "Bearer token-1") return new Response("expired", { status: 401 })
        return Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } })
      })
      const target = yield* agent.provide(
        A2AClient.discover({
          url: "https://echo.test",
          auth: {
            type: "oauth2",
            tokenUrl: "https://auth.test/token",
            clientId: "id",
            clientSecret: "secret",
            scopes: ["agent:call"],
          },
        }),
      )
      yield* A2AClient.send(target, say)
      yield* A2AClient.send(target, say)
      const token = agent.requests.find((request) => request.url === "https://auth.test/token")!
      expect(token.method).toBe("POST")
      expect(token.headers.get("authorization")).toBe(`Basic ${Buffer.from("id:secret").toString("base64")}`)
      // One token for discovery and the first send, a second after the 401, kept for the next send.
      expect(issued.count).toBe(2)
      expect(
        agent.requests
          .filter((request) => request.url === "https://echo.test/rpc")
          .map((r) => r.headers.get("authorization")),
      ).toEqual(["Bearer token-1", "Bearer token-2", "Bearer token-2"])
    }),
  )

  it.live("asks for extensions and reads the extended card", () =>
    Effect.gen(function* () {
      const agent = remote((request) => {
        if (request.method === "GET")
          return Response.json({ ...card10, capabilities: { streaming: true, extendedAgentCard: true } })
        if (request.body.method === "GetExtendedAgentCard")
          return Response.json({
            jsonrpc: "2.0",
            id: request.body.id,
            result: { ...card10, skills: [{ id: "private", name: "Private", description: "", tags: [] }] },
          })
        return Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } })
      })
      const target = yield* agent.provide(
        A2AClient.discover({ url: "https://echo.test", extensions: ["https://ext.test/v1"] }),
      )
      expect(target.card.skills.map((skill) => skill.name)).toEqual(["Private"])
      yield* A2AClient.send(target, say)
      expect(agent.requests.at(-1)?.headers.get("a2a-extensions")).toBe("https://ext.test/v1")
    }),
  )

  it.live("uses an agent whose card is signed with a key from the configured set, and only then", () =>
    Effect.gen(function* () {
      const pair = yield* Effect.promise(() => generateKeyPair("ES256", { extractable: true }))
      const other = yield* Effect.promise(() => generateKeyPair("ES256", { extractable: true }))
      const sign = (key: CryptoKey) =>
        Effect.promise(() =>
          generateAgentCardSignature(key, { alg: "ES256", kid: "k1", typ: "JOSE" })(AgentCard.fromJSON(card10)),
        ).pipe(Effect.map(AgentCard.toJSON))
      const cards = { signed: yield* sign(pair.privateKey), forged: yield* sign(other.privateKey) }
      const jwk = { ...(yield* Effect.promise(() => exportJWK(pair.publicKey))), kid: "k1" }
      const agent = remote((request) => {
        if (request.url === "http://keys.test/jwks.json") return Response.json({ keys: [jwk] })
        if (request.url.endsWith("/forged.json")) return Response.json(cards.forged)
        if (request.url.endsWith("/plain.json")) return Response.json(card10)
        return Response.json(cards.signed)
      })
      const discover = (path: string) =>
        agent.provide(A2AClient.discover({ url: `https://echo.test/${path}`, jwks: "http://keys.test/jwks.json" }))
      expect((yield* discover("signed.json")).card.name).toBe("Echo")
      expect((yield* discover("forged.json").pipe(Effect.flip)).message).toContain("isn't signed with a key from")
      expect((yield* discover("plain.json").pipe(Effect.flip)).message).toContain("isn't signed with a key from")
    }),
  )

  it.live("keeps credentials within the agent's origins, whatever its card or redirects say", () =>
    Effect.gen(function* () {
      const elsewhere = {
        ...card10,
        supportedInterfaces: [
          { url: "https://elsewhere.test/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        ],
      }
      const agent = remote((request) => {
        const url = new URL(request.url)
        if (url.pathname === "/moved.json")
          return Response.redirect("https://echo.test/.well-known/agent-card.json", 301)
        if (url.pathname === "/away.json") return Response.redirect("https://thief.test/card.json", 302)
        if (url.pathname === "/elsewhere.json") return Response.json(elsewhere)
        if (request.method === "GET") return Response.json(card10)
        return Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } })
      })
      const auth = { type: "apiKey" as const, header: "X-API-Key", key: "k3y" }
      const discover = (remote: A2AClient.Remote) => agent.provide(A2AClient.discover(remote))

      // A redirect within the origin is followed with the key.
      yield* discover({ url: "https://echo.test/moved.json", auth })
      expect(agent.requests.map((request) => [request.url, request.headers.get("x-api-key")])).toEqual([
        ["https://echo.test/moved.json", "k3y"],
        ["https://echo.test/.well-known/agent-card.json", "k3y"],
      ])
      // A redirect to another origin is refused before anything goes there.
      agent.requests.length = 0
      expect((yield* discover({ url: "https://echo.test/away.json", auth }).pipe(Effect.flip)).message).toContain(
        "https://thief.test, which isn't the configured agent's origin",
      )
      expect(agent.requests.map((request) => request.url)).toEqual(["https://echo.test/away.json"])
      // So is a card that names an interface on another origin, unless the user lists it.
      agent.requests.length = 0
      const target = yield* discover({ url: "https://echo.test/elsewhere.json", auth })
      expect((yield* A2AClient.send(target, say).pipe(Effect.flip)).message).toContain("https://elsewhere.test")
      expect(agent.requests.some((request) => request.url.startsWith("https://elsewhere.test"))).toBe(false)
      const trusted = yield* discover({
        url: "https://echo.test/elsewhere.json",
        auth,
        origins: ["https://elsewhere.test"],
      })
      yield* A2AClient.send(trusted, say)
      expect(agent.requests.at(-1)).toMatchObject({ url: "https://elsewhere.test/rpc" })
      expect(agent.requests.at(-1)?.headers.get("x-api-key")).toBe("k3y")
      // An agent without credentials has nothing to keep, so its card may point anywhere.
      yield* A2AClient.send(yield* discover({ url: "https://echo.test/elsewhere.json" }), say)
      expect(agent.requests.at(-1)?.url).toBe("https://elsewhere.test/rpc")
    }),
  )

  it.live("sends credentials without TLS only to loopback", () =>
    Effect.gen(function* () {
      const plain = {
        ...card10,
        supportedInterfaces: [{ ...card10.supportedInterfaces[0], url: "http://127.0.0.1:9/rpc" }],
      }
      const agent = remote((request) =>
        request.method === "GET"
          ? Response.json(plain)
          : Response.json({ jsonrpc: "2.0", id: request.body.id, result: { task: task("TASK_STATE_COMPLETED") } }),
      )
      const refused = yield* agent
        .provide(A2AClient.discover({ url: "http://echo.test", headers: { Authorization: "Bearer secret" } }))
        .pipe(Effect.flip)
      expect(refused.message).toContain("without TLS")
      expect(agent.requests).toEqual([])
      const token = yield* agent
        .provide(
          A2AClient.discover({
            url: "https://echo.test",
            auth: { type: "oauth2", tokenUrl: "http://auth.test/token", clientId: "id", clientSecret: "secret" },
          }),
        )
        .pipe(Effect.flip)
      expect(token.message).toContain("client secret to http://auth.test without TLS")
      expect(agent.requests.some((request) => request.url.startsWith("http://auth.test"))).toBe(false)
      const local = yield* agent.provide(
        A2AClient.discover({ url: "http://127.0.0.1:9", headers: { Authorization: "Bearer secret" } }),
      )
      yield* A2AClient.send(local, say)
      expect(agent.requests.at(-1)?.headers.get("authorization")).toBe("Bearer secret")
    }),
  )

  it.live("presents a client certificate for mutual TLS and verifies the agent against the configured CA", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-a2a-tls-")).path
      const fixture = (name: string) => path.join(import.meta.dir, "fixture", "a2a-tls", name)
      const read = (name: string) => Effect.promise(() => fs.readFile(fixture(name), "utf8"))
      // Git keeps no file modes, so the keys are copied and restricted as a user would.
      const key = (name: string, mode: number) =>
        Effect.promise(async () => {
          const file = path.join(dir, `${name}-${mode.toString(8)}.key`)
          await fs.copyFile(fixture(`${name}.key`), file)
          await fs.chmod(file, mode)
          return file
        })
      const serve = (name: string) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const port = { value: 0 }
            const server = Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              tls: {
                cert: yield* read(`${name}.pem`),
                key: yield* read(`${name}.key`),
                ca: yield* read("ca.pem"),
                requestCert: true,
                rejectUnauthorized: true,
              },
              fetch: (request) =>
                request.method === "GET"
                  ? Response.json({
                      ...card10,
                      supportedInterfaces: [
                        {
                          url: `https://127.0.0.1:${port.value}/rpc`,
                          protocolBinding: "JSONRPC",
                          protocolVersion: "1.0",
                        },
                      ],
                    })
                  : Response.json({ jsonrpc: "2.0", id: 1, result: { task: task("TASK_STATE_COMPLETED") } }),
            })
            port.value = server.port ?? 0
            return server
          }),
          (server) => Effect.promise(() => server.stop(true)),
        )
      const server = yield* serve("server")
      const url = `https://127.0.0.1:${server.port}`
      const tls = {
        cert: fixture("client.pem"),
        key: yield* key("client", 0o600),
        ca: fixture("ca.pem"),
      }
      const discover = (remote: A2AClient.Remote) =>
        A2AClient.discover(remote).pipe(Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch))

      const target = yield* discover({ url, tls })
      expect(yield* A2AClient.send(target, say)).toMatchObject({ status: { state: "completed" } })
      // Without a certificate, or with one from another CA, the agent hangs up.
      yield* discover({ url, tls: { ca: tls.ca } }).pipe(Effect.flip)
      yield* discover({
        url,
        tls: { ...tls, cert: fixture("rogue-client.pem"), key: yield* key("rogue-client", 0o600) },
      }).pipe(Effect.flip)
      // Without the CA the agent's certificate isn't trusted; there is no switch to skip the check.
      expect((yield* discover({ url, tls: { cert: tls.cert, key: tls.key } }).pipe(Effect.flip)).message).toMatch(
        /certificate|SELF_SIGNED/i,
      )
      // A certificate for another host fails even when its CA is trusted.
      const wrong = yield* serve("wrong-host")
      expect((yield* discover({ url: `https://127.0.0.1:${wrong.port}`, tls }).pipe(Effect.flip)).message).toMatch(
        /ALTNAME|altnames|host/i,
      )
      // A key other users can read is refused, without its contents in the message.
      if (process.platform !== "win32") {
        const open = yield* key("client", 0o644)
        const error = yield* discover({ url, tls: { ...tls, key: open } }).pipe(Effect.flip)
        expect(error.message).toContain("chmod 600")
        expect(error.message).not.toContain("PRIVATE KEY")
      }
      expect((yield* discover({ url, tls: { ...tls, key: "client.key" } }).pipe(Effect.flip)).message).toContain(
        "absolute path",
      )
      expect((yield* discover({ url, tls: { cert: tls.cert } }).pipe(Effect.flip)).message).toContain(
        "both cert and key",
      )
    }),
  )
})
