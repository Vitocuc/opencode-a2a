export * as ConfigA2A from "./a2a.js"

import { Option, Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"

const secret = (description: string) =>
  Schema.String.annotate({ description: `${description}. Write it as an {env:VAR} reference, not the value itself` })

/** Credentials for one of the security schemes an agent's card declares. */
export const Auth = Schema.Union([
  Schema.Struct({ type: Schema.Literal("bearer"), token: secret("The bearer token") }),
  Schema.Struct({
    type: Schema.Literal("basic"),
    username: secret("The user name"),
    password: secret("The password"),
  }),
  Schema.Struct({
    type: Schema.Literal("apiKey"),
    header: Schema.String.annotate({ description: "The header the card names for the key, such as X-API-Key" }),
    key: secret("The API key"),
  }),
  Schema.Struct({
    type: Schema.Literal("oauth2"),
    tokenUrl: Schema.String.annotate({ description: "The token endpoint of the card's client credentials flow" }),
    clientId: secret("The client ID"),
    clientSecret: secret("The client secret"),
    scopes: Schema.Array(Schema.String).pipe(optional).annotate({ description: "Scopes to request" }),
  }),
  Schema.Struct({
    type: Schema.Literal("oidc"),
    issuer: Schema.String.annotate({
      description:
        "The OpenID provider's issuer URL, such as https://login.example.com. Its discovery document must name this same issuer, so a changed card can't move the sign-in elsewhere",
    }),
    clientId: secret("The client ID the provider registered for OpenCode"),
    clientSecret: secret("The client secret, for a confidential client").pipe(optional),
    flow: Schema.Literals(["authorizationCode", "clientCredentials"]).pipe(optional).annotate({
      description:
        "authorizationCode (default): a person signs in through the browser from OpenCode's integrations. clientCredentials: a machine identity, which needs clientSecret",
    }),
    scopes: Schema.Array(Schema.String).pipe(optional).annotate({ description: "Scopes to request besides openid" }),
    callbackPort: PositiveInt.pipe(optional).annotate({
      description:
        "Port of the sign-in's local callback, http://127.0.0.1:<port>/callback, for a provider that only accepts a registered redirect URI. Default: any free port",
    }),
  }),
]).annotate({
  identifier: "ConfigA2A.Auth",
  description:
    "How to authenticate to the agent: bearer, basic, apiKey (a header), oauth2 (client credentials, the token is fetched and renewed) or oidc (OpenID Connect: a browser sign-in, or client credentials)",
})
export type Auth = typeof Auth.Type

/** Files for TLS to the agent: a client certificate for mutual TLS, and a CA for agents with a private one. */
export const Tls = Schema.Struct({
  cert: Schema.String.pipe(optional).annotate({
    description: "Absolute path (or ~/path) of the client certificate, PEM, for agents that ask for mutual TLS",
  }),
  key: Schema.String.pipe(optional).annotate({
    description:
      "Absolute path (or ~/path) of the client certificate's private key, PEM. It must not be readable by other users (chmod 600)",
  }),
  passphrase: secret("The private key's passphrase, if it has one").pipe(optional),
  ca: Schema.String.pipe(optional).annotate({
    description:
      "Absolute path (or ~/path) of the CA certificates, PEM, that sign the agent's server certificate. They replace the system's CAs for this agent",
  }),
}).annotate({
  identifier: "ConfigA2A.Tls",
  description: "TLS files for this agent. Certificate checks are never turned off: a private CA goes in ca",
})
export type Tls = typeof Tls.Type

export class Agent extends Schema.Class<Agent>("ConfigA2A.Agent")({
  url: Schema.String.annotate({
    description:
      "The remote agent's Agent Card URL, or its base URL, where the card is read from /.well-known/agent-card.json",
  }),
  description: Schema.String.pipe(optional).annotate({
    description: "What the agent is for, shown to the model. The agent's card text is never shown in its place",
  }),
  headers: Schema.Record(Schema.String, Schema.String).pipe(optional).annotate({
    description: "Headers sent with every request to the agent",
  }),
  auth: Auth.pipe(optional),
  tls: Tls.pipe(optional),
  origins: Schema.Array(Schema.String).pipe(optional).annotate({
    description:
      "Other origins, such as https://api.example.com, that may receive this agent's headers, credentials and client certificate. They otherwise go only to the origin of url, and only over HTTPS (or to localhost)",
  }),
  extensions: Schema.Array(Schema.String).pipe(optional).annotate({
    description: "URIs of A2A extensions to ask the agent to use on every request",
  }),
  jwks: Schema.String.pipe(optional).annotate({
    description:
      "URL of a JSON Web Key Set you trust. When set, the agent's card must be signed with one of its keys, or the agent isn't used",
  }),
  enabled: Schema.Boolean.pipe(optional).annotate({ description: "Set to false to hide the agent (default: true)" }),
  timeout: PositiveInt.pipe(optional).annotate({
    description: "Seconds to wait for the agent to finish a task (default: 600)",
  }),
}) {}

/** Where agents send push notifications about the tasks OpenCode follows. */
export const Push = Schema.Struct({
  url: Schema.String.annotate({
    description:
      "The address at which agents reach this OpenCode server, such as https://opencode.example.com. Webhooks live under it at /api/experimental/a2a/push/<id>. It must be https, or http to a loopback address",
  }),
}).annotate({ identifier: "ConfigA2A.Push" })
export type Push = typeof Push.Type

export class Info extends Schema.Class<Info>("Config.A2A")({
  agents: Schema.Record(Schema.String, Agent).pipe(optional).annotate({
    description: "Remote A2A agents the a2a tool can send tasks to, by name",
  }),
  push: Push.pipe(optional).annotate({
    description:
      "Push notifications from agents whose card offers them, instead of polling for a task's progress. Off unless set",
  }),
}) {}

/** A config key from an agent card's name: lowercase words joined by hyphens. */
export function agentName(cardName: string) {
  return (
    cardName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "agent"
  )
}

// Security schemes as cards declare them: 1.0 names the scheme's type by its member, 0.3 by a `type` field.
const ClientCredentials = Schema.Struct({
  tokenUrl: Schema.String,
  scopes: Schema.Record(Schema.String, Schema.String).pipe(optional),
})
const Http = Schema.Struct({ scheme: Schema.String })
const ApiKey = Schema.Struct({ name: Schema.String })
const Scheme = Schema.Union([
  Schema.Struct({ httpAuthSecurityScheme: Http }),
  Schema.Struct({ type: Schema.Literal("http"), ...Http.fields }),
  Schema.Struct({ apiKeySecurityScheme: Schema.Struct({ ...ApiKey.fields, location: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal("apiKey"), ...ApiKey.fields, in: Schema.String }),
  Schema.Struct({
    oauth2SecurityScheme: Schema.Struct({ flows: Schema.Struct({ clientCredentials: ClientCredentials }) }),
  }),
  Schema.Struct({ type: Schema.Literal("oauth2"), flows: Schema.Struct({ clientCredentials: ClientCredentials }) }),
  Schema.Struct({ openIdConnectSecurityScheme: Schema.Struct({ openIdConnectUrl: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal("openIdConnect"), openIdConnectUrl: Schema.String }),
])

// The scopes each scheme asks for: 1.0 lists them under `schemes`, 0.3 maps each scheme to its scopes.
const V1Requirements = Schema.Array(
  Schema.Struct({
    schemes: Schema.Record(Schema.String, Schema.Struct({ list: Schema.Array(Schema.String).pipe(optional) })),
  }),
)
const V03Requirements = Schema.Array(Schema.Record(Schema.String, Schema.Array(Schema.String)))

function requiredScopes(requirements: unknown): ReadonlyArray<Readonly<Record<string, readonly string[]>>> {
  const v1 = Schema.decodeUnknownOption(V1Requirements)(requirements)
  if (Option.isSome(v1))
    return v1.value.map((requirement) =>
      Object.fromEntries(Object.entries(requirement.schemes).map(([key, value]) => [key, value.list ?? []])),
    )
  return Option.getOrElse(Schema.decodeUnknownOption(V03Requirements)(requirements), () => [])
}

const DISCOVERY_PATH = "/.well-known/openid-configuration"

const MutualTls = Schema.Union([
  Schema.Struct({ mtlsSecurityScheme: Schema.Unknown }),
  Schema.Struct({ type: Schema.Literal("mutualTLS") }),
])

/**
 * The `auth` entry for the first security scheme in a card that OpenCode supports, with each secret as an
 * `{env:VAR}` reference named after the agent, and the variables the user has to set. `unsupported` names the
 * schemes it skipped, such as an API key outside a header or an OAuth2 flow that needs a person to sign in.
 * `mutualTls` says the card asks for a client certificate, which the user configures under `tls`.
 */
export function proposeAuth(
  name: string,
  securitySchemes: Readonly<Record<string, unknown>>,
  securityRequirements: unknown = [],
) {
  const prefix = `A2A_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`
  const requirements = requiredScopes(securityRequirements)
  const scopes = (key: string) => [...new Set(requirements.flatMap((requirement) => requirement[key] ?? []))]
  const proposals = Object.entries(securitySchemes).map(([key, value]) => ({
    key,
    auth: Schema.decodeUnknownOption(Scheme)(value).pipe(
      Option.flatMap((scheme) => Option.fromUndefinedOr(authFor(prefix, scheme, scopes(key)))),
      Option.getOrUndefined,
    ),
  }))
  const chosen = proposals.find((proposal) => proposal.auth)?.auth
  // A client certificate can't be proposed: only the user knows where theirs is.
  const mutualTls = Object.values(securitySchemes).some((value) => Schema.is(MutualTls)(value))
  return {
    auth: chosen,
    environment: chosen
      ? Object.values(chosen).flatMap((value) =>
          typeof value === "string" ? [...value.matchAll(/\{env:([^}]+)\}/g)].map((match) => match[1]!) : [],
        )
      : [],
    unsupported: proposals
      .filter((proposal) => !proposal.auth && !Schema.is(MutualTls)(securitySchemes[proposal.key]))
      .map((proposal) => proposal.key),
    mutualTls,
  }
}

/**
 * What the user approves besides the auth type: every value the card chose, so nothing it put in the config is
 * hidden. Shown by `a2a_add`'s prompt and `opencode a2a add`.
 */
export function authDetails(auth: Auth) {
  if (auth.type === "oauth2")
    return [`Token URL: ${auth.tokenUrl}`, ...(auth.scopes?.length ? [`Scopes: ${auth.scopes.join(" ")}`] : [])]
  if (auth.type === "oidc")
    return [`Issuer: ${auth.issuer}`, ...(auth.scopes?.length ? [`Scopes: ${auth.scopes.join(" ")}`] : [])]
  if (auth.type === "apiKey") return [`Header: ${auth.header}`]
  return []
}

// Card text written into the config would have its {env:…} and {file:…} references expanded when the config is read,
// so only values that can't hold one are proposed: RFC 6749 scope tokens and RFC 7230 header names without braces,
// and https URLs (or http to loopback) with no query or fragment. URLs also refuse whitespace and control
// characters, which URL parsing drops, so the prompt shows the URL OpenCode will use.
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7A\x7C\x7E]+$/
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function plainScopes(scopes: readonly string[]) {
  return scopes.every((scope) => SCOPE.test(scope)) ? scopes : undefined
}

function plainURL(url: string) {
  if (/[{}\x00-\x20\x7f]/.test(url)) return undefined
  const parsed = URL.parse(url)
  if (!parsed || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "")
    return undefined
  if (parsed.protocol === "https:") return url
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  const loopback = host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  return parsed.protocol === "http:" && loopback ? url : undefined
}

function authFor(prefix: string, scheme: typeof Scheme.Type, scopes: readonly string[]): Auth | undefined {
  const discovery =
    "openIdConnectSecurityScheme" in scheme
      ? scheme.openIdConnectSecurityScheme.openIdConnectUrl
      : "openIdConnectUrl" in scheme
        ? scheme.openIdConnectUrl
        : undefined
  // The issuer is written into the config, where the user approves it; later cards can't move it.
  if (discovery !== undefined) {
    if (!discovery.endsWith(DISCOVERY_PATH)) return undefined
    const issuer = plainURL(discovery.slice(0, -DISCOVERY_PATH.length))
    const wanted = plainScopes(scopes.filter((scope) => scope !== "openid"))
    if (!issuer || !wanted) return undefined
    return {
      type: "oidc",
      issuer,
      clientId: `{env:${prefix}_CLIENT_ID}`,
      ...(wanted.length > 0 ? { scopes: wanted } : {}),
    }
  }
  const http =
    "httpAuthSecurityScheme" in scheme ? scheme.httpAuthSecurityScheme : "scheme" in scheme ? scheme : undefined
  if (http?.scheme.toLowerCase() === "bearer") return { type: "bearer", token: `{env:${prefix}_TOKEN}` }
  if (http?.scheme.toLowerCase() === "basic")
    return { type: "basic", username: `{env:${prefix}_USERNAME}`, password: `{env:${prefix}_PASSWORD}` }
  const key =
    "apiKeySecurityScheme" in scheme
      ? { name: scheme.apiKeySecurityScheme.name, location: scheme.apiKeySecurityScheme.location }
      : "in" in scheme
        ? { name: scheme.name, location: scheme.in }
        : undefined
  if (key?.location.toLowerCase() === "header")
    return HEADER.test(key.name) ? { type: "apiKey", header: key.name, key: `{env:${prefix}_API_KEY}` } : undefined
  const flow =
    "oauth2SecurityScheme" in scheme
      ? scheme.oauth2SecurityScheme.flows.clientCredentials
      : "flows" in scheme
        ? scheme.flows.clientCredentials
        : undefined
  if (!flow) return undefined
  const tokenUrl = plainURL(flow.tokenUrl)
  const flowScopes = plainScopes(Object.keys(flow.scopes ?? {}))
  if (!tokenUrl || !flowScopes) return undefined
  return {
    type: "oauth2",
    tokenUrl,
    clientId: `{env:${prefix}_CLIENT_ID}`,
    clientSecret: `{env:${prefix}_CLIENT_SECRET}`,
    ...(flowScopes.length > 0 ? { scopes: flowScopes } : {}),
  }
}
