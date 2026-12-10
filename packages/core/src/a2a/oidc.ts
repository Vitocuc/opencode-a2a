export * as A2AOidc from "./oidc.js"

import { timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { ConfigA2A } from "@opencode/schema/config/a2a"
import { Cause, Clock, Deferred, Effect, Exit, Option, Schema } from "effect"
import { createLocalJWKSet, jwtVerify } from "jose"
import { Credential } from "../credential.js"
import type { Integration } from "../integration.js"
import { OauthLoopback } from "../oauth/loopback.js"
import { OauthCallbackPage } from "../oauth/page.js"
import { OauthRedirect } from "../oauth/redirect.js"
import { ErrorSummary } from "../util/error-summary.js"
import { A2AGuard } from "./guard.js"

/**
 * OpenID Connect sign-in to A2A agents. The issuer comes from the user's config, never from the agent's card, and
 * every endpoint comes from that issuer's discovery document, which must name the same issuer. Tokens live in the
 * credential store, and errors carry an OAuth error code at most, never a response body.
 */

export type Config = Extract<ConfigA2A.Auth, { type: "oidc" }>

const Metadata = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String.pipe(Schema.optional),
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  code_challenge_methods_supported: Schema.Array(Schema.String).pipe(Schema.optional),
  authorization_response_iss_parameter_supported: Schema.Boolean.pipe(Schema.optional),
})
export type Metadata = typeof Metadata.Type

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String.pipe(Schema.optional),
  expires_in: Schema.Number.pipe(Schema.optional),
  refresh_token: Schema.String.pipe(Schema.optional),
  id_token: Schema.String.pipe(Schema.optional),
  scope: Schema.String.pipe(Schema.optional),
})
type TokenResponse = typeof TokenResponse.Type

const ErrorResponse = Schema.Struct({ error: Schema.String })
const JsonWebKeySet = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })

/** Asymmetric algorithms only: an ID token signed with the client secret proves nothing about the issuer here. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"]

/** Reads the issuer's discovery document, held to the issuer it was asked for, with every endpoint on TLS. */
export async function discover(issuer: string, fetch: typeof globalThis.fetch): Promise<Metadata> {
  secure(issuer, "issuer")
  const document = await json(fetch, `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`)
  const metadata = Schema.decodeUnknownOption(Metadata)(document)
  if (Option.isNone(metadata)) throw new Error(`${issuer} sent an invalid OpenID discovery document`)
  // OpenID Connect Discovery 1.0 §4.3. Only a trailing slash is forgiven, as for MCP's authorization servers.
  if (metadata.value.issuer.replace(/\/$/, "") !== issuer.replace(/\/$/, ""))
    throw new Error(`${issuer}'s discovery document names another issuer, ${metadata.value.issuer}`)
  secure(metadata.value.token_endpoint, "token endpoint")
  secure(metadata.value.jwks_uri, "key set")
  if (metadata.value.authorization_endpoint) secure(metadata.value.authorization_endpoint, "authorization endpoint")
  return metadata.value
}

/** A machine identity's access token, from the client credentials grant. */
export async function clientCredentials(config: Config, fetch: typeof globalThis.fetch) {
  if (!config.clientSecret) throw new Error(`OpenID client credentials for ${config.issuer} need a clientSecret`)
  const metadata = await discover(config.issuer, fetch)
  return token(metadata, config, fetch, {
    grant_type: "client_credentials",
    ...(config.scopes?.length ? { scope: config.scopes.join(" ") } : {}),
  })
}

/**
 * Starts a browser sign-in with the authorization code flow and PKCE. The callback listens on 127.0.0.1 only and
 * accepts one redirect carrying this sign-in's `state`; the issuer's `iss` is checked when it sends one, and the ID
 * token's signature, issuer, audience, lifetime and nonce before anything is stored.
 */
export const authorize = (input: {
  readonly name: string
  readonly config: Config
  readonly methodID: Integration.MethodID
  readonly fetch: typeof globalThis.fetch
}) =>
  Effect.gen(function* () {
    const config = input.config
    const metadata = yield* Effect.tryPromise({ try: () => discover(config.issuer, input.fetch), catch: toError })
    if (!metadata.authorization_endpoint)
      return yield* Effect.fail(new Error(`${config.issuer} has no authorization endpoint`))
    if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256"))
      return yield* Effect.fail(new Error(`${config.issuer} doesn't support PKCE with S256`))
    const pkce = yield* OauthLoopback.pkce()
    const state = random()
    const nonce = random()
    const run = Effect.runForkWith(yield* Effect.context())
    const code = yield* Deferred.make<{ code: string; iss?: string; response?: ServerResponse }, Error>()
    const handler = (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname !== CALLBACK_PATH) return void response.writeHead(404).end("Not found")
      const returned = url.searchParams.get("state")
      // Browsers can reach the callback without the provider's redirect (prefetches, reloads); keep waiting.
      if (returned === null) return void response.writeHead(400).end("Missing state")
      if (!same(returned, state)) {
        run(Effect.logWarning("a2a oidc callback rejected", { agent: input.name, reason: "state_mismatch" }))
        return void response.writeHead(400).end("This redirect belongs to another sign-in")
      }
      const error = url.searchParams.get("error")
      if (error) {
        Deferred.doneUnsafe(code, Exit.fail(new Error(`${config.issuer} refused the sign-in: ${error}`)))
        return void response
          .writeHead(400, { "Content-Type": "text/html" })
          .end(OauthCallbackPage.error(error, { provider: input.name }))
      }
      const value = url.searchParams.get("code")
      if (!value) return void response.writeHead(400).end("Missing authorization code")
      const received = { code: value, iss: url.searchParams.get("iss") ?? undefined, response }
      if (!Deferred.doneUnsafe(code, Exit.succeed(received))) response.writeHead(409).end("Already signed in")
    }
    const { port } = yield* OauthLoopback.listenLoopback({
      port: config.callbackPort ?? 0,
      handler,
      closeConnections: true,
    })
    const redirect = `http://127.0.0.1:${port}${CALLBACK_PATH}`
    const url = new URL(metadata.authorization_endpoint)
    url.searchParams.set("response_type", "code")
    url.searchParams.set("client_id", config.clientId)
    url.searchParams.set("redirect_uri", redirect)
    url.searchParams.set("scope", ["openid", ...(config.scopes ?? []).filter((scope) => scope !== "openid")].join(" "))
    url.searchParams.set("state", state)
    url.searchParams.set("nonce", nonce)
    url.searchParams.set("code_challenge", pkce.challenge)
    url.searchParams.set("code_challenge_method", "S256")

    const finish = (received: { code: string; iss?: string }) =>
      Effect.gen(function* () {
        // RFC 9207: an `iss` from another issuer means the redirect came from a mix-up; a provider that promises one
        // must send it.
        if (received.iss !== undefined && received.iss.replace(/\/$/, "") !== metadata.issuer.replace(/\/$/, ""))
          return yield* Effect.fail(new Error(`The sign-in came back from another issuer, ${received.iss}`))
        if (received.iss === undefined && metadata.authorization_response_iss_parameter_supported)
          return yield* Effect.fail(new Error(`${config.issuer} sent no iss with the sign-in`))
        const tokens = yield* Effect.tryPromise({
          try: () =>
            token(metadata, config, input.fetch, {
              grant_type: "authorization_code",
              code: received.code,
              redirect_uri: redirect,
              code_verifier: pkce.verifier,
            }),
          catch: toError,
        })
        if (!tokens.id_token) return yield* Effect.fail(new Error(`${config.issuer} sent no ID token`))
        const idToken = tokens.id_token
        const subject = yield* Effect.tryPromise({
          try: () => verifyIdToken(idToken, metadata, config, input.fetch, nonce),
          catch: toError,
        })
        return credential(input.methodID, tokens, metadata.issuer, subject, undefined, yield* Clock.currentTimeMillis)
      })
    const completed = yield* Deferred.make<Credential.OAuth, Error>()
    yield* Deferred.await(code).pipe(
      Effect.flatMap((received) =>
        finish(received).pipe(
          Effect.tap(() => OauthLoopback.answer(received.response, input.name)),
          Effect.tapError((error) => OauthLoopback.answer(received.response, input.name, error.message)),
        ),
      ),
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("a2a oidc sign-in failed", {
              agent: input.name,
              errors: ErrorSummary.from(Cause.squash(cause)),
            }),
      ),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(completed, exit)),
      Effect.forkScoped({ startImmediately: true }),
    )
    return {
      url: url.toString(),
      instructions: `Sign in to the A2A agent ${input.name} in your browser. This window will close automatically.`,
      mode: "auto" as const,
      callback: Deferred.await(completed),
      submit: OauthRedirect.submit({
        state,
        callback: code,
        received: (value, params) => ({ code: value, iss: params.get("iss") ?? undefined }),
      }),
    }
  })

/**
 * Renews a signed-in credential with its refresh token, from the issuer that issued it: a config that now names
 * another issuer needs a new sign-in.
 */
export const refresh = (config: Config, current: Credential.OAuth, fetch: typeof globalThis.fetch) =>
  Effect.gen(function* () {
    if (!current.refresh)
      return yield* Effect.fail(new Error(`Sign in to ${config.issuer} again: there is no refresh token`))
    const issuer = typeof current.metadata?.issuer === "string" ? current.metadata.issuer : undefined
    const refreshToken = current.refresh
    const renewed = yield* Effect.tryPromise({
      try: async () => {
        const metadata = await discover(config.issuer, fetch)
        if (issuer !== metadata.issuer)
          throw new Error(`Sign in again: the credential is from ${issuer ?? "another issuer"}`)
        const tokens = await token(metadata, config, fetch, {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...(config.scopes?.length ? { scope: ["openid", ...config.scopes].join(" ") } : {}),
        })
        // A refresh may return a new ID token; it must still be the same issuer's, for this client.
        const subject = tokens.id_token
          ? await verifyIdToken(tokens.id_token, metadata, config, fetch, undefined)
          : typeof current.metadata?.subject === "string"
            ? current.metadata.subject
            : undefined
        return { tokens, issuer: metadata.issuer, subject }
      },
      catch: toError,
    })
    return credential(
      current.methodID,
      renewed.tokens,
      renewed.issuer,
      renewed.subject,
      refreshToken,
      yield* Clock.currentTimeMillis,
    )
  })

const CALLBACK_PATH = "/callback"

function credential(
  methodID: Integration.MethodID,
  tokens: TokenResponse,
  issuer: string,
  subject: string | undefined,
  previousRefresh: string | undefined,
  now: number,
) {
  return Credential.OAuth.make({
    type: "oauth",
    methodID,
    access: tokens.access_token,
    // Providers that don't rotate refresh tokens leave them out of a refresh's answer.
    refresh: tokens.refresh_token ?? previousRefresh ?? "",
    // 0 means no lifetime was given, so the token is renewed only after the agent refuses it.
    expires: tokens.expires_in ? now + tokens.expires_in * 1000 : 0,
    metadata: {
      issuer,
      ...(subject ? { subject } : {}),
      ...(tokens.scope ? { scope: tokens.scope } : {}),
    },
  })
}

async function token(
  metadata: Metadata,
  config: Config,
  fetch: typeof globalThis.fetch,
  grant: Record<string, string>,
): Promise<TokenResponse> {
  const response = await fetch(metadata.token_endpoint, {
    method: "POST",
    // The code, verifier and client secret go to the discovered token endpoint only.
    redirect: "error",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      ...(config.clientSecret
        ? {
            authorization: `Basic ${Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString("base64")}`,
          }
        : {}),
    },
    body: new URLSearchParams({ ...grant, ...(config.clientSecret ? {} : { client_id: config.clientId }) }),
  })
  const body = await response.json().catch(() => undefined)
  if (!response.ok) {
    // Only the error code: a description can quote anything the provider chose to send.
    const code = Schema.decodeUnknownOption(ErrorResponse)(body)
    throw new Error(
      `${new URL(metadata.token_endpoint).origin} refused the token request: ${Option.isSome(code) ? code.value.error : `HTTP ${response.status}`}`,
    )
  }
  const tokens = Schema.decodeUnknownOption(TokenResponse)(body)
  if (Option.isNone(tokens)) throw new Error(`${new URL(metadata.token_endpoint).origin} sent no access_token`)
  if (tokens.value.token_type && tokens.value.token_type.toLowerCase() !== "bearer")
    throw new Error(
      `${new URL(metadata.token_endpoint).origin} sent a ${tokens.value.token_type} token, not a bearer token`,
    )
  return tokens.value
}

/** Checks an ID token against the issuer's keys and returns its subject. */
async function verifyIdToken(
  idToken: string,
  metadata: Metadata,
  config: Config,
  fetch: typeof globalThis.fetch,
  nonce: string | undefined,
) {
  const set = Schema.decodeUnknownOption(JsonWebKeySet)(await json(fetch, metadata.jwks_uri))
  if (Option.isNone(set)) throw new Error(`${metadata.jwks_uri} isn't a JSON Web Key Set`)
  const verified = await jwtVerify(idToken, createLocalJWKSet({ keys: [...set.value.keys] }), {
    issuer: metadata.issuer,
    audience: config.clientId,
    algorithms: ALGORITHMS,
    requiredClaims: ["iat", "exp", "sub"],
    clockTolerance: 60,
  }).catch((error: unknown) => {
    throw new Error(
      `The ID token from ${metadata.issuer} doesn't verify: ${error instanceof Error ? error.message : "invalid"}`,
    )
  })
  const payload = verified.payload
  if (nonce !== undefined && (typeof payload.nonce !== "string" || !same(payload.nonce, nonce)))
    throw new Error(`The ID token from ${metadata.issuer} is for another sign-in`)
  // OpenID Connect Core §3.1.3.7: a token for several audiences names its authorized party.
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId)
    throw new Error(`The ID token from ${metadata.issuer} was issued to another client`)
  return payload.sub
}

async function json(fetch: typeof globalThis.fetch, url: string) {
  const response = await fetch(url, { headers: { accept: "application/json" }, redirect: "error" })
  if (!response.ok) throw new Error(`Could not read ${url}: HTTP ${response.status}`)
  return response.json().catch(() => undefined)
}

/** Discovery and tokens travel over TLS, except to a local test issuer. */
function secure(value: string, what: string) {
  const url = URL.parse(value)
  if (!url) throw new Error(`The OpenID ${what} ${value} isn't a URL`)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && A2AGuard.isLoopback(url.hostname)))
    throw new Error(`The OpenID ${what} ${url.origin} doesn't use https`)
}

function random() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
}

function same(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function toError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error))
}
