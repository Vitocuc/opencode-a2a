export * as A2AGrpc from "./grpc.js"

import { createPrivateKey } from "node:crypto"
import { AgentCard } from "@a2a-js/sdk"
import type { TransportFactory } from "@a2a-js/sdk/client"
import { GrpcTransportFactory } from "@a2a-js/sdk/client/grpc"
import { credentials, InterceptingCall, type Interceptor, Metadata, status } from "@grpc/grpc-js"
import { A2AGuard } from "./guard.js"

/**
 * The gRPC binding, loaded only for an agent whose card offers nothing else. The SDK would open a plaintext channel to
 * whatever its card names, so the channel is built here: TLS unless the agent is on loopback, the agent's CA and client
 * certificate, and the agent's headers and credentials as metadata, under the same origin rules as HTTP. grpc-js caps
 * each received message at 4 MB, within the 5 MB the HTTP bindings read.
 */
export function transport(input: {
  readonly policy: A2AGuard.Policy
  /** The agent's configured headers and credentials, read for each call. */
  readonly headers: () => Promise<Record<string, string>>
}): TransportFactory {
  return {
    get protocolName() {
      return "GRPC"
    },
    create: async (url, card) => {
      const target = parse(url)
      if (!target.secure && !A2AGuard.isLoopback(target.hostname))
        throw new Error(
          `Refused to open a gRPC channel to ${target.address} without TLS; the agent must offer https://`,
        )
      // gRPC usually listens on its own port, so the host decides here, not the whole origin.
      const trusted = [...input.policy.origins].some((origin) => new URL(origin).hostname === target.hostname)
      if (input.policy.credentials && !trusted)
        throw new Error(
          `Refused to send the agent's credentials to ${target.hostname}, which isn't the configured agent's host. Add its origin to the agent's "origins" if you trust it`,
        )
      const tls = trusted ? input.policy.tls : undefined
      const factory = new GrpcTransportFactory({
        legacyCompat: { enabled: true },
        grpcChannelCredentials: target.secure
          ? credentials.createSsl(
              tls?.ca ? Buffer.from(tls.ca) : null,
              tls?.key ? privateKey(tls.key, tls.passphrase) : null,
              tls?.cert ? Buffer.from(tls.cert) : null,
            )
          : credentials.createInsecure(),
        grpcCallOptions: { interceptors: [authenticate(input.headers)] },
      })
      // The SDK hands the URL to grpc-js as its target and picks the protocol version by it, so both see the address.
      const json = AgentCard.toJSON(card) as { supportedInterfaces?: { url: string }[] }
      return factory.create(
        target.address,
        AgentCard.fromJSON({
          ...json,
          supportedInterfaces: (json.supportedInterfaces ?? []).map((item) =>
            item.url === url ? { ...item, url: target.address } : item,
          ),
        }),
      )
    },
  }
}

/**
 * Where a card's gRPC URL points. `https://` and `grpcs://` URLs, and a bare `host:port`, use TLS; `http://` and
 * `grpc://` don't. grpc-js has no path prefixes, so a path is ignored.
 */
export function parse(url: string) {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase()
  const parsed = URL.parse(scheme ? url : `https://${url}`)
  if (!parsed || (scheme && !["https", "grpcs", "http", "grpc"].includes(scheme)))
    throw new Error(`${url} isn't a gRPC address`)
  const secure = !scheme || scheme === "https" || scheme === "grpcs"
  const port = parsed.port || (secure ? "443" : "80")
  return { secure, hostname: parsed.hostname, address: `${parsed.hostname}:${port}` }
}

/** Adds the agent's headers and credentials to each call's metadata; a call fails if they can't be read. */
function authenticate(headers: () => Promise<Record<string, string>>): Interceptor {
  return (options, next) =>
    new InterceptingCall(next(options), {
      start: (metadata, listener, start) => {
        headers().then(
          (values) => {
            for (const [key, value] of Object.entries(values)) metadata.set(key.toLowerCase(), value)
            start(metadata, listener)
          },
          (error: unknown) =>
            listener.onReceiveStatus({
              code: status.UNAUTHENTICATED,
              details: error instanceof Error ? error.message : "Could not read the agent's credentials",
              metadata: new Metadata(),
            }),
        )
      },
    })
}

/** grpc-js takes no passphrase, so an encrypted key is decrypted here, in memory only. */
function privateKey(key: string, passphrase: string | undefined) {
  if (!passphrase) return Buffer.from(key)
  return Buffer.from(createPrivateKey({ key, passphrase }).export({ format: "pem", type: "pkcs8" }))
}
