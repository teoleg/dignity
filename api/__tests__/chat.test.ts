import { describe, it, expect } from "vitest";
import { LIMITS, parseDraft, passMatches, tooLarge, wellFormed } from "../chat.js";
import { Throttle, clientAddress } from "../_throttle.js";
import type { Message } from "../../src/lib/conversation.js";

const say = (n: number, ch = "x"): Message => ({ role: "user", content: ch.repeat(n) });

/**
 * These limits exist for the bill, not for correctness. Every call spends the
 * owner's credit, and cost follows how much text reaches the model — so a
 * single huge request is a cost amplifier for anyone past the passcode.
 */
describe("what one request may carry", () => {
  it("serves an ordinary order", () => {
    expect(tooLarge(Array.from({ length: 24 }, () => say(120)))).toBeNull();
  });

  it("refuses a conversation with too many turns", () => {
    expect(tooLarge(Array.from({ length: LIMITS.messages + 1 }, () => say(1)))).toBe(
      "too many messages",
    );
  });

  it("refuses one enormous message", () => {
    expect(tooLarge([say(LIMITS.perMessage + 1)])).toBe("a message is too long");
  });

  it("refuses many messages that add up", () => {
    const each = LIMITS.perMessage;
    const n = Math.floor(LIMITS.total / each) + 1;
    expect(tooLarge(Array.from({ length: n }, () => say(each)))).toBe(
      "the conversation is too long",
    );
  });

  it("does not trip over a malformed message", () => {
    expect(tooLarge([{ role: "user" } as unknown as Message])).toBeNull();
    expect(tooLarge([null as unknown as Message])).toBeNull();
  });

  it("allows the exact limits, refusing only past them", () => {
    expect(tooLarge(Array.from({ length: LIMITS.messages }, () => say(1)))).toBeNull();
    expect(tooLarge([say(LIMITS.perMessage)])).toBeNull();
  });
});

/**
 * The draft is written into the prompt on every turn, so it is held to the
 * shape the page produces. Anything else was a way around `LIMITS`.
 */
describe("what a draft may hold", () => {
  const real = {
    englishGiven: "Sarah",
    englishSurname: "Cohen",
    englishFather: "Abraham",
    gender: "female",
    hebrewGiven: "שרה",
    hebrewGivenSaid: "SAH-rah",
    hebrewFather: "אברהם",
    hebrewFatherSaid: "ah-vrah-HAHM",
    nameConfirmed: true,
    nameConfirmedFor: "שרה|אברהם",
    diedOn: "2024-01-13",
    timeOfDeath: "unknown",
    dateWhenUnknown: "daytime",
    extra: { hebrew: "אשת חיל", english: "A woman of valour", pronunciation: "AY-shet KHA-yil" },
  };

  it("accepts an empty draft and a missing one", () => {
    expect(parseDraft({})).toEqual({});
    expect(parseDraft(undefined)).toEqual({});
  });

  it("accepts every field the page produces", () => {
    expect(parseDraft(real)).toEqual(real);
  });

  it("refuses a key the page never sends", () => {
    expect(parseDraft({ ...real, notes: "anything at all" })).toBeNull();
    expect(parseDraft({ extra: { ...real.extra, more: "x" } })).toBeNull();
  });

  it("refuses an oversized value", () => {
    expect(parseDraft({ englishGiven: "x".repeat(201) })).toBeNull();
    expect(parseDraft({ extra: { ...real.extra, english: "x".repeat(2001) } })).toBeNull();
  });

  it("refuses a value of the wrong kind", () => {
    expect(parseDraft({ gender: "other" })).toBeNull();
    expect(parseDraft({ nameConfirmed: "yes" })).toBeNull();
    expect(parseDraft({ englishGiven: { toString: "x" } })).toBeNull();
    expect(parseDraft("a string")).toBeNull();
    expect(parseDraft([])).toBeNull();
  });

  it("refuses a date that is not a real date", () => {
    expect(parseDraft({ diedOn: "2024-13-45" })).toBeNull();
    expect(parseDraft({ diedOn: "2023-02-29" })).toBeNull();
    expect(parseDraft({ diedOn: "13 Jan 2024" })).toBeNull();
    expect(parseDraft({ diedOn: "2024-02-29" })).toEqual({ diedOn: "2024-02-29" });
  });

  it("bounds the whole draft to a few kilobytes", () => {
    const longest = {
      ...real,
      englishGiven: "x".repeat(200),
      englishSurname: "x".repeat(200),
      englishFather: "x".repeat(200),
      hebrewGiven: "x".repeat(100),
      hebrewGivenSaid: "x".repeat(300),
      hebrewFather: "x".repeat(100),
      hebrewFatherSaid: "x".repeat(300),
      nameConfirmedFor: "x".repeat(250),
      extra: { hebrew: "x".repeat(100), english: "x".repeat(2000), pronunciation: "x".repeat(500) },
    };
    const parsed = parseDraft(longest);
    expect(parsed).not.toBeNull();
    expect(JSON.stringify(parsed).length).toBeLessThan(5000);
  });
});

describe("what a history entry may be", () => {
  it("accepts turns the page produces", () => {
    expect(wellFormed([say(3), { role: "assistant", content: "ok" }])).toBe(true);
  });

  it("refuses any other role or content", () => {
    expect(wellFormed([{ role: "system", content: "x" }])).toBe(false);
    expect(wellFormed([{ role: "user", content: ["x"] }])).toBe(false);
    expect(wellFormed([null])).toBe(false);
  });
});

describe("the passcode check", () => {
  it("matches only the exact passcode", () => {
    expect(passMatches("correct horse", "correct horse")).toBe(true);
    expect(passMatches("correct hors", "correct horse")).toBe(false);
    expect(passMatches("", "correct horse")).toBe(false);
  });

  it("never matches when nothing is configured or the header is odd", () => {
    expect(passMatches("", "")).toBe(false);
    expect(passMatches(undefined, "x")).toBe(false);
    expect(passMatches(["x", "x"], "x")).toBe(false);
  });
});

describe("the throttle", () => {
  const limits = { failures: 3, calls: 2, windowMs: 1000, maxTracked: 100 };
  const clock = () => {
    let t = 0;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  };

  it("locks an address out after its wrong guesses, and only that address", () => {
    const c = clock();
    const th = new Throttle(limits, c.now);
    for (let i = 0; i < 3; i++) {
      expect(th.lockedOut("a")).toBe(false);
      th.failed("a");
    }
    expect(th.lockedOut("a")).toBe(true);
    expect(th.lockedOut("b")).toBe(false);
  });

  it("lets the lockout lapse when the window ends", () => {
    const c = clock();
    const th = new Throttle(limits, c.now);
    for (let i = 0; i < 3; i++) th.failed("a");
    c.advance(1000);
    expect(th.lockedOut("a")).toBe(false);
  });

  it("caps calls per address per window", () => {
    const c = clock();
    const th = new Throttle(limits, c.now);
    expect(th.allowCall("a")).toBe(true);
    expect(th.allowCall("a")).toBe(true);
    expect(th.allowCall("a")).toBe(false);
    expect(th.allowCall("b")).toBe(true);
    c.advance(1000);
    expect(th.allowCall("a")).toBe(true);
  });

  it("keeps its memory bounded", () => {
    const th = new Throttle({ ...limits, maxTracked: 2 });
    for (let i = 0; i < 3; i++) th.failed("a");
    th.failed("b");
    expect(th.lockedOut("a")).toBe(true);
    // A third address over the cap starts the table over.
    th.failed("c");
    expect(th.lockedOut("a")).toBe(false);
  });
});

describe("the caller's address", () => {
  it("prefers Vercel's real-ip, then the first forwarded hop", () => {
    expect(clientAddress({ "x-real-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })).toBe("1.1.1.1");
    expect(clientAddress({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" })).toBe("2.2.2.2");
    expect(clientAddress({})).toBe("unknown");
  });
});
