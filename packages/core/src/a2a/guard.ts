export * as A2AGuard from "./guard.js"

import { readFile, stat } from "node:fs/promises"
import { isIP } from "node:net"
import os from "node:os"
import path from "node:path"
import type { ConfigA2A } from "@opencode/schema/config/a2a"

/**
 * Where an agent's credentials may go. A card is written by the agent's author, so nothing in it can widen this: the
 * user's configured URL and the origins they listed decide, and credentials never cross plaintext except to loopback.
 */
export interface Policy {
  /** Origins that receive the agent's headers, credentials and client certificate. */
  readonly origins: ReadonlySet<string>
  /** Whether requests carry anything that has to stay within those origins. */
  readonly credentials: boolean
  readonly tls?: Tls
}

/** The contents of the agent's TLS files, PEM. */
export interface Tls {
  readonly cert?: string
  readonly key?: string
  readonly passphrase?: string
  readonly ca?: string
}

export interface Remote {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly auth?: unknown
  readonly origins?: readonly string[]
}

export function policy(remote: Remote, tls: Tls | undefined): Policy {
  return {
    origins: new Set([remote.url, ...(remote.origins ?? [])].map((url) => new URL(url).origin)),
    credentials: Boolean(remote.auth) || Object.keys(remote.headers ?? {}).length > 0 || Boolean(tls?.cert),
    tls,
  }
}

/** Only these hosts get credentials, or a gRPC channel, without TLS. Names other than localhost may resolve anywhere. */
export function isLoopback(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (host === "localhost" || host === "::1") return true
  return isIP(host) === 4 && host.startsWith("127.")
}

/** Throws unless a request to `url` may carry the agent's credentials. */
export function check(policy: Policy, url: URL) {
  if (!policy.credentials) return
  if (!policy.origins.has(url.origin))
    throw new Error(
      `Refused to send the agent's credentials to ${url.origin}, which isn't the configured agent's origin. Add it to the agent's "origins" if you trust it`,
    )
  if (url.protocol !== "https:" && !isLoopback(url.hostname))
    throw new Error(`Refused to send the agent's credentials to ${url.origin} without TLS; use https`)
}

const MAX_REDIRECTS = 5

/**
 * A fetch that keeps the agent's credentials within its policy: each request is checked before it leaves, and
 * redirects are followed here, each hop checked again, because a fetch would carry custom headers such as an API key
 * to whatever origin the agent redirects to. The client certificate and CA go only to trusted origins.
 */
export function fetch(send: typeof globalThis.fetch, policy: Policy): typeof globalThis.fetch {
  const attempt = async (url: URL, init: RequestInit | undefined, hops: number): Promise<Response> => {
    check(policy, url)
    const tls = policy.tls && policy.origins.has(url.origin) ? { tls: policy.tls } : {}
    if (!policy.credentials) return send(url, { ...init, ...tls })
    const response = await send(url, { ...init, ...tls, redirect: "manual" })
    const location = response.headers.get("location")
    if (response.status < 300 || response.status > 399 || location === null) return response
    if (hops >= MAX_REDIRECTS) throw new Error(`${url.origin} redirected more than ${MAX_REDIRECTS} times`)
    // As fetch does: 303, and 301 or 302 after a POST, continue as a GET without the body.
    const get =
      response.status === 303 || ((response.status === 301 || response.status === 302) && init?.method === "POST")
    if (!get && init?.body !== undefined && init.body !== null && typeof init.body !== "string")
      throw new Error(`${url.origin} redirected a request whose body can't be sent again`)
    void response.body?.cancel()
    return attempt(
      new URL(location, url),
      get ? { ...init, method: "GET", body: undefined } : init,
      hops + 1,
    )
  }
  return Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      // The SDK sends by URL; a Request's body couldn't follow a redirect, so one never carries credentials.
      if (input instanceof Request) {
        if (policy.credentials) throw new Error("A2A requests with credentials must be sent by URL")
        return send(input, init)
      }
      return attempt(new URL(input), init, 0)
    },
    { preconnect: send.preconnect },
  )
}

/**
 * Reads the agent's TLS files. A private key other users can read is refused, as ssh does, and no file's contents
 * appear in an error.
 */
export async function loadTls(config: ConfigA2A.Tls | undefined): Promise<Tls | undefined> {
  if (!config) return undefined
  if (Boolean(config.cert) !== Boolean(config.key))
    throw new Error("A2A tls needs both cert and key for a client certificate")
  const [cert, key, ca] = await Promise.all([
    config.cert ? readFile(resolve(config.cert), "utf8") : undefined,
    config.key ? readPrivateKey(resolve(config.key)) : undefined,
    config.ca ? readFile(resolve(config.ca), "utf8") : undefined,
  ])
  return {
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    ...(config.passphrase ? { passphrase: config.passphrase } : {}),
    ...(ca ? { ca } : {}),
  }
}

async function readPrivateKey(file: string) {
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`${file} isn't a file`)
  // Windows has no POSIX modes; its ACLs are the user's to set.
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    throw new Error(`${file} can be read by other users; restrict it with chmod 600`)
  return readFile(file, "utf8")
}

/** Config files are read from several places, so a relative path would be ambiguous. */
function resolve(file: string) {
  const expanded = file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file
  if (!path.isAbsolute(expanded)) throw new Error(`${file}: write an absolute path, or one starting with ~/`)
  return expanded
}
