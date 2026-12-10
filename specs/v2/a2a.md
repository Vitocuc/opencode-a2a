# V2 A2A

Status: **Current semantic overview, experimental.** Behind the `a2a` flag. The routes live under `/api/experimental/a2a` and may change without notice.

This document describes how OpenCode speaks the [Agent2Agent (A2A) protocol](https://a2a-protocol.org), one connection at a time: who opens it, what is sent, what comes back, and which OpenCode element sits behind each A2A field. It does not repeat the A2A specification. It only states the choices OpenCode makes on top of it. For how to use A2A, see the user guide, `services/site/src/docs/content/a2a.mdx` (`/docs/a2a` on the site).

## Roles

OpenCode plays both A2A roles. They are independent: either works without the other.

| Role             | What OpenCode does                                                                                                                               | Code                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **Remote agent** | Serves an Agent Card and a JSON-RPC endpoint, so any A2A client can send it tasks.                                                               | `packages/server/src/handlers/a2a.ts`                                     |
| **Client agent** | Gives the model `a2a` and `a2a_task` tools that send and follow tasks on the remote agents listed in the config, through `@a2a-js/sdk`'s client. | `packages/core/src/tool/plugin/a2a.ts`, `packages/core/src/a2a/client.ts` |
| Shared           | Translates between the 0.3 and 1.0 wire dialects and one internal shape.                                                                         | `packages/core/src/a2a/codec.ts`                                          |
| Shared           | Wire types for both dialects, and the config for remote agents.                                                                                  | `packages/schema/src/a2a.ts`, `config/a2a.ts`                             |

## How OpenCode elements map to A2A

| OpenCode element                                               | A2A element                                    |
| -------------------------------------------------------------- | ---------------------------------------------- |
| One **Location** (a project directory on an OpenCode server)   | One remote agent, with its own Agent Card      |
| The Location's main **agents** (not subagents, not hidden)     | The card's skills                              |
| A **Session**                                                  | A context. `contextId` is the Session ID.      |
| One **prompt** in that Session                                 | A task. `taskId` is `<sessionID>:<messageID>`. |
| The prompt's reply, up to the end of its turn                  | The task's artifact `response`                 |
| A pending **permission prompt** or **question** in the Session | The task state `input-required`                |
| The server password                                            | The card's HTTP Basic security scheme          |
| An entry under `a2a.agents` in the config                      | A remote agent the client role can call        |

Tasks have no table of their own. A task is read back from Session history every time it is asked for. That is why its ID carries both the Session ID and the prompt's message ID.

## The connections

```text
  you ──(TUI, not A2A)──▶ your OpenCode ──(C3, C4)──▶ remote A2A agent
                                                     (any A2A server, or another OpenCode)

  any A2A client ──(C1, C2)──▶ OpenCode as remote agent
```

| #   | From → to                     | Request                                                           | Purpose                                           |
| --- | ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------- |
| C1  | A2A client → OpenCode         | `GET /api/experimental/a2a/card`                                  | Read the Agent Card of one Location               |
| C2  | A2A client → OpenCode         | `POST /api/experimental/a2a` (JSON-RPC)                           | Send, follow, read and cancel tasks               |
| C3  | OpenCode `a2a` tool → remote  | `GET` the remote's card URL, and its extended card                | Find the remote's endpoint, dialect and binding   |
| C4  | OpenCode `a2a` tools → remote | JSON-RPC or HTTP+JSON: send, stream, subscribe, get, cancel, list | Delegate tasks, follow them and get their answers |

The connection from your terminal to your own OpenCode server is the normal OpenCode API, not A2A.

The sections below each have an animated diagram that follows the code. Columns are components and name their source file. A pill is a message or event, and the arrow it leaves keeps its name. A dashed box is a step inside one component. A shaded bar is a request still open, or the handler waiting on Bus events. The arrows to the Session runtime and the Bus never leave OpenCode: they show what makes the server answer.

## Rules for every request to OpenCode (C1 and C2)

### Turning it on

The `a2a` flag must be on for the Location: `experimental.a2a: true` in its config, or `OPENCODE_FLAGS=a2a`. Flags are on in local and dev builds and off in releases. With the flag off:

- C1 answers HTTP 403.
- C2 answers JSON-RPC error `-32004` "A2A is disabled for this location".

### Which Location

Both routes pick the Location as every Location-scoped route does: the `location[directory]` query parameter, else the `x-opencode-directory` header, else the server's working directory. The card's endpoint URL always carries the query, so a client that follows the card reaches the same Location.

### Authentication

A2A requests go through the same server authorization as the rest of the API. When the server has a password, every request needs HTTP Basic credentials with user `opencode` and that password, or a pairing session token. The card says so: it declares a `basic` HTTP security scheme only when a password is set.

### Versions and dialects

OpenCode speaks A2A **1.0** and **0.3**, both over JSON-RPC 2.0.

- The client names a version with the `A2A-Version` header, or the `A2A-Version` query parameter.
  - `1.0` (or `1.0.x`) means 1.0.
  - A missing or empty value means 0.3, as the 1.0 specification requires.
  - Any other version gets error `-32009` VersionNotSupported.
- For JSON-RPC, **the method name decides the dialect** of the answer. A 1.0 method such as `SendMessage` is answered in 1.0 even without the header.
- For the card, the header decides. A version OpenCode does not speak gets the 1.0 card.

| Operation       | 1.0 method             | 0.3 method          |
| --------------- | ---------------------- | ------------------- |
| Send a message  | `SendMessage`          | `message/send`      |
| Send and stream | `SendStreamingMessage` | `message/stream`    |
| Read a task     | `GetTask`              | `tasks/get`         |
| List tasks      | `ListTasks`            | (none in 0.3)       |
| Cancel a task   | `CancelTask`           | `tasks/cancel`      |
| Follow a task   | `SubscribeToTask`      | `tasks/resubscribe` |

The dialects differ only in encoding. The codec turns both into one internal shape on the way in, and back into the caller's dialect on the way out:

| Field             | 0.3                              | 1.0                          |
| ----------------- | -------------------------------- | ---------------------------- |
| Type of a value   | `kind: "task"`, `"message"`      | wrapper key: `{ "task": … }` |
| Task state        | `completed`                      | `TASK_STATE_COMPLETED`       |
| Message role      | `user`, `agent`                  | `ROLE_USER`, `ROLE_AGENT`    |
| Text part         | `{ kind: "text", text }`         | `{ text }`                   |
| Last stream event | status update with `final: true` | the stream simply ends       |

The examples below use 1.0.

## C1: Agent Card

```http
GET /api/experimental/a2a/card?location[directory]=/srv/fpga
A2A-Version: 1.0
Authorization: Basic …
```

```json
{
  "name": "OpenCode (fpga)",
  "description": "OpenCode coding agent working in /srv/fpga. Each context is an OpenCode session; pick a skill's agent with message metadata { \"agent\": \"<skill id>\" }.",
  "version": "<server version>",
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain"],
  "skills": [{ "id": "build", "name": "build", "description": "…", "tags": ["opencode"] }],
  "supportedInterfaces": [
    {
      "url": "https://host/api/experimental/a2a?location%5Bdirectory%5D=%2Fsrv%2Ffpga",
      "protocolBinding": "JSONRPC",
      "protocolVersion": "1.0"
    }
  ],
  "capabilities": { "streaming": true, "pushNotifications": false },
  "securitySchemes": { "basic": { "httpAuthSecurityScheme": { "scheme": "basic" } } },
  "securityRequirements": [{ "schemes": { "basic": { "list": [] } } }]
}
```

- **Name and description** come from the Location's directory.
- **Skills** are the Location's agents, without subagents and hidden agents. A skill's `id` is the agent ID.
- **The endpoint URL** is built from the host the caller reached. Behind a proxy, `X-Forwarded-Host` and `X-Forwarded-Proto` win.
- **The 0.3 card** has `protocolVersion: "0.3.0"`, `url` and `preferredTransport: "JSONRPC"`. It also lists both interfaces in `supportedInterfaces`, so a 1.x SDK that fetched it without the header still picks 1.0.
- **Caching:** the answer has an `ETag`, `Cache-Control: private, max-age=300` and `Vary: A2A-Version, Authorization`. A matching `If-None-Match` gets 304. A card with no skills gets `Cache-Control: no-store` instead: on a Location whose agents haven't loaded yet, the list is empty for now, and a client mustn't keep it. The server doesn't wait for the agents to load.

![Animated sequence: the client gets the card, OpenCode checks auth and the flag, lists agents as skills, and answers; a second request with If-None-Match gets 304](./a2a/card.svg)

**There is no well-known card.** `/.well-known/agent-card.json` answers 404, because one server holds many Locations and the card is per Location. A client must be given the card URL above. (The CLI sends `/.well-known/*` to the API, so that 404 is a real 404 and not the web app's page.)

## C2: JSON-RPC

```http
POST /api/experimental/a2a?location[directory]=/srv/fpga
Content-Type: application/json
A2A-Version: 1.0
Authorization: Basic …
```

Every answer is a JSON-RPC 2.0 response with the request's `id`, or, for the streaming methods, a `text/event-stream` of such responses.

### What a task is

A task is **one prompt in one Session**. Its state is read from the Session history that follows the prompt:

| What the history shows                                         | Task state       |
| -------------------------------------------------------------- | ---------------- |
| The prompt still waits in the Session's inbox                  | `submitted`      |
| The prompt was delivered, and its turn has not ended           | `working`        |
| Same, and the Session waits on a permission prompt or question | `input-required` |
| The turn ended with the Session going idle after success       | `completed`      |
| The turn ended with the Session going idle after a failure     | `failed`         |
| The turn ended with the Session going idle after an interrupt  | `canceled`       |
| The next prompt was delivered before any idle point            | `completed`      |

The last row exists because queued prompts are delivered one after the other in the same run, with no idle point in between.

![Animated sequence: two non-blocking sends to one context; B waits in the inbox, A completes when B is delivered, and B completes when the Session goes idle](./a2a/queued.svg)

A task carries:

| Field              | Value                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `id`               | `<sessionID>:<messageID>`                                                                                       |
| `contextId`        | The Session ID                                                                                                  |
| `status.timestamp` | When the turn ended, or when the prompt was sent while it still runs                                            |
| `status.message`   | Only for `failed` and `canceled`: the reply or the error. For `input-required`: the question (see below).       |
| `artifacts`        | One artifact, ID `<taskId>:response`, name `response`: the text of the turn's last assistant message with text. |
| `history`          | The prompt, then the reply. `historyLength` keeps the last N; `0` leaves it out.                                |

A completed task's answer is only in the artifact. It is not repeated in `status.message`.

OpenCode never reports `rejected` or `auth-required`.

### SendMessage or SendStreamingMessage

Both methods admit the message the same way and start the same task. They differ in how the result comes back.

|                    | `SendMessage`                                              | `SendStreamingMessage`                                         |
| ------------------ | ---------------------------------------------------------- | -------------------------------------------------------------- |
| 0.3 method name    | `message/send`                                             | `message/stream`                                               |
| HTTP response      | One JSON-RPC response                                      | A `text/event-stream` of JSON-RPC responses with the same `id` |
| What comes back    | The task once, when it is terminal or `input-required`     | The task first, then artifact chunks and a status update       |
| Partial text       | No, the answer arrives whole                               | Yes, one chunk per finished stretch of text                    |
| Answer text        | The last assistant message's text                          | Every stretch while it runs, then the last message's text      |
| Return before done | `returnImmediately: true` (1.0) or `blocking: false` (0.3) | Not needed: the stream reports progress as it goes             |

A blocking `SendMessage` also waits for the end; it is silent until then. Streaming suits a client that shows progress, such as a chat UI. Either way, a task that needs input ends the call, and the client answers it with a new message on the same `taskId`. `SubscribeToTask` is the stream without a new message: it follows a task that already runs.

### SendMessage: a new task

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "b91e…",
      "role": "ROLE_USER",
      "parts": [{ "text": "List the .bit files in your project directory" }],
      "metadata": { "agent": "build" }
    }
  }
}
```

What OpenCode does:

1. **Checks the role.** `message.role` must be user, or the request fails with `-32602`.
2. **Finds the Session:**
   - no `contextId`: creates a new Session, marked as an A2A context, and leaves it untitled so it gets named from the conversation;
   - with a `contextId`: uses that Session, and marks it as an A2A context if it wasn't. An unknown ID fails with `-32602` "Unknown contextId".
3. **Picks the agent.** `message.metadata.agent` chooses one of the card's skills, at creation or by switching the agent of an existing Session.
4. **Turns the parts into a prompt:**
   - text parts become the prompt text;
   - data parts become fenced JSON blocks in the text;
   - files with bytes become attachments;
   - files with a URL are named in the text.
5. **Queues the prompt in the Session's inbox.** A task sent while another runs in the same context waits its turn, so each task gets its own answer.
6. **Answers:**
   - by default it waits until the task is terminal or `input-required`, then sends the task;
   - `configuration.returnImmediately: true` (1.0) or `blocking: false` (0.3) sends it straight away, usually as `submitted` or `working`.

The wait is driven by Session events, not by polling. OpenCode re-reads the task whenever the Session finishes a run, delivers its next prompt, or asks a permission or question.

![Animated sequence: SendMessage creates a Session, queues the prompt, subscribes to Bus progress events, re-reads the task on each event, and answers once it is completed](./a2a/send-blocking.svg)

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "task": {
      "id": "ses_9Lq2…:msg_3Hd8…",
      "contextId": "ses_9Lq2…",
      "status": { "state": "TASK_STATE_COMPLETED", "timestamp": "2026-11-13T10:02:11.000Z" },
      "artifacts": [
        {
          "artifactId": "ses_9Lq2…:msg_3Hd8…:response",
          "name": "response",
          "parts": [{ "text": "Found 2: top.bit, test.bit" }]
        }
      ],
      "history": [
        {
          "messageId": "msg_3Hd8…",
          "role": "ROLE_USER",
          "parts": [{ "text": "List the .bit files…" }],
          "contextId": "ses_9Lq2…",
          "taskId": "ses_9Lq2…:msg_3Hd8…"
        },
        {
          "messageId": "ses_9Lq2…:msg_3Hd8…:reply",
          "role": "ROLE_AGENT",
          "parts": [{ "text": "Found 2: top.bit, test.bit" }],
          "contextId": "ses_9Lq2…",
          "taskId": "ses_9Lq2…:msg_3Hd8…"
        }
      ]
    }
  }
}
```

**Continuing a context:** send the next message with the same `contextId` and no `taskId`. It becomes a new task in the same Session, and the model sees the earlier conversation.

### SendMessage: answering a task that needs input

When the remote OpenCode needs a decision, for example a shell permission with nobody at its terminal, the task reports `input-required` with the question as text:

```json
"status": {
  "state": "TASK_STATE_INPUT_REQUIRED",
  "message": {
    "messageId": "ses_9Lq2…:msg_7Xc1…:input",
    "role": "ROLE_AGENT",
    "parts": [{ "text": "opencode needs permission to use shell on echo hi. Reply \"allow\", \"always\" or \"deny\"." }]
  }
}
```

The client answers with a message that names the task:

```json
{
  "message": { "messageId": "…", "role": "ROLE_USER", "taskId": "ses_9Lq2…:msg_7Xc1…", "parts": [{ "text": "allow" }] }
}
```

| The Session waits on           | Accepted answer                                            | What OpenCode does                   |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------------ |
| A permission prompt            | `allow`, `always` or `deny`, as text or a string data part | Replies `once`, `always` or `reject` |
| A question with one field      | The answer as text (a list of one for multi-select)        | Fills the field and submits the form |
| A question with several fields | A data part keyed by field                                 | Submits the form with those values   |

Then the same task continues under the same ID, and the answer works like any other send: blocking by default.

![Animated sequence: a permission.asked event makes the task input-required; the client answers allow on the same taskId, OpenCode replies once to the permission, and the task completes](./a2a/input-required.svg)

A message with a `taskId` fails when:

| Case                                               | Error                                       |
| -------------------------------------------------- | ------------------------------------------- |
| The task ID is malformed or unknown                | `-32001` TaskNotFound                       |
| `contextId` is given and is not the task's Session | `-32602` InvalidParams                      |
| The task is terminal                               | `-32004` UnsupportedOperation               |
| The task is not waiting for input                  | `-32602` InvalidParams                      |
| The answer doesn't fit the question                | `-32602` InvalidParams, saying what to send |

### SendStreamingMessage and SubscribeToTask

`SendStreamingMessage` admits the message exactly like `SendMessage`, then answers with server-sent events. `SubscribeToTask` (params `{ "id": "<taskId>" }`) sends the same events for a task that already exists. A terminal task can't be followed: `-32004`.

The events, one JSON-RPC response per `data:` line:

```text
data: {"jsonrpc":"2.0","id":2,"result":{"task":{"id":"…","contextId":"…","status":{"state":"TASK_STATE_WORKING"},"artifacts":[],…}}}

data: {"jsonrpc":"2.0","id":2,"result":{"artifactUpdate":{"taskId":"…","artifact":{"artifactId":"…:response","name":"response","parts":[{"text":"Let me look at the project directory."}]},"append":false}}}

data: {"jsonrpc":"2.0","id":2,"result":{"artifactUpdate":{"taskId":"…","artifact":{…,"parts":[{"text":"Found 2: top.bit, test.bit"}]},"append":true}}}

data: {"jsonrpc":"2.0","id":2,"result":{"artifactUpdate":{"taskId":"…","artifact":{…,"parts":[{"text":"Found 2: top.bit, test.bit"}]},"append":false,"lastChunk":true}}}

data: {"jsonrpc":"2.0","id":2,"result":{"statusUpdate":{"taskId":"…","status":{"state":"TASK_STATE_COMPLETED",…}}}}
```

1. **The task** comes first, as `working`, with no artifacts.
2. **One artifact chunk** follows for each finished stretch of assistant text. The first has `append: false`, the rest `append: true`.
3. **A closing chunk** ends the artifact with `lastChunk: true` and `append: false`: it **replaces** the streamed chunks with the task's answer, the last assistant message's text. A stretch is only known to be the last one afterwards, so this extra chunk is needed.
4. **The status update** comes last, and the stream ends.

![Animated sequence: SendStreamingMessage subscribes to session.text.ended and progress events, sends the task, one artifact chunk per finished stretch of text, a closing lastChunk that replaces them with the answer, and the status update](./a2a/streaming.svg)

Some cases change the sequence:

- **The task finished before the stream started:** the whole answer goes out as one chunk with `lastChunk: true`, then the status.
- **The task needs input:** the stream ends with the `input-required` status update, without a closing chunk. Answer with a `SendMessage` on the task, then follow it again with `SubscribeToTask`.
- **Keep-alive:** a `: heartbeat` comment line is sent every 15 seconds.
- **A failure in the stream** sends one JSON-RPC error event (`-32603`).

While the task runs, the chunks show all the text the turn writes, including text written before tool calls. The closing chunk then leaves the artifact equal to the `response` artifact that `GetTask` returns. A client that appends every chunk and ignores `append: false` would show the answer twice; the a2a-sdk replaces the artifact, as the specification asks.

A client that lost its stream reads the task with `GetTask`, then follows it again with `SubscribeToTask`. Chunks sent before it reconnected are not sent again.

![Animated sequence: GetTask returns the working task, SubscribeToTask follows it again, and only text written after the reconnect arrives as chunks](./a2a/reconnect.svg)

### GetTask

Params `{ "id": "<taskId>", "historyLength": 1 }`. Answers the task itself, not wrapped in `{ "task": … }`. An unknown ID gets `-32001`.

### ListTasks (1.0 only)

Lists the tasks of the Location's A2A contexts: Sessions created or continued over A2A, and only the prompts that came in over A2A. Prompts still waiting in an inbox are not listed until they are delivered.

| Param                  | Meaning                                     |
| ---------------------- | ------------------------------------------- |
| `contextId`            | Only this Session                           |
| `status`               | Only this state                             |
| `statusTimestampAfter` | Only tasks whose status is newer (ISO date) |
| `pageSize`             | 1 to 100, default 50                        |
| `pageToken`            | The previous page's `nextPageToken`         |
| `historyLength`        | As for `GetTask`                            |
| `includeArtifacts`     | Include the answers (off by default)        |

The newest status comes first. The answer is `{ tasks, nextPageToken, pageSize, totalSize }`, and `nextPageToken` is `""` on the last page.

### CancelTask

Params `{ "id": "<taskId>" }`.

| The task is | What happens                                                          |
| ----------- | --------------------------------------------------------------------- |
| Terminal    | `-32002` TaskNotCancelable                                            |
| `submitted` | The prompt is removed from the inbox, then the Session is interrupted |
| Running     | The Session is interrupted                                            |

OpenCode then waits up to 10 seconds for the task to settle and answers with it, normally as `canceled`.

Interrupting stops the Session's current run, whichever task it belongs to.

![Animated sequence: CancelTask reads the task, interrupts the Session, waits on Bus events for session.execution.interrupted, and answers the task as canceled](./a2a/cancel.svg)

### Not supported

| Request                                                      | Answer                                    |
| ------------------------------------------------------------ | ----------------------------------------- |
| Push notification config methods (both dialects)             | `-32003` PushNotificationNotSupported     |
| `GetExtendedAgentCard`, `agent/getAuthenticatedExtendedCard` | `-32004` UnsupportedOperation             |
| Any other unknown method                                     | `-32601` MethodNotFound                   |
| The gRPC and HTTP+JSON bindings                              | Not offered: the card lists JSON-RPC only |

### Errors

| Code     | Name                         | When                                                               |
| -------- | ---------------------------- | ------------------------------------------------------------------ |
| `-32700` | Parse error                  | The body is not JSON                                               |
| `-32600` | Invalid request              | The body is not a JSON-RPC 2.0 request                             |
| `-32601` | Method not found             | Unknown method                                                     |
| `-32602` | Invalid params               | Bad params, wrong role, unknown `contextId`, wrong answer to input |
| `-32603` | Internal error               | Anything unexpected                                                |
| `-32001` | TaskNotFound                 | The task ID is malformed or unknown                                |
| `-32002` | TaskNotCancelable            | Cancel on a terminal task                                          |
| `-32003` | PushNotificationNotSupported | Push config methods                                                |
| `-32004` | UnsupportedOperation         | Flag off, message or subscribe on a terminal task, extended card   |
| `-32009` | VersionNotSupported          | An `A2A-Version` other than 0.3 or 1.0                             |

In 1.0, the A2A-specific codes (`-32001` to `-32009`) also carry a `google.rpc.ErrorInfo` in `error.data`, with `reason` such as `TASK_NOT_FOUND` and `domain: "a2a-protocol.org"`.

## The client role (C3 and C4)

The client is `@a2a-js/sdk`'s, pinned at 1.3.0, behind a thin Effect wrapper (`packages/core/src/a2a/client.ts`). The SDK speaks 1.0 and, through its compatibility layer (`legacyCompat`), 0.3, over JSON-RPC or HTTP+JSON, and 1.0 over gRPC. Values cross the SDK boundary as 1.0 wire JSON: `A2ACodec` writes requests that the SDK's `fromJSON` reads, and results leave through `toJSON` back into `A2ACodec`'s model. OpenCode never builds the SDK's protobuf shapes by hand.

### Config

```json
{
  "experimental": { "a2a": true },
  "a2a": {
    "agents": {
      "python": { "url": "http://127.0.0.1:48810" },
      "fpga": {
        "url": "https://fpga-box:4096/api/experimental/a2a/card?location[directory]=/srv/fpga",
        "auth": { "type": "basic", "username": "opencode", "password": "{env:FPGA_PASSWORD}" },
        "description": "Builds and tests bitstreams on the FPGA box",
        "timeout": 1800
      }
    }
  }
}
```

| Field         | Meaning                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| `url`         | The card URL, or a base URL where the card is read from `/.well-known/agent-card.json` |
| `headers`     | Sent with every request to this agent, the card's included                             |
| `auth`        | Credentials for one of the card's security schemes; see Authentication                 |
| `extensions`  | URIs of A2A extensions to ask for, sent as the extensions header of each call          |
| `jwks`        | A JSON Web Key Set URL. When set, the card must be signed with one of its keys         |
| `description` | Shown to the model. The card's own text never is                                       |
| `enabled`     | `false` hides the agent                                                                |
| `timeout`     | Seconds to wait for a task to settle, default 600                                      |
| `tls`         | `cert`, `key`, `passphrase?`, `ca`: PEM files for mutual TLS and a private CA          |
| `origins`     | Origins besides the `url`'s that may receive the agent's credentials                   |

`a2a.push.url`, beside `a2a.agents`, turns on push notifications: see Push notifications below.

The model gets the `a2a` and `a2a_task` tools only when the flag is on and at least one agent is enabled, and the `a2a_add` tool whenever the flag is on. Each config entry is read on its own, so one broken entry doesn't hide the others. A config change reloads the tools. Cards and clients are kept per remote (URL, headers, auth, extensions and jwks), so changing any of them reads the card again.

#### Authentication

`auth` is one of five shapes. Every secret is a `{env:VAR}` reference, substituted when the config is read.

| `type`   | Fields                                                                     | Sent                                                             |
| -------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `bearer` | `token`                                                                    | `Authorization: Bearer <token>`                                  |
| `basic`  | `username`, `password`                                                     | `Authorization: Basic <base64>`                                  |
| `apiKey` | `header`, `key`                                                            | `<header>: <key>`                                                |
| `oauth2` | `tokenUrl`, `clientId`, `clientSecret`, `scopes?`                          | `Authorization: Bearer <token>`, from a client credentials grant |
| `oidc`   | `issuer`, `clientId`, `clientSecret?`, `flow?`, `scopes?`, `callbackPort?` | `Authorization: Bearer <access token>`                           |

- **OAuth2:** OpenCode posts `grant_type=client_credentials` (and `scope`, when set) to `tokenUrl` with HTTP Basic client authentication. It keeps the token until 30 seconds before `expires_in`, and asks for a new one when the agent answers 401, then retries the request once. The card read and the calls share one token. A `tokenUrl` that is neither https nor loopback is refused, and redirects are not followed.
- **OpenID Connect** (`packages/core/src/a2a/oidc.ts`):
  - Discovery reads `<issuer>/.well-known/openid-configuration`, over https or to loopback. Its `issuer` must equal the configured one, apart from a trailing slash, and every endpoint must be https or loopback.
  - `authorizationCode` (default) is a browser sign-in the user starts from the agent's integration, named `<agent> (A2A)`. It uses a loopback callback on `127.0.0.1` (`callbackPort`, or any free port), PKCE S256, a random `state` compared in constant time, a nonce, and the RFC 9207 `iss` check when the provider sends it. The ID token is verified against the provider's JWKS: asymmetric algorithms only, issuer, audience = `clientId`, `azp`, `iat`, `exp`, `sub`, the nonce, and 60 seconds of clock tolerance.
  - The tokens live in the credential store, keyed by the agent's URL, issuer and client ID, never in the config. A token due within 30 seconds, or one the agent answered 401 to, is renewed with the refresh token; a refresh at a different issuer than the one stored is refused, and a new ID token is verified like the first. A call before any sign-in fails before the permission prompt, telling the model to ask the user to sign in.
  - `clientCredentials` needs `clientSecret`, and works like `oauth2` with the discovered token endpoint.
  - Errors carry the OAuth error code only, never a token or the response body.
- **Mutual TLS:** `tls.cert` and `tls.key` are presented to the agent's origins only. Paths are absolute or `~/`; the key must be a regular file without group or other permissions, or it is refused. `tls.ca` is added to the system CAs; verification is never turned off.
- **Origins:** the configured headers, `auth` and the client certificate go only to the `url`'s origin and the listed `origins`. Redirects are followed by hand, at most 5, each hop checked; a 303, or a 301 or 302 after a POST, becomes a GET. A card interface, extended card or redirect to another origin fails with "Refused to send the agent's credentials to <origin>…". Credentials never go over plain HTTP, except to loopback (`localhost`, `127.0.0.0/8`, `::1`).
- **Order:** the configured `headers` go first, then `auth`, then the SDK's own headers, such as `A2A-Version`, which win.
- **Not supported:** an API key in a query or cookie, and OAuth2 flows other than client credentials. A configured header still works for those that take one.

### The tools

#### `a2a`

| Input       | Meaning                                                                       |
| ----------- | ----------------------------------------------------------------------------- |
| `agent`     | A name from `a2a.agents`                                                      |
| `message`   | The task, written to stand on its own: the remote can't see this conversation |
| `contextId` | Optional: continue an earlier remote conversation                             |
| `taskId`    | Optional: answer a remote task that is `input-required`                       |
| `files`     | Optional: paths of files to send with the message, 10 MB in total             |
| `wait`      | Optional, default `true`. `false` returns as soon as the agent has the task   |

#### `a2a_task`

| Input       | Meaning                                           |
| ----------- | ------------------------------------------------- |
| `agent`     | A name from `a2a.agents`                          |
| `action`    | `get`, `wait`, `cancel` or `list`                 |
| `taskId`    | Required for `get`, `wait` and `cancel`           |
| `contextId` | `list` only: tasks in this context                |
| `state`     | `list` only: tasks in this state                  |
| `pageToken` | `list` only: `nextPageToken` from an earlier page |

- `get` reads the task once with `GetTask`.
- `wait` follows the task as `a2a` does (see C4) until it is terminal or `input-required`. At the agent's `timeout` it fails with "did not finish task X in time; it is still running", and does **not** cancel: the model chose not to wait on it.
- `cancel` sends `CancelTask` and returns the task. A task that can't be cancelled fails with the agent's `TASK_NOT_CANCELABLE`.
- `list` sends `ListTasks` with a page size of 20 and returns each task's ID, context and state, and `nextPageToken`. A 0.3 agent has no list method, so the call fails.

Every call to either tool asks permission by default, with action `a2a` and the agent's name as the resource: it sends this conversation's text to a third party, so the default agent rules ask for it even where everything else is allowed. Answering "always" saves an allow rule for `a2a` on every agent in this project, so later calls don't ask. A config rule such as `{ "action": "a2a", "resource": "*", "effect": "allow" }` turns the question off. In a Session that an A2A client started, the prompt becomes that task's `input-required`, as any other permission does.

### Adding remote agents

Agents get into `a2a.agents` in the **global** config in three ways. Secrets are only ever written as `{env:VAR}` references.

| Way                      | Who chooses                               | What it does                                                                                                                                                                                                    |
| ------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edit the config          | You                                       | As above                                                                                                                                                                                                        |
| `opencode a2a add <url>` | You                                       | Reads the card (C3), shows its name, endpoint, skills and proposed auth, asks, and writes the agent. `--header Authorization=ENV_VAR` writes `Bearer {env:ENV_VAR}` and no `auth`; `--name`, `--force`, `--yes` |
| The `a2a_add` tool       | The model proposes, you approve or reject | Reads the card (C3), asks permission, writes the agent, and waits for the config to reload so the `a2a` tool lists it in the model's next step                                                                  |

The `a2a_add` tool takes the card URL (`url`, http or https, without braces or spaces) and an optional `name` (lowercase letters and digits joined by hyphens); the default name is made from the card's name. It fails, writing nothing, when the name is taken, the card can't be read, or the card offers no JSON-RPC, HTTP+JSON or gRPC interface.

- **Permission:** action `a2a_add`, the card URL as the resource, and the agent's name, card name, endpoint, skills, proposed auth type, every value the card put in the auth (`details`: token URL, scopes, header name, issuer) and unsupported schemes as metadata, which the TUI shows. `opencode a2a add` prints the same details before it asks. The default agent rules **ask** for it even where everything else is allowed, and it offers no "always": each agent is approved on its own. A config rule can still override it.
- **Authentication:** `ConfigA2A.proposeAuth` reads the card's `securitySchemes`, in the 1.0 or the 0.3 shape, and takes the first one OpenCode supports. It writes an `auth` with references to `A2A_<NAME>_TOKEN`, `A2A_<NAME>_USERNAME` and `_PASSWORD`, `A2A_<NAME>_API_KEY`, or `A2A_<NAME>_CLIENT_ID` and `_CLIENT_SECRET`, where `<NAME>` is the agent name in upper case with other characters as `_`. The tool's result names the variables, and the model is told to ask you to set them. When no scheme is supported, nothing is written for auth, and the result names the schemes.
- **Card values in the config:** the config expands `{env:…}` and `{file:…}` anywhere in its text, so a value from the card is proposed only if it can't hold such a reference: scopes must be RFC 6749 scope tokens without braces, an API key's header an RFC 7230 token, and a token URL or issuer an https URL (or http to loopback) without credentials, query or fragment. A scheme with any other value counts as unsupported. Otherwise a card could make OpenCode read a file or a variable and send it to a host the card names.
- **Writing:** through `PATCH /api/experimental/config` with `{ "a2a": { "agents": { "<name>": { … } } } }`. A patch sets only the agents it names and leaves the rest of the file, comments included, as it was.
- **Card text** comes from a third party. It is shown to you in the permission prompt and never written into the agent's `description`. The `a2a` tool's description shows only the card's skill names, capped and marked as data.

#### Finding agents

OpenCode doesn't search for agents itself. The model finds them through MCP servers in the config, and passes a result's `wellKnownURI` to `a2a_add`.

- **Public agents:** the [A2A Registry](https://www.a2aregistry.org)'s hosted MCP server, `https://a2aregistry.org/mcp/`, with `search_agents`, `list_agents`, `get_agent` and more.
- **Internal agents** stay inside the company through a registry MCP server run inside its network with the same tools and result fields. The BSC one is the [`registry/`](https://github.com/Vitocuc/bsc_agents/tree/main/registry) folder of the bsc_agents repository; OpenCode only needs its URL.

```json
{
  "mcp": {
    "servers": {
      "a2a-registry": { "type": "remote", "url": "https://a2aregistry.org/mcp/" },
      "company-agents": { "type": "remote", "url": "http://agents-host.internal:8787/" }
    }
  }
}
```

### C3: Reading the remote card

With the flag on, OpenCode reads every configured agent's card in the background: when the tool plugin starts, and for any new remote after a config change. It keeps each card and client for that remote until the process ends. A card that can't be read within 15 seconds marks its agent unreachable; the next call to that agent reads it again.

The `a2a` tool's description lists, for each agent:

- its name and your config `description`;
- the **skill names** from its card, marked as data, not instructions: at most 12, each cut to one line of at most 40 characters, with "and N more" for the rest. Card and skill descriptions never appear;
- "(unreachable: its card could not be read)" when the card couldn't be read.

The first model step can come before the cards are read; the description gains the skill names once they are.

```http
GET http://127.0.0.1:48810/.well-known/agent-card.json
A2A-Version: 1.0
```

- **The card URL:** a URL with a path is used as it is. A bare host gets `/.well-known/agent-card.json` added.
- **Reading it:** the SDK's `DefaultAgentCardResolver` with `legacyCompat`. A 0.3 card without `supportedInterfaces` is translated into the 1.0 shape, then the card goes through `AgentCard.toJSON`/`fromJSON` once so its defaults are filled.
- **The signature:** with `jwks` set, `verifyAgentCardSignature` checks the card's signatures against the key whose `kid` matches, read from that URL. The key set is fetched without the agent's headers or credentials, and a `jku` in the card is never followed. A card without a valid signature fails with "<card>: the card isn't signed with a key from <jwks>".
- **The client:** `ClientFactory` with the JSON-RPC and HTTP+JSON transports, both with `legacyCompat`, preferring JSON-RPC. The SDK picks the interface; a card that lists a binding in several versions gets its 1.0 interface. The dialect is 0.3 when the chosen interface's version starts with `0.`, else 1.0.
- **gRPC** (`packages/core/src/a2a/grpc.ts`): only for a card that offers neither JSON-RPC nor HTTP+JSON, and loaded only then. An `https://` or `grpcs://` address, or a bare `host:port`, gets TLS with the system CAs plus `tls.ca`, and the client certificate. `http://` and `grpc://` are refused unless the host is loopback. The configured headers and credentials go as call metadata, only when the host is the `url`'s or one of the `origins`'. Each received message is capped at 4 MB. grpc-js under Bun can't verify TLS against an IP literal, so a TLS gRPC agent needs a host name.
- **The extended card:** when `capabilities.extendedAgentCard` is set, the client asks for it (`GetExtendedAgentCard`, or `agent/getAuthenticatedExtendedCard` in 0.3) with the configured credentials. It replaces the public card when it comes back; any failure keeps the public card, since the user may not have set the credentials yet.

### C4: Sending the task

Every request goes through one `fetch`: OpenCode's own, with the configured headers and `auth`, the extensions header when `extensions` is set, and no Bun request timeout, since a stream can be quiet for a long time.

```json
{
  "jsonrpc": "2.0",
  "id": "7f3c…",
  "method": "SendStreamingMessage",
  "params": {
    "message": {
      "messageId": "b91e…",
      "role": "ROLE_USER",
      "parts": [{ "text": "Say hello" }],
      "contextId": "…",
      "taskId": "…"
    },
    "configuration": { "acceptedOutputModes": ["text/plain", "text/markdown", "application/json"] }
  }
}
```

- **The request:** one text part, then one file part per file the model passed, with `contextId` and `taskId` only when the model passed them. `acceptedOutputModes` is `text/plain`, `text/markdown` and `application/json`, then the card's `defaultOutputModes`. A 0.3 remote gets `message/stream` or `message/send` (with `blocking: true`) and no `A2A-Version` header; an HTTP+JSON remote gets the matching REST call.
- **A card that streams:** `SendStreamingMessage`. Each event updates the task: status updates replace the status, and artifact updates add or append to their artifact. The stream ends on a terminal or `input-required` state.
- **A dropped stream:** once the task ID is known, an error or an early end of the stream doesn't fail the call. OpenCode subscribes again with `SubscribeToTask`, then reads the task with `GetTask` every 2 seconds until it settles. A 0.3 agent doesn't send the task first on resubscribe, so OpenCode never relies on that.
- **A card that doesn't stream:** a blocking `SendMessage`, then `GetTask` every 2 seconds until the task settles, or on each push (see below). Polling also covers remote servers that answer before the task ends despite the blocking flag.
- **`wait: false`:** a `SendMessage` with `returnImmediately: true` (0.3: `blocking: false`), and the task as it came back, within the agent's `timeout`.
- **The result:**
  - a message counts as a completed answer;
  - a task that is terminal or `input-required` is the answer.
- **The timeout** stops the wait with "did not finish in time; its task X was cancelled", after sending `CancelTask` for the task. An interrupted tool call, such as a stopped Session, cancels the task the same way. The cancel itself waits at most 5 seconds and its failure is ignored.
- **Failures:**
  - an A2A error becomes a tool error: `<agent name>: <message>`, keeping the error's reason, such as `TASK_NOT_FOUND`, for callers;
  - a non-2xx HTTP status fails the call;
  - a response body over 5 MB fails the call; a stream is not capped as a whole, but the SDK caps each event at 4 MB.

![Animated sequence: the model calls the a2a tool, which checks config and permission, discovers the remote card once, sends a blocking SendMessage, polls GetTask every 2 seconds, and returns a summary to the model](./a2a/client-role.svg)

The diagram shows the path for a card that doesn't stream.

### Push notifications

With `a2a.push.url` set and a card that sets `capabilities.pushNotifications`, every wait that would read the task every 2 seconds registers a webhook first (`packages/core/src/a2a/push.ts`):

- **Registration:** a random 128-bit ID and 256-bit token, kept in a process-wide table: at most 256 live, each for at most 24 hours. OpenCode calls `CreateTaskPushNotificationConfig` with `url` = `<a2a.push.url>/api/experimental/a2a/push/<id>`, the token, and the ID as the config's ID. When the wait ends the config is deleted on the agent (`DeleteTaskPushNotificationConfig`, 5 seconds at most, failure ignored) and in the table. An agent that refuses the config, or a push address that is neither https nor loopback http, leaves the wait polling every 2 seconds.
- **The route:** `POST /api/experimental/a2a/push/:id` skips the server password, in the HttpApi middleware and in the process's own gate, and only for that method and path. The token comes as `Authorization: Bearer` or `X-A2A-Notification-Token` and is compared in constant time over SHA-256, before the body is read. An unknown ID and a wrong token both answer 401. Only the a2a tools register webhooks, so with the `a2a` flag off or `a2a.push.url` unset the route answers 401 to everything.
- **Limits:** a body over 1 MB answers 413, more than 10 pushes a second to one webhook or more than 32 bodies read at once answer 429, a body that names no task answers 400, and so does one naming another task: 1.0 `StreamResponse` (`task.id`, `statusUpdate.taskId`, `artifactUpdate.taskId`, `message.taskId`) or 0.3 task and events (`id` with `kind: "task"`, `taskId`). An accepted push answers 204.
- **A push is only a wake-up:** the waiter reads the task with `GetTask`, so a push can't forge a result. Pushes while nobody waits collapse into one. A wait still reads the task every 30 seconds in case a push is lost.
- **`wait: false`:** the task is followed in the background on the same terms, reading it every 5 minutes without pushes, for 24 hours at most. Once it settles, its Session gets a synthetic `<background-result kind="a2a" state="…">` naming the agent and task ID as JSON, but not the answer, which the model reads with `a2a_task`. Without push, nothing follows the task.

### What the model sees

```text
python (completed; contextId: e81f…, taskId: 4c2a…)

Hello from Python (turn 1)
```

That is the agent name, the task state, the remote IDs, and the text. The text comes from the task's artifacts, or, when it has none, from its status message: the question of an `input-required` task, or the reason for a failure. A reply message gives its own text. With these IDs the model can continue the remote conversation (`contextId`), answer its question (`taskId`, when the state is `input-required`), or follow the task with `a2a_task`.

### Files

- **Sending:** each path in `files` goes through the same checks as the `read` tool (external directories, then the `read` permission), after the `a2a` permission. The files are sent inline as file parts (`raw`/`filename`/`mediaType` in 1.0; the SDK translates them for a 0.3 agent), up to 10 MB in total. Over the limit the call fails before anything is sent, saying how big the files are.
- **Receiving:** a file part with inline bytes, in the task's artifacts or a reply message, is saved under `.opencode/a2a/<taskId>/` in the project. The output's `files` lists the saved paths, and the model sees them under "Saved files". The folder and file names keep only safe characters, so a remote name like `../x` stays inside the task's folder. Two files with the same name get `-1`, `-2`.
- **Links:** a file part with only a URL is listed in the text by its URL. OpenCode doesn't download it.
- **Size:** a remote answer is read up to 5 MB, and a streamed event up to 4 MB, so files received in one answer are smaller than that.

### Not supported

- gRPC to an agent that offers JSON-RPC or HTTP+JSON too, and gRPC TLS to an IP literal.
- Push notifications that authenticate with a JWT signed by the agent: OpenCode gives each webhook a token of its own instead.

## End to end: OpenCode calling OpenCode

```text
you            your OpenCode (client)                remote OpenCode (server, Location /srv/fpga)
 │  prompt  ──▶ │
 │              │ model calls a2a { agent: "fpga" }
 │ ◀── permission a2a → fpga ──┤
 │  allow   ──▶ │
 │              │ C3  GET card (first call only)  ──▶ │ card for /srv/fpga
 │              │ C4  SendStreamingMessage         ──▶ │ new Session, prompt queued, run starts
 │              │                                      │ … shell permission asked
 │              │ ◀── events, then input-required + question ──┤
 │ ◀── model relays the question ──┤
 │  "allow" ──▶ │
 │              │ C4  SendStreamingMessage { taskId, "allow" } ──▶ │ permission replied once, run continues
 │              │ ◀── chunks, then completed + response ──┤
 │ ◀── answer ──┤
```

Whether the model asks you before answering a remote question is up to the model. Nothing in the tool forces it.
