import { afterAll, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse } from "jsonc-parser"
import { ConfigA2A } from "@opencode/schema/config/a2a"
import { headerReferences, readCard, writeAgent } from "../src/commands/handlers/a2a/add"
import { tmpdir } from "./fixture/tmpdir"

const card = {
  name: "Translator Bot",
  description: "Translates documents",
  supportedInterfaces: [{ url: "http://agents.internal/rpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  skills: [{ id: "translate", name: "Translate" }],
  securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "bearer" } } },
}

const server = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/.well-known/agent-card.json") return Response.json(card)
    if (url.pathname === "/exact/card.json") return Response.json({ ...card, securitySchemes: undefined })
    if (url.pathname === "/not-a-card.json") return Response.json({ hello: "world" })
    if (url.pathname === "/grpc-only.json")
      return Response.json({ name: "gRPC", supportedInterfaces: [{ url: "grpcs://x:443", protocolBinding: "GRPC" }] })
    if (url.pathname === "/websocket-only.json")
      return Response.json({ name: "WS", supportedInterfaces: [{ url: "wss://x", protocolBinding: "WEBSOCKET" }] })
    return new Response("not found", { status: 404 })
  },
})
const base = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

test("reads the card from a base URL or an exact card URL", async () => {
  const fromBase = await readCard(base)
  expect(fromBase).toMatchObject({ endpoint: "http://agents.internal/rpc", security: ["bearer"] })
  expect(fromBase.card.name).toBe("Translator Bot")
  expect((await readCard(`${base}/exact/card.json`)).security).toEqual([])
})

test("refuses what isn't a usable Agent Card", async () => {
  await expect(readCard(`${base}/missing.json`)).rejects.toThrow("HTTP 404")
  await expect(readCard(`${base}/not-a-card.json`)).rejects.toThrow("is not an A2A Agent Card")
  await expect(readCard(`${base}/websocket-only.json`)).rejects.toThrow(
    "offers no JSON-RPC, HTTP+JSON or gRPC interface",
  )
})

test("accepts an agent that only speaks gRPC", async () => {
  expect((await readCard(`${base}/grpc-only.json`)).endpoint).toBe("grpcs://x:443")
})

test("proposes credentials for the first security scheme it supports, as environment references", () => {
  // 1.0 and 0.3 shapes of the same schemes.
  expect(ConfigA2A.proposeAuth("translator", card.securitySchemes)).toEqual({
    auth: { type: "bearer", token: "{env:A2A_TRANSLATOR_TOKEN}" },
    environment: ["A2A_TRANSLATOR_TOKEN"],
    unsupported: [],
    mutualTls: false,
  })
  expect(
    ConfigA2A.proposeAuth("my agent", {
      sso: { type: "openIdConnect", openIdConnectUrl: "https://sso.example/odd/place.json" },
      key: { type: "apiKey", in: "header", name: "X-API-Key" },
    }),
  ).toEqual({
    auth: { type: "apiKey", header: "X-API-Key", key: "{env:A2A_MY_AGENT_API_KEY}" },
    environment: ["A2A_MY_AGENT_API_KEY"],
    // A discovery URL off the standard path names no issuer to pin.
    unsupported: ["sso"],
    mutualTls: false,
  })
  // OpenID Connect pins the issuer, and asks for the scopes the card requires of that scheme, in either version.
  const oidc = {
    auth: {
      type: "oidc" as const,
      issuer: "https://sso.example/realms/a",
      clientId: "{env:A2A_S_CLIENT_ID}",
      scopes: ["agent:call"],
    },
    environment: ["A2A_S_CLIENT_ID"],
    unsupported: [],
    mutualTls: false,
  }
  expect(
    ConfigA2A.proposeAuth(
      "s",
      {
        sso: {
          openIdConnectSecurityScheme: {
            openIdConnectUrl: "https://sso.example/realms/a/.well-known/openid-configuration",
          },
        },
      },
      [{ schemes: { sso: { list: ["openid", "agent:call"] } } }],
    ),
  ).toEqual(oidc)
  expect(
    ConfigA2A.proposeAuth(
      "s",
      {
        sso: {
          type: "openIdConnect",
          openIdConnectUrl: "https://sso.example/realms/a/.well-known/openid-configuration",
        },
      },
      [{ sso: ["agent:call"] }],
    ),
  ).toEqual(oidc)
  expect(ConfigA2A.proposeAuth("b", { basic: { httpAuthSecurityScheme: { scheme: "Basic" } } }).auth).toEqual({
    type: "basic",
    username: "{env:A2A_B_USERNAME}",
    password: "{env:A2A_B_PASSWORD}",
  })
  expect(
    ConfigA2A.proposeAuth("o", {
      oauth: {
        oauth2SecurityScheme: {
          flows: { clientCredentials: { tokenUrl: "https://auth/token", scopes: { "agent:call": "Call" } } },
        },
      },
    }),
  ).toEqual({
    auth: {
      type: "oauth2",
      tokenUrl: "https://auth/token",
      clientId: "{env:A2A_O_CLIENT_ID}",
      clientSecret: "{env:A2A_O_CLIENT_SECRET}",
      scopes: ["agent:call"],
    },
    environment: ["A2A_O_CLIENT_ID", "A2A_O_CLIENT_SECRET"],
    unsupported: [],
    mutualTls: false,
  })
  // A key in a query parameter, and an OAuth2 flow that needs a person to sign in, aren't supported.
  expect(
    ConfigA2A.proposeAuth("x", {
      query: { apiKeySecurityScheme: { name: "key", location: "query" } },
      code: { type: "oauth2", flows: { authorizationCode: { authorizationUrl: "a", tokenUrl: "t", scopes: {} } } },
    }),
  ).toEqual({ auth: undefined, environment: [], unsupported: ["query", "code"], mutualTls: false })
  // A client certificate is the user's to configure, so mutual TLS is flagged rather than proposed.
  expect(ConfigA2A.proposeAuth("m", { cert: { mtlsSecurityScheme: {} }, legacy: { type: "mutualTLS" } })).toEqual({
    auth: undefined,
    environment: [],
    unsupported: [],
    mutualTls: true,
  })
})

test("names the agent after its card", () => {
  expect(ConfigA2A.agentName("Translator Bot")).toBe("translator-bot")
  expect(ConfigA2A.agentName("  FPGA / Build v2 ")).toBe("fpga-build-v2")
  expect(ConfigA2A.agentName("***")).toBe("agent")
})

test("writes headers only as environment variable references", () => {
  expect(headerReferences({ Authorization: "TRANSLATOR_TOKEN", "X-API-Key": "API_KEY" })).toEqual({
    Authorization: "Bearer {env:TRANSLATOR_TOKEN}",
    "X-API-Key": "{env:API_KEY}",
  })
  expect(() => headerReferences({ Authorization: "Bearer sk-live-123" })).toThrow("environment variable")
})

test("adds the agent to a config, keeps its comments, and replaces only with force", async () => {
  await using root = await tmpdir()
  const configPath = path.join(root.path, "opencode.jsonc")
  await writeFile(configPath, `{\n  // my settings\n  "shell": "zsh"\n}\n`)
  await writeAgent(configPath, "translator", { url: base }, false)
  const text = await readFile(configPath, "utf8")
  expect(text).toContain("// my settings")
  expect(parse(text)).toEqual({ shell: "zsh", a2a: { agents: { translator: { url: base } } } })

  await expect(writeAgent(configPath, "translator", { url: "http://other" }, false)).rejects.toThrow("--force")
  await writeAgent(configPath, "translator", { url: "http://other" }, true)
  expect(parse(await readFile(configPath, "utf8")).a2a.agents.translator).toEqual({ url: "http://other" })

  const fresh = path.join(root.path, "missing.json")
  await writeAgent(fresh, "translator", { url: base }, false)
  expect(parse(await readFile(fresh, "utf8"))).toEqual({ a2a: { agents: { translator: { url: base } } } })
})
