import { Effect } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"

// A local OpenID provider. Each test sets how it misbehaves; its keys are made for the run and protect nothing.
export const provider = Effect.acquireRelease(
  Effect.gen(function* () {
    const keys = yield* Effect.promise(() => generateKeyPair("ES256", { extractable: true }))
    const jwk = { ...(yield* Effect.promise(() => exportJWK(keys.publicKey))), kid: "k1", alg: "ES256" }
    const behavior = {
      issuer: undefined as string | undefined,
      audience: "client-1",
      expiresIn: 300,
      nonce: undefined as string | undefined,
      iss: undefined as string | undefined,
      refreshed: 0,
    }
    const grants: URLSearchParams[] = []
    const pending = new Map<string, { nonce: string; challenge: string; redirect: string }>()
    const idToken = (issuer: string, nonce: string | undefined) =>
      new SignJWT({ ...(nonce ? { nonce } : {}) })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setIssuer(issuer)
        .setSubject("ana")
        .setAudience(behavior.audience)
        .setIssuedAt()
        .setExpirationTime(Math.floor(Date.now() / 1000) + behavior.expiresIn)
        .sign(keys.privateKey)
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url)
        const issuer = `http://${url.host}`
        if (url.pathname === "/.well-known/openid-configuration")
          return Response.json({
            issuer: behavior.issuer ?? issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            code_challenge_methods_supported: ["S256"],
          })
        if (url.pathname === "/jwks") return Response.json({ keys: [jwk] })
        if (url.pathname === "/authorize") {
          const code = crypto.randomUUID()
          pending.set(code, {
            nonce: url.searchParams.get("nonce") ?? "",
            challenge: url.searchParams.get("code_challenge") ?? "",
            redirect: url.searchParams.get("redirect_uri") ?? "",
          })
          const back = new URL(url.searchParams.get("redirect_uri") ?? "")
          back.searchParams.set("code", code)
          back.searchParams.set("state", url.searchParams.get("state") ?? "")
          if (behavior.iss) back.searchParams.set("iss", behavior.iss)
          return Response.redirect(back.href, 302)
        }
        if (url.pathname === "/token") {
          const grant = new URLSearchParams(await request.text())
          grants.push(grant)
          if (grant.get("grant_type") === "refresh_token") {
            behavior.refreshed += 1
            return Response.json({ access_token: `access-${behavior.refreshed + 1}`, expires_in: 60 })
          }
          if (grant.get("grant_type") === "client_credentials")
            return Response.json({ access_token: "machine-token", token_type: "Bearer", expires_in: 60 })
          const code = pending.get(grant.get("code") ?? "")
          if (!code)
            return Response.json({ error: "invalid_grant", error_description: "secret detail" }, { status: 400 })
          pending.delete(grant.get("code") ?? "")
          // PKCE: the verifier must hash to the challenge the browser carried.
          const digest = Buffer.from(
            await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grant.get("code_verifier") ?? "")),
          ).toString("base64url")
          if (digest !== code.challenge || grant.get("redirect_uri") !== code.redirect)
            return Response.json({ error: "invalid_grant" }, { status: 400 })
          return Response.json({
            access_token: "access-1",
            token_type: "Bearer",
            expires_in: 60,
            refresh_token: "refresh-1",
            id_token: await idToken(issuer, behavior.nonce ?? code.nonce),
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    return { server, behavior, grants, issuer: `http://127.0.0.1:${server.port}` }
  }),
  (idp) => Effect.promise(() => idp.server.stop(true)),
)
