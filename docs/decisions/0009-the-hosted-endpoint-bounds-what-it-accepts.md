# 0009. The hosted endpoint bounds what it accepts

Date: 2026-12-19
Status: Accepted — shipped in PR #1

## Context

The feedback build (`api/chat.ts`) spends the owner's Anthropic credit on
every call. It is a charity project: the owner pays willingly, but the cost
must stay in proportion to the families it serves.

A security review on 2026-12-19 found the input side open in two places:

- **The draft was never checked.** The browser sends it back on every turn
  and `describeDraft` writes it into the prompt as JSON. Any key of any
  length reached the model, which made `LIMITS` on the history pointless: a
  caller could put megabytes in the draft instead.
- **Nothing limited calls.** The passcode could be guessed without limit, and
  anyone holding it could call as fast as the network allows.

## Decision

**Everything the browser sends is checked against the shape the page
produces, and calls are limited per address.**

- `DraftSchema` (zod, strict): only the fields the page and `applyTurn`
  produce, each with a length ceiling; unknown keys, wrong kinds and
  impossible dates are refused with 400. The whole draft is bounded to a few
  kilobytes.
- History entries must be plain `user` or `assistant` turns with string
  content.
- The passcode is compared with `timingSafeEqual` over SHA-256 digests.
- `api/_throttle.ts`: 10 wrong passcodes per address per 10 minutes, then
  refused unchecked; 30 calls per address per 10 minutes past the passcode.
- A Vercel Firewall rate-limit rule on `/api/chat` (DEPLOY.md) is the layer
  that holds across instances. It is configured in the dashboard, not in
  code.

The spending limit on the key stays the final ceiling.

## What this trades away

- **The in-code throttle is per warm instance.** Parallel instances and cold
  starts each keep their own count. It stops a naive loop, not a determined
  caller; the Firewall rule and the spend limit are what hold.
- **A ceiling can lock out an honest conversation.** Most draft values were
  written by the model on an earlier turn. If it ever writes a value past its
  ceiling (a 250-character "name"), the next turn is refused. The ceilings
  are generous to make this unlikely; ADR 0010 proposes clipping model output
  so it cannot happen.

## What this rules out

- Trusting any field because the page "always" sends it correctly. The page
  is not the only client; `/api/chat` is a public address.
- Unknown keys passed through silently. They are refused, not stripped.

## What this does not address

This bounds what goes **in**. It does nothing about what comes **out**: the
reply is still free text up to `max_tokens: 4000`, so a passcode holder can
steer the model off task and get a long answer on the owner's bill. That is
ADR 0010.
