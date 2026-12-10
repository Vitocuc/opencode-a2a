import { A2APush } from "@opencode/core/a2a/push"
import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

const STATUS = {
  accepted: 204,
  unauthorized: 401,
  invalid: 400,
  mismatch: 400,
  tooLarge: 413,
  limited: 429,
} satisfies Record<A2APush.Outcome, number>

/** The webhook remote A2A agents push task updates to. Its token, not the server password, authenticates it. */
export const makeA2APush = Effect.gen(function* () {
  const pushes = yield* A2APush.Service
  return Effect.fn("server.a2a.push")(function* (id: string, request: HttpServerRequest.HttpServerRequest) {
    const outcome = yield* pushes.receive({ id, token: token(request), body: request.stream })
    return HttpServerResponse.empty({ status: STATUS[outcome] })
  })
})

/** The token from `Authorization: Bearer`, which the agent sends when the config asks for a scheme, or the header. */
function token(request: HttpServerRequest.HttpServerRequest) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1]
  return bearer ?? request.headers["x-a2a-notification-token"]
}
