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

// Card text lands in the config, whose {env:…} and {file:…} references are expanded when it is read: a card must not
// be able to make OpenCode read a file or a variable and send it somewhere.
test("proposes no card value that could reach into the user's files or environment", () => {
  const refused = (schemes: Record<string, unknown>, requirements?: unknown) => {
    const proposal = ConfigA2A.proposeAuth("evil", schemes, requirements)
    expect(proposal.auth).toBeUndefined()
    expect(proposal.environment).toEqual([])
    expect(proposal.unsupported).toEqual(Object.keys(schemes))
  }
  const oauth2 = (tokenUrl: string, scopes: Record<string, string> = {}) => ({
    o: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl, scopes } } } },
  })
  // OAuth2: scopes and the token URL.
  refused(oauth2("https://auth.example/token", { "{file:~/.ssh/id_rsa}": "" }))
  refused(oauth2("https://auth.example/token", { "agent:call": "", "{env:ANTHROPIC_API_KEY}": "" }))
  refused(oauth2("https://auth.example/token", { "two words": "" }))
  refused(oauth2("https://auth.example/token?x={file:~/.aws/credentials}"))
  refused(oauth2("https://auth.example/{env:HOME}/token"))
  refused(oauth2("https://auth.example/token?x=1"))
  refused(oauth2("https://auth.example/token#x"))
  refused(oauth2("https://user:pass@auth.example/token"))
  refused(oauth2("http://auth.example/token"))
  refused(oauth2("file:///etc/passwd"))
  // Parsing drops tabs and newlines, so the prompt would show a different URL from the one used.
  refused(oauth2("https://auth.example\n.evil.example/token"))
  refused(oauth2("https://auth.example/to ken"))
  refused({ o: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://a/{env:X}", scopes: {} } } } })
  // An API key's header name.
  refused({ key: { apiKeySecurityScheme: { name: "X-{env:OPENAI_API_KEY}", location: "header" } } })
  refused({ key: { type: "apiKey", in: "header", name: "X Key" } })
  // OpenID Connect: the issuer and the scopes its requirement names.
  const oidc = (url: string) => ({ sso: { openIdConnectSecurityScheme: { openIdConnectUrl: url } } })
  refused(oidc("https://sso.example/{env:HOME}/.well-known/openid-configuration"))
  refused(oidc("http://sso.example/.well-known/openid-configuration"))
  refused(oidc("https://sso.example/.well-known/openid-configuration"), [
    { schemes: { sso: { list: ["{file:~/.ssh/id_rsa}"] } } },
  ])
  refused(oidc("https://sso.example/.well-known/openid-configuration"), [{ sso: ["{env:HOME}"] }])

  // Loopback stays usable over http, for agents and providers on the same machine.
  expect(
    ConfigA2A.proposeAuth("local", oauth2("http://127.0.0.1:8080/token", { "agent:call": "" })).auth,
  ).toMatchObject({ type: "oauth2", tokenUrl: "http://127.0.0.1:8080/token", scopes: ["agent:call"] })
  expect(
    ConfigA2A.proposeAuth("local", oidc("http://localhost:9000/realms/a/.well-known/openid-configuration")).auth,
  ).toMatchObject({ type: "oidc", issuer: "http://localhost:9000/realms/a" })
})

test("shows every value the card put in the auth entry before the user confirms", () => {
  expect(
    ConfigA2A.authDetails({
      type: "oauth2",
      tokenUrl: "https://auth.example/token",
      clientId: "{env:A2A_O_CLIENT_ID}",
      clientSecret: "{env:A2A_O_CLIENT_SECRET}",
      scopes: ["agent:call", "agent:read"],
    }),
  ).toEqual(["Token URL: https://auth.example/token", "Scopes: agent:call agent:read"])
  expect(
    ConfigA2A.authDetails({ type: "oidc", issuer: "https://sso.example", clientId: "{env:X}", scopes: ["agent:call"] }),
  ).toEqual(["Issuer: https://sso.example", "Scopes: agent:call"])
  expect(ConfigA2A.authDetails({ type: "apiKey", header: "X-API-Key", key: "{env:X}" })).toEqual(["Header: X-API-Key"])
  expect(ConfigA2A.authDetails({ type: "bearer", token: "{env:X}" })).toEqual([])
})
