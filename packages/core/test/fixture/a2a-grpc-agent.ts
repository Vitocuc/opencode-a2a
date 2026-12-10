import fs from "node:fs/promises"
import path from "node:path"
import { AgentCard, Message } from "@a2a-js/sdk"
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server"
import { A2AService, grpcService, UserBuilder } from "@a2a-js/sdk/server/grpc"
import { Metadata, Server, ServerCredentials } from "@grpc/grpc-js"
import { Effect } from "effect"

export const tlsFixture = (name: string) => path.join(import.meta.dir, "a2a-tls", name)

/**
 * A gRPC A2A echo agent built on the SDK's server, on 127.0.0.1. With `tls` it serves the named fixture certificate
 * and requires a client certificate from the test CA. It records the metadata each call carried.
 */
export const grpcAgent = (options: { readonly tls?: string; readonly reply?: (text: string) => string } = {}) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const metadata: Metadata[] = []
      const read = (name: string) => Effect.promise(() => fs.readFile(tlsFixture(name)))
      const credentials = options.tls
        ? ServerCredentials.createSsl(
            yield* read("ca.pem"),
            [{ cert_chain: yield* read(`${options.tls}.pem`), private_key: yield* read(`${options.tls}.key`) }],
            true,
          )
        : ServerCredentials.createInsecure()
      const card = (port: number) =>
        AgentCard.fromJSON({
          name: "Echo",
          description: "Echoes",
          version: "1",
          supportedInterfaces: [
            {
              // grpc-js under Bun can't send an IP address as the TLS server name, so TLS uses localhost.
              url: options.tls ? `https://localhost:${port}` : `http://127.0.0.1:${port}`,
              protocolBinding: "GRPC",
              protocolVersion: "1.0",
            },
          ],
          capabilities: { streaming: true },
          defaultInputModes: ["text/plain"],
          defaultOutputModes: ["text/plain"],
          skills: [],
        })
      const port = { value: 0 }
      const handler = new DefaultRequestHandler(card(0), new InMemoryTaskStore(), {
        execute: async (context, bus) => {
          const text = context.userMessage.parts
            .map((part) => (part.content?.$case === "text" ? part.content.value : ""))
            .join("")
          bus.publish(
            AgentEvent.message(
              Message.fromJSON({
                messageId: crypto.randomUUID(),
                role: "ROLE_AGENT",
                contextId: context.contextId,
                parts: [{ text: options.reply?.(text) ?? `echo: ${text}` }],
              }),
            ),
          )
          bus.finished()
        },
        cancelTask: async () => {},
      })
      const server = new Server()
      server.addService(
        A2AService,
        grpcService({
          requestHandler: handler,
          userBuilder: async (call) => {
            metadata.push(call.metadata)
            return UserBuilder.noAuthentication()
          },
        }),
      )
      port.value = yield* Effect.callback<number, Error>((resume) =>
        server.bindAsync(options.tls ? "localhost:0" : "127.0.0.1:0", credentials, (error, bound) =>
          resume(error ? Effect.fail(error) : Effect.succeed(bound)),
        ),
      )
      return { server, metadata, port: port.value, card: card(port.value) }
    }),
    (agent) => Effect.sync(() => agent.server.forceShutdown()),
  )
