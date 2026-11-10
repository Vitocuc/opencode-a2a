import { Event } from "@opencode/schema/event"
import { Effect, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { EventFeed } from "../event-feed"

export const EventHandler = HttpApiBuilder.group(Api, "server.event", (handlers) =>
  Effect.gen(function* () {
    const feed = yield* EventFeed.Service
    return handlers.handleRaw("event.subscribe", (ctx) =>
      Effect.gen(function* () {
        const output = Stream.unwrap(
          feed
            .subscribe(ctx.query.types)
            .pipe(
              Effect.map((subscription) =>
                Stream.make(
                  EventFeed.frame({
                    id: Event.ID.create(),
                    type: "server.connected",
                    data: { stream: subscription.id },
                  }),
                ).pipe(Stream.concat(subscription.events)),
              ),
            ),
        )
        return EventFeed.response(output)
      }),
    )
  }),
)
