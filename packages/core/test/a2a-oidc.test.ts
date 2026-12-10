import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { A2AClient } from "../src/a2a/client"
import { A2AOidc } from "../src/a2a/oidc"
import { Integration } from "../src/integration"
import { provider } from "./fixture/a2a-oidc-provider"
import { it } from "./lib/effect"

const config = (issuer: string): A2AOidc.Config => ({ type: "oidc", issuer, clientId: "client-1" })
const methodID = Integration.MethodID.make("a2a_test")

// The browser's part: open the authorization URL, which the provider redirects to the local callback.
const signIn = (issuer: string, overrides: Partial<A2AOidc.Config> = {}) =>
  Effect.gen(function* () {
    const started = yield* A2AOidc.authorize({
      name: "echo",
      config: { ...config(issuer), ...overrides },
      methodID,
      fetch: globalThis.fetch,
    })
    const page = yield* Effect.promise(() => fetch(started.url))
    return { started, page, credential: yield* started.callback.pipe(Effect.result) }
  })

describe("A2AOidc", () => {
  it.live("signs in with PKCE and keeps the tokens with the issuer they came from", () =>
    Effect.gen(function* () {
      const idp = yield* provider
      const result = yield* Effect.scoped(signIn(idp.issuer))
      expect(result.page.status).toBe(200)
      const authorization = new URL(result.started.url)
      expect(authorization.searchParams.get("code_challenge_method")).toBe("S256")
      expect(authorization.searchParams.get("scope")).toBe("openid")
      expect(authorization.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      expect(result.credential).toMatchObject({
        _tag: "Success",
        success: { access: "access-1", refresh: "refresh-1", metadata: { issuer: idp.issuer, subject: "ana" } },
      })
      if (result.credential._tag !== "Success") return
      // A refresh goes to the same issuer; once the config names another, a new sign-in is needed.
      const renewed = yield* A2AOidc.refresh(config(idp.issuer), result.credential.success, globalThis.fetch)
      expect(renewed).toMatchObject({ access: "access-2", refresh: "refresh-1" })
      const other = yield* provider
      const moved = yield* A2AOidc.refresh(config(other.issuer), result.credential.success, globalThis.fetch).pipe(
        Effect.flip,
      )
      expect(moved.message).toContain("Sign in again")
      expect(other.grants).toEqual([])
    }),
  )

  it.live("refuses an ID token for another client, past its expiry, or for another sign-in", () =>
    Effect.gen(function* () {
      const idp = yield* provider
      const failure = (setup: () => void) =>
        Effect.gen(function* () {
          setup()
          const result = yield* Effect.scoped(signIn(idp.issuer))
          expect(result.page.status).toBe(400)
          if (result.credential._tag === "Success") throw new Error("signed in")
          return result.credential.failure.message
        })
      expect(yield* failure(() => (idp.behavior.audience = "client-2"))).toContain("doesn't verify")
      idp.behavior.audience = "client-1"
      expect(yield* failure(() => (idp.behavior.expiresIn = -600))).toContain("doesn't verify")
      idp.behavior.expiresIn = 300
      expect(yield* failure(() => (idp.behavior.nonce = "replayed"))).toContain("another sign-in")
      idp.behavior.nonce = undefined
      // RFC 9207: a redirect that names another issuer is a mix-up, refused before the code is spent.
      const before = idp.grants.length
      expect(yield* failure(() => (idp.behavior.iss = "https://evil.test"))).toContain("another issuer")
      expect(idp.grants.length).toBe(before)
    }),
  )

  it.live("holds discovery to the configured issuer, over TLS", () =>
    Effect.gen(function* () {
      const idp = yield* provider
      idp.behavior.issuer = "https://evil.test"
      const moved = yield* Effect.scoped(signIn(idp.issuer)).pipe(Effect.flip)
      expect(moved.message).toContain("names another issuer, https://evil.test")
      const plain = yield* Effect.promise(() =>
        A2AOidc.discover("http://idp.example", globalThis.fetch).then(
          () => "discovered",
          (error: Error) => error.message,
        ),
      )
      expect(plain).toContain("doesn't use https")
    }),
  )

  it.live("ignores a callback without this sign-in's state, and keeps waiting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const idp = yield* provider
        const started = yield* A2AOidc.authorize({ name: "echo", config: config(idp.issuer), methodID, fetch })
        const redirect = new URL(new URL(started.url).searchParams.get("redirect_uri") ?? "")
        redirect.searchParams.set("code", "stolen")
        redirect.searchParams.set("state", "forged")
        expect((yield* Effect.promise(() => fetch(redirect))).status).toBe(400)
        // A pasted URL needs the state too.
        expect(yield* started.submit(redirect.href).pipe(Effect.flip)).toBeInstanceOf(Error)
        // The real redirect still completes the sign-in.
        yield* Effect.promise(() => fetch(started.url))
        expect(yield* started.callback).toMatchObject({ access: "access-1" })
        expect(idp.grants.map((grant) => grant.get("code"))).not.toContain("stolen")
      }),
    ),
  )

  it.live("sends a machine identity's token, and a signed-in user's renewed token, to the agent", () =>
    Effect.gen(function* () {
      const idp = yield* provider
      const card = {
        name: "Echo",
        supportedInterfaces: [{ url: "https://echo.test/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      }
      const seen: (string | null)[] = []
      const agent = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input)
          // The provider is real; only the agent is faked.
          if (url.origin === idp.issuer) return fetch(input, init)
          const authorization = new Headers(init?.headers).get("authorization")
          seen.push(authorization)
          if (url.pathname.endsWith("agent-card.json")) return Response.json(card)
          if (authorization === "Bearer stale") return new Response("expired", { status: 401 })
          const id = JSON.parse(String(init?.body)).id
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: "hi" }] } },
          })
        },
        { preconnect: fetch.preconnect },
      )
      const send = (remote: A2AClient.Remote) =>
        A2AClient.discover(remote).pipe(
          Effect.flatMap((target) => A2AClient.send(target, { parts: [{ type: "text", text: "hi" }] })),
          Effect.provideService(FetchHttpClient.Fetch, agent),
        )
      yield* send({
        url: "https://echo.test",
        auth: { ...config(idp.issuer), flow: "clientCredentials", clientSecret: "s3cret" },
      })
      expect(seen).toEqual(["Bearer machine-token", "Bearer machine-token"])
      // The client secret went to the discovered token endpoint, in the Authorization header only.
      expect(idp.grants.at(-1)?.get("client_secret")).toBeNull()

      seen.length = 0
      const tokens = { current: "stale", renewed: [] as (string | undefined)[] }
      yield* send({
        url: "https://echo.test",
        auth: config(idp.issuer),
        signIn: {
          token: async () => tokens.current,
          renew: async (rejected) => {
            tokens.renewed.push(rejected)
            tokens.current = "fresh"
            return tokens.current
          },
        },
      })
      expect(tokens.renewed).toEqual(["stale"])
      expect(seen.filter((value) => value === "Bearer fresh").length).toBeGreaterThan(0)
      // No sign-in: requests go out anonymous and the agent decides.
      seen.length = 0
      yield* send({ url: "https://echo.test", auth: config(idp.issuer) })
      expect(seen).toEqual([null, null])
    }),
  )
})
