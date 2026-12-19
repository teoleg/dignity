/**
 * A per-address throttle for the one endpoint.
 *
 * Two jobs, both about the bill:
 *
 *   - **Passcode guessing.** Without a lockout a short passcode can simply be
 *     enumerated. After `failures` wrong guesses in a window, an address is
 *     refused without its guess being checked at all.
 *   - **Call rate.** Someone holding the passcode could otherwise call as fast
 *     as the network allows. A family answers one question at a time; a turn
 *     takes seconds to type and seconds to answer.
 *
 * Honest about its limits: the state lives in one function instance's memory.
 * Vercel reuses warm instances, so this catches the naive loop, but parallel
 * instances each keep their own count and a cold start forgets. It is a
 * first line, not the line. The platform rule (a Vercel Firewall rate limit on
 * /api/chat, see DEPLOY.md) and the spending limit on the key are the
 * backstops. The underscore keeps Vercel from serving this file as a route.
 */

export interface ThrottleLimits {
  /** Wrong passcodes allowed per address per window before lockout. */
  failures: number;
  /** Calls allowed per address per window once past the passcode. */
  calls: number;
  /** Window length, in milliseconds. */
  windowMs: number;
  /** Most addresses tracked at once; past this the table starts over. */
  maxTracked: number;
}

export const THROTTLE: ThrottleLimits = {
  failures: 10,
  calls: 30,
  windowMs: 10 * 60 * 1000,
  maxTracked: 10_000,
};

interface Window {
  start: number;
  count: number;
}

export class Throttle {
  private readonly fails = new Map<string, Window>();
  private readonly calls = new Map<string, Window>();

  constructor(
    private readonly limits: ThrottleLimits = THROTTLE,
    private readonly now: () => number = Date.now,
  ) {}

  /** Has this address used up its wrong guesses? */
  lockedOut(addr: string): boolean {
    return this.current(this.fails, addr) >= this.limits.failures;
  }

  /** Count a wrong passcode against this address. */
  failed(addr: string): void {
    this.bump(this.fails, addr);
  }

  /** Count a call; false when this address is over its rate. */
  allowCall(addr: string): boolean {
    if (this.current(this.calls, addr) >= this.limits.calls) return false;
    this.bump(this.calls, addr);
    return true;
  }

  private current(table: Map<string, Window>, addr: string): number {
    const w = table.get(addr);
    if (!w) return 0;
    if (this.now() - w.start >= this.limits.windowMs) {
      table.delete(addr);
      return 0;
    }
    return w.count;
  }

  private bump(table: Map<string, Window>, addr: string): void {
    // Bounded memory: a flood of distinct addresses must not grow the table
    // without end. Starting over forgets counts, which only ever errs toward
    // letting someone through — the backstops still hold.
    if (!table.has(addr) && table.size >= this.limits.maxTracked) table.clear();
    const live = this.current(table, addr);
    if (live === 0) table.set(addr, { start: this.now(), count: 1 });
    else table.get(addr)!.count = live + 1;
  }
}

/**
 * The caller's address as Vercel's edge reports it.
 *
 * Vercel overwrites `x-forwarded-for` and `x-real-ip` at its edge, so a client
 * cannot choose them there. Anywhere else (local dev) they are only a hint.
 */
export function clientAddress(headers: Record<string, string | string[] | undefined>): string {
  const pick = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const real = pick(headers["x-real-ip"]);
  if (real) return real.trim();
  const fwd = pick(headers["x-forwarded-for"]);
  if (fwd) return fwd.split(",")[0]!.trim();
  return "unknown";
}
