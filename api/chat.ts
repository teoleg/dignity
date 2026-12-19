/**
 * The one server endpoint: advance the dialogue by a turn.
 *
 * The API key lives here and nowhere else — the browser never sees it. The
 * response is the same `Turn` the library produces, so the page renders
 * exactly what the tested code decided, not what the model said.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { z } from "zod";
import { Conversation } from "../src/lib/conversation-claude.js";
import type { Draft, Message } from "../src/lib/conversation.js";
import { Throttle, clientAddress } from "./_throttle.js";

/** A shared passcode, so a stray link cannot spend the owner's credit. */
const PASSCODE = process.env.DIGNITY_PASSCODE ?? "";
/** Sonnet by default: this is a feedback build, not the final quality bar. */
const MODEL = process.env.DIGNITY_MODEL ?? "claude-sonnet-5";

/**
 * Limits on what one request may carry.
 *
 * Not about correctness — about the bill. The endpoint spends the owner's
 * credit on every call, and cost is driven by how much text goes to the
 * model. Without a cap, anyone past the passcode can send a megabyte of
 * history per request and multiply the spend by a thousand. A real order is
 * a few dozen short turns.
 */
export const LIMITS = { messages: 80, perMessage: 4000, total: 60_000 } as const;

/** Is this request small enough to serve? Reason to refuse it, or null. */
export function tooLarge(history: readonly Message[]): string | null {
  if (history.length > LIMITS.messages) return "too many messages";
  let total = 0;
  for (const m of history) {
    const n = typeof m?.content === "string" ? m.content.length : 0;
    if (n > LIMITS.perMessage) return "a message is too long";
    total += n;
  }
  return total > LIMITS.total ? "the conversation is too long" : null;
}

/**
 * The only shape a draft may have.
 *
 * The draft comes back from the browser on every turn and is written into
 * the prompt as JSON (`describeDraft`). Unchecked, it was a second way in
 * around `LIMITS`: any key, any length, straight to the model and the bill.
 * So it is held to exactly the fields the page and `applyTurn` produce, each
 * with a ceiling. Unknown keys are refused, not stripped — nothing honest
 * sends them.
 *
 * The ceilings are generous on purpose. Most of these values were written by
 * the model on an earlier turn and handed back; a cap tighter than what the
 * model can produce would lock a real family out of their own conversation.
 * What matters is that the whole draft is bounded to a few kilobytes.
 */
const text = (max: number) => z.string().max(max);
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "not a real date");

export const DraftSchema = z
  .object({
    englishGiven: text(200),
    englishSurname: text(200),
    englishFather: text(200),
    gender: z.enum(["male", "female"]),
    hebrewGiven: text(100),
    hebrewGivenSaid: text(300),
    hebrewFather: text(100),
    hebrewFatherSaid: text(300),
    nameConfirmed: z.boolean(),
    nameConfirmedFor: text(250),
    diedOn: isoDate,
    timeOfDeath: z.enum(["daytime", "after-sunset", "unknown"]),
    dateWhenUnknown: z.enum(["daytime", "after-sunset"]),
    extra: z
      .object({ hebrew: text(100), english: text(2000), pronunciation: text(500) })
      .strict(),
  })
  .partial()
  .strict();

/** The draft as sent, or null if it is anything other than a draft. */
export function parseDraft(raw: unknown): Draft | null {
  const r = DraftSchema.safeParse(raw ?? {});
  return r.success ? (r.data as Draft) : null;
}

/** Every history entry must be a turn the page could have produced. */
export function wellFormed(history: readonly unknown[]): boolean {
  return history.every(
    (m) =>
      typeof m === "object" &&
      m !== null &&
      ((m as Message).role === "user" || (m as Message).role === "assistant") &&
      typeof (m as Message).content === "string",
  );
}

/**
 * Compare in constant time. Hashing first makes both sides the same length,
 * so neither the content nor the length of the passcode leaks through timing.
 */
export function passMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || !expected) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const throttle = new Throttle();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ code: "method_not_allowed", message: "POST only" });
    return;
  }
  // Fail closed. A deployment with no passcode set is an open endpoint
  // spending someone's credit, and the person who forgot to set it is
  // exactly the person who would not notice.
  if (!PASSCODE) {
    console.error("DIGNITY_PASSCODE is not set; refusing every request");
    res.status(503).json({
      code: "upstream_error",
      message: "This deployment is not configured.",
    });
    return;
  }
  const addr = clientAddress(req.headers);
  if (throttle.lockedOut(addr)) {
    res.status(429).json({ code: "rate_limited", message: "too many wrong passcodes; try later" });
    return;
  }
  if (!passMatches(req.headers["x-dignity-pass"], PASSCODE)) {
    throttle.failed(addr);
    res.status(401).json({ code: "not_granted", message: "wrong passcode" });
    return;
  }
  if (!throttle.allowCall(addr)) {
    res.status(429).json({ code: "rate_limited", message: "too many requests; slow down" });
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({
      code: "upstream_error",
      message: "ANTHROPIC_API_KEY is not set on this deployment",
    });
    return;
  }

  const body = (req.body ?? {}) as { history?: unknown; draft?: unknown };
  const history = (Array.isArray(body.history) ? body.history : []) as Message[];
  const oversized = tooLarge(history);
  if (oversized) {
    res.status(413).json({ code: "too_large", message: oversized });
    return;
  }
  if (!wellFormed(history)) {
    res.status(400).json({ code: "bad_request", message: "malformed history" });
    return;
  }
  const draft = parseDraft(body.draft);
  if (!draft) {
    res.status(400).json({ code: "bad_request", message: "malformed draft" });
    return;
  }

  try {
    const turn = await new Conversation({ model: MODEL }).advance(history, draft);
    res.status(200).json(turn);
  } catch (e) {
    const err = e as { status?: number; message?: string };
    // Never echo the provider's error verbatim: it can carry request detail.
    const code =
      err.status === 429 ? "rate_limited" : err.status === 401 ? "upstream_error" : "upstream_error";
    console.error("chat turn failed:", err.message);
    res.status(502).json({ code, message: "Could not reach Claude." });
  }
}
