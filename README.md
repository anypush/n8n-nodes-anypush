# n8n-nodes-anypush

An [n8n](https://n8n.io) community node for [anypush](https://anypush.app): send push notifications, and report
a job's exit status, from a workflow to an anypush channel on your Android phone or iPhone.

anypush is an app for Android (on Google Play as `app.anypush`, Android 7 and up) and iPhone (on the App Store,
iOS 15 and up). You make a channel in the app and copy its address. Free to start, no ads. Scripts and webhooks:
https://anypush.app/webhooks.

- [Installation](#installation)
- [Credentials](#credentials)
- [Operations](#operations)
- [Errors](#errors)
- [Example workflow](#example-workflow)
- [Compatibility](#compatibility)
- [Development](#development)

## Installation

Follow the [community nodes installation guide](https://docs.n8n.io/integrations/community-nodes/installation/)
in the n8n documentation. In short, on a self-hosted n8n, as an owner or admin:

1. Open **Settings > Community Nodes**.
2. Select **Install**.
3. Enter `n8n-nodes-anypush`, confirm the prompt (n8n asks it for every community node that is not verified), and select
   **Install**.

The node then shows up in the nodes panel as **Anypush**.

## Credentials

Create an **Anypush Channel API** credential. It has one field:

- **Channel Address**: the channel's address as the anypush app shows it, `https://anypush.app/h/YOUR_CHANNEL_TOKEN`,
  or the token alone.

The address is a secret. Anyone who has it can push to your phone. Keep it in the credential, not in a node field or
an expression, and do not paste it into issues or shared workflows. The node never writes it to its output or its
error messages.

The credential test reads the status of message 1 on the channel. That has no effect: nothing is sent, nobody is
notified, and the channel's "tell me when this goes quiet" clock is not touched. An address that is not a channel fails
the test with "There is no channel at this address"; the address of a real channel passes.

## Operations

### Send Message

Pushes a notification to the channel.

| Field                     | Required | Notes                                                                                                                      |
| ------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| Message                   | yes      | 1 to 4096 characters                                                                                                       |
| Priority                  | yes      | Low, Normal (default) or High                                                                                              |
| Options > Title           | no       | at most 256 characters                                                                                                     |
| Options > URL             | no       | http or https; opened when the notification is tapped                                                                      |
| Options > Idempotency Key | no       | the same key on the same channel within a day sends once; anypush answers the first message again with `"duplicate": true` |
| Options > Ring            | no       | the phone rings, where the channel allows it, for what cannot wait                                                         |
| Options > Picture         | no       | the https address of a PNG, JPEG or WebP picture of at most 5 MB, shown with the message                                   |

The request is `POST https://anypush.app/h/<token>` with a JSON body. If you turn on the node's **Retry On Fail**
setting, set an Idempotency Key that is the same for each try of one logical message (for example an expression on
the item's ID), so a retry does not push twice.

Output, one item per input item:

```json
{ "id": 1042, "duplicate": false }
```

anypush also answers with a `status_url`. The node leaves it out of the output, because it contains the channel
address; it leaves out any other field that carries the address or a token too.

### Ask a Question

Asks the person a question on their phone, with answers to tap, a typed reply, or both. With a wait, the node holds
the item until the answer comes and puts it in the output, so the rest of the workflow can act on what the person
decided.

| Field                     | Required | Notes                                                                                           |
| ------------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| Message                   | yes      | the question, 1 to 4096 characters                                                              |
| Wait (Seconds)            | yes      | 0 to 900, default 60; with 0 the node returns at once                                          |
| Options > Answers         | no\*     | 2 to 8 answers to tap, separated by commas, each at most 32 characters                          |
| Options > Typed Reply     | no\*     | the person may type an answer, alone or beside the answers to tap                               |
| Options > Default Answer  | no       | one of the answers: the answer when the wait runs out or the question expires and nobody answered |
| Options > Expires After   | no       | such as `30m` or `2h`; 24 hours when empty, at most 7 days                                      |
| Options > Title           | no       | at most 256 characters                                                                          |
| Options > Callback URL    | no       | an https address that gets the outcome in a signed POST once the question ends                  |
| Options > Idempotency Key | no       | the same key within a day sends the question once; a retry waits on the same question           |
| Options > Picture, Ring   | no       | as in Send Message                                                                              |
| Options > Sensitive       | no       | answered only in the app, signed in                                                             |

\* A question needs Answers, Typed Reply, or both: add them under Options.

Output when someone answered:

```json
{ "id": 2143, "answer": "Deploy", "timed_out": false, "ask": { "status": "answered", "answer": "Deploy" } }
```

When the wait runs out, `timed_out` is `true`. With a **Default Answer** the question closes with it: `answer` is the
default and `ask.answered_via` is `default`, so a timer's answer is told from a person's. Without one there is no
`answer` yet, the question stays open on the phone until it expires, and **Get Answer** reads it later. Choose the
safe answer as the default, and treat "no answer" as no.

A wait keeps the execution running. On n8n Cloud your plan's execution time limit applies, and a long wait on a
busy instance holds a worker. For anything longer than a few minutes, use a Wait of 0 and read the answer later with
**Get Answer**, or set a Callback URL (for example the resume URL of a Wait node) so n8n is called when the question
ends.

A typed reply is free text from a person: compare it, and do not run it as code or put it into a shell command.

### Get Answer

Reads a question's answer by its message ID (the `id` that **Ask a Question** returned), and can hold the read for
up to 900 seconds when the answer has not come yet. The output has the `ask` object with its `status` and `answer`.

### Report Job Status

Reports a job's exit status, as a shell prints it (`$?`), for example after a backup or a cron job.

| Field       | Required | Notes                                               |
| ----------- | -------- | --------------------------------------------------- |
| Exit Status | yes      | 0 to 255                                            |
| Options > Log Text | no | the end of the job's log; shown as the alert's text |

- `0` is a silent heartbeat: no notification. It restarts the channel's "tell me when this goes quiet" clock.
- `1` to `255` is a high-priority alert, "Exited with status N", with the end of the Log Text as its text. anypush
  sends at most one alert an hour per status.

The request is `POST https://anypush.app/h/<token>/<status>` with the log text as a plain-text body. A check-in
channel does not take job statuses and answers 409.

## Errors

| anypush answers         | The node reports                                                                                                           | Retry? |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------ |
| 404                     | No anypush channel at this address: the address is wrong, or the channel was deleted                                       | no     |
| 409 (Report Job Status) | This anypush channel does not take job statuses (a check-in channel)                                                       | no     |
| 413                     | The message is too large for anypush: the whole request may be at most 64 KiB                                              | no     |
| 422                     | anypush refused the message, with anypush's reason (for example "The message is required.")                                | no     |
| 429                     | Too many messages to this anypush channel: 60 a minute per channel, or the app's daily cap; with the `Retry-After` seconds | later  |
| 503                     | anypush is briefly unavailable, with the `Retry-After` seconds                                                             | yes    |

The node also checks the fields before it sends: an empty message, a URL that is not http or https, or an exit status
outside 0 to 255 stops the item without a request.

With **Continue On Fail** (Settings > On Error > Continue), a failed item becomes an output item such as:

```json
{
	"error": "No anypush channel at this address",
	"description": "The channel address in the credential is wrong, or the channel was deleted. Copy the address from the anypush app again.",
	"httpCode": "404"
}
```

## Example workflow

A heartbeat for n8n itself: every 5 minutes the workflow reports exit status 0, which pushes nothing and restarts the
channel's "tell me when this goes quiet" clock. If n8n stops, the heartbeats stop. Import it with **Workflows > Import
from File** (or paste it on the canvas), then pick your Anypush Channel API credential in the anypush node.

```json
{
	"name": "anypush heartbeat",
	"nodes": [
		{
			"parameters": { "rule": { "interval": [{ "field": "minutes", "minutesInterval": 5 }] } },
			"name": "Every 5 minutes",
			"type": "n8n-nodes-base.scheduleTrigger",
			"typeVersion": 1.2,
			"position": [0, 0]
		},
		{
			"parameters": { "operation": "reportJobStatus", "status": 0 },
			"name": "Heartbeat to anypush",
			"type": "n8n-nodes-anypush.anypush",
			"typeVersion": 1,
			"position": [220, 0]
		}
	],
	"connections": {
		"Every 5 minutes": {
			"main": [[{ "node": "Heartbeat to anypush", "type": "main", "index": 0 }]]
		}
	}
}
```

To send a message instead, set **Operation** to **Send Message**, for example with the message
`{{ $workflow.name }} needs attention` and priority High, on the error output of the node you watch.

## Compatibility

Built with [@n8n/node-cli](https://www.npmjs.com/package/@n8n/node-cli) 0.58.6 against `n8n-workflow` 2.49.4
(n8n nodes API version 1). The package has no runtime dependencies.

## Development

```bash
npm install
npm run lint
npm run build
npm test        # builds, then runs test/*.test.mjs with node:test (no n8n server, no network)
npm run dev     # starts a local n8n with the node loaded (needs Docker or Podman)
```

The tests replace n8n's request helper with a fake and use a fake channel token.

## Resources

- [anypush](https://anypush.app) and its [scripts and webhooks page](https://anypush.app/webhooks)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)

## License

[MIT](LICENSE.md)
