# Changelog

## 0.3.0

n8n's manual review asked for the optional fields to live in an Options collection (the lint rule `@n8n/community-nodes/non-required-fields-in-collection`). Nothing changes in what the node sends.

- **Send Message**: Title is now under **Options**. **Priority** stays where it is and is marked required (it always has a value, Normal by default).
- **Report Job Status**: Log Text is now under **Options**.
- **Ask a Question**: Answers, Typed Reply, Default Answer, Expires After and Title are now under **Options**; Wait (Seconds) stays and is marked required. A notice on the node says that a question needs Answers or a typed reply.
- **Get Answer**: Wait (Seconds) is marked required.
- **A workflow saved with 0.2.1 or earlier keeps working**: its Title (Send Message, Ask a Question) and Log Text (Report Job Status) still apply, from hidden fields, until you set the option; an option you set wins, and an empty one clears the old value.
- **Ask a Question in a workflow saved with 0.2.0 or 0.2.1**: Answers, Typed Reply, Default Answer and Expires After were not kept (they came in 0.2.0, a day before). Add them under Options again: until then the node stops with "The question needs answers to tap or a typed reply".

## 0.2.1

- The credential has a test request, as n8n's automated review requires: it reads the status of message 1 on the channel, which has no effect (nothing is sent and nobody is notified). A channel address that is not a channel fails the test with a clear message; an address of a real channel passes. Before, the test only checked the shape of the address.

## 0.2.0

- New operation **Ask a Question**: a question with answers to tap and/or a typed reply, with a wait for the answer, a default answer, an expiry, a callback address and an idempotency key. The answer is in the output.
- New operation **Get Answer**: reads a question's answer by its message ID, optionally holding the read.
- **Send Message** and **Ask a Question** take a Ring and a Picture option.
- The answer a person typed is kept in the output as it is.
- A question whose wait runs out closes with its default answer, if it has one: the output has the default as the answer and `ask.answered_via` is `default`.
- Placeholders start with "e.g." and the error texts avoid the word "error", as n8n's node guidelines ask.

## 0.1.2

- The description, README and keywords say the app is for Android and iPhone (the iPhone app is on the App Store since 2026-12-06). No change to how the node works.

## 0.1.1

- Published from this repository's publish workflow with npm trusted publishing (no npm token). No change to the node.

## 0.1.0

- First version: the Anypush node (Send Message, Report Job Status) and the Anypush Channel API credential.
