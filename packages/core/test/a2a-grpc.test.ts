import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { AgentCard } from "@a2a-js/sdk"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2AClient } from "../src/a2a/client"
import { A2AGrpc } from "../src/a2a/grpc"
import { grpcAgent, tlsFixture } from "./fixture/a2a-grpc-agent"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const say = { parts: [{ type: "text" as const, text: "hi" }] }

// No HTTP request is expected: the card is in hand and the calls go over gRPC.
const connect = (remote: A2AClient.Remote, card: A2AClient.Card) =>
  A2AClient.connect(remote, card).pipe(
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(async () => new Response("unexpected HTTP request", { status: 500 }), {
        preconnect: fetch.preconnect,
      }),
    ),
  )

const withInterface = (card: A2AClient.Card, url: string) =>
  AgentCard.fromJSON({
    ...(AgentCard.toJSON(card) as object),
    supportedInterfaces: [{ url, protocolBinding: "GRPC", protocolVersion: "1.0" }],
  })

// Git keeps no file modes, so the client key is copied and restricted as a user would.
const clientTls = Effect.gen(function* () {
  const dir = (yield* tmpdirScoped("opencode-a2a-grpc-")).path
  const key = path.join(dir, "client.key")
  yield* Effect.promise(async () => {
    await fs.copyFile(tlsFixture("client.key"), key)
    await fs.chmod(key, 0o600)
  })
  return { cert: tlsFixture("client.pem"), key, ca: tlsFixture("ca.pem") }
})

describe("A2A over gRPC", () => {
  it.live("talks to an agent over TLS with a client certificate, and sends its credentials as metadata", () =>
    Effect.gen(function* () {
      const agent = yield* grpcAgent({ tls: "server" })
      const tls = yield* clientTls
      const url = `https://localhost:${agent.port}`
      const target = yield* connect(
        { url, tls, auth: { type: "bearer", token: "t0k" }, headers: { "X-Tenant": "a" } },
        agent.card,
      )
      expect(target).toMatchObject({ binding: "GRPC", version: "1.0" })
      expect(yield* A2AClient.send(target, say)).toMatchObject({ parts: [{ type: "text", text: "echo: hi" }] })
      expect(agent.metadata.at(-1)?.get("authorization")).toEqual(["Bearer t0k"])
      expect(agent.metadata.at(-1)?.get("x-tenant")).toEqual(["a"])
    }),
  )

  it.live("fails without a client certificate, a trusted CA, or the right host name", () =>
    Effect.gen(function* () {
      const agent = yield* grpcAgent({ tls: "server" })
      const tls = yield* clientTls
      const url = `https://localhost:${agent.port}`
      const call = (remote: A2AClient.Remote, card = agent.card) =>
        connect(remote, card).pipe(
          Effect.flatMap((target) => A2AClient.send(target, say)),
          Effect.flip,
          Effect.map((error) => error.message),
        )
      // The agent hangs up on a client without a certificate.
      expect(yield* call({ url, tls: { ca: tls.ca } })).toContain("CERTIFICATE_REQUIRED")
      // Without the test CA, the agent's certificate isn't trusted; there is no switch to skip the check.
      expect(yield* call({ url, tls: { cert: tls.cert, key: tls.key } })).toContain("self signed certificate")
      const wrong = yield* grpcAgent({ tls: "wrong-host" })
      const error = yield* call({ url: `https://localhost:${wrong.port}`, tls }, wrong.card)
      expect(error).toContain("ERR_TLS_CERT_ALTNAME_INVALID")
      expect(error).not.toContain("PRIVATE KEY")
      expect(agent.metadata).toEqual([])
      expect(wrong.metadata).toEqual([])
    }),
  )

  it.live("opens plaintext channels only to loopback", () =>
    Effect.gen(function* () {
      const agent = yield* grpcAgent()
      const local = yield* connect({ url: `http://127.0.0.1:${agent.port}` }, agent.card)
      expect(yield* A2AClient.send(local, say)).toMatchObject({ parts: [{ text: "echo: hi" }] })
      for (const url of ["http://agent.example:50051", "grpc://10.0.0.5:50051"]) {
        const refused = yield* connect({ url: "https://agent.example" }, withInterface(agent.card, url)).pipe(
          Effect.flatMap((target) => A2AClient.send(target, say)),
          Effect.flip,
        )
        expect(refused.message).toContain("without TLS")
      }
    }),
  )

  it.live("keeps credentials to the configured host, and caps each message", () =>
    Effect.gen(function* () {
      const agent = yield* grpcAgent({ reply: (text) => (text === "big" ? "x".repeat(5 * 1024 * 1024) : text) })
      const elsewhere = yield* connect(
        { url: "https://echo.test", auth: { type: "bearer", token: "t0k" } },
        agent.card,
      ).pipe(
        Effect.flatMap((target) => A2AClient.send(target, say)),
        Effect.flip,
      )
      expect(elsewhere.message).toContain("isn't the configured agent's host")
      expect(agent.metadata).toEqual([])
      const target = yield* connect({ url: `http://127.0.0.1:${agent.port}` }, agent.card)
      const big = yield* A2AClient.send(target, { parts: [{ type: "text", text: "big" }] }).pipe(Effect.flip)
      expect(big.message).toMatch(/larger than max/i)
    }),
  )

  it.live("reads a card's gRPC URL", () =>
    Effect.sync(() => {
      expect(A2AGrpc.parse("agent.example:50051")).toEqual({
        secure: true,
        hostname: "agent.example",
        address: "agent.example:50051",
      })
      expect(A2AGrpc.parse("https://agent.example/a2a/grpc")).toMatchObject({
        secure: true,
        address: "agent.example:443",
      })
      expect(A2AGrpc.parse("grpc://127.0.0.1:9000")).toMatchObject({ secure: false, address: "127.0.0.1:9000" })
      expect(A2AGrpc.parse("http://[::1]:9000")).toMatchObject({ secure: false, hostname: "[::1]" })
      expect(() => A2AGrpc.parse("ftp://agent.example")).toThrow("isn't a gRPC address")
    }),
  )
})
