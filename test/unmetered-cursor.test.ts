import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { claudeAdapter, parseClaudeLimits } from "../src/agents/claude.ts";
import { parseCodexUsage } from "../src/agents/codex.ts";
import {
  cursorAdapter,
  parseCursorStatus,
  parseCursorTeamSpend,
  readCursorUsage,
} from "../src/agents/cursor.ts";
import { route } from "../src/router.ts";
import { ConfigSchema, cycleBounds, readCycleSpend, recordSpend } from "../src/state.ts";
import type { Config, Lane, UsageReading } from "../src/types.ts";

describe("readCursorUsage", () => {
  const origFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = origFetch;
  });
  const statusBin = async (text: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-bin-"));
    const bin = join(dir, "cursor-agent");
    await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' '${text}'\n`, { mode: 0o755 });
    return bin;
  };

  it("keeps the fallback pool and names the cause when a team's dashboard read fails", async () => {
    const bin = await statusBin("Logged in as me@example.com\nTeam: Acme (id 7)");
    globalThis.fetch = (async () => new Response("no", { status: 401 })) as typeof fetch;
    const r = await readCursorUsage(bin, undefined, async () => "tok");
    assert.equal(r.pools[0]?.unmetered, true);
    assert.match(r.spends ?? "", /on-demand spend could not be read/);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0] ?? "", /401/);
    const none = await readCursorUsage(bin, undefined, async () => undefined);
    assert.match(none.warnings[0] ?? "", /cursor-access-token/);
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    const empty = await readCursorUsage(bin, undefined, async () => "tok");
    assert.match(empty.warnings[0] ?? "", /no spend row for me@example.com/);
  });

  it("an account without a team warns nothing and needs allowSpend, as its on-demand spend is unread", async () => {
    const bin = await statusBin("Logged in as me@example.com");
    const r = await readCursorUsage(bin, undefined, async () => "tok");
    assert.deepEqual(r.warnings, []);
    assert.match(r.spends ?? "", /"allowSpend": true/);
    assert.equal(r.pools[0]?.unmetered, true);
  });
});

describe("cursorAdapter", () => {
  it("exposes id and matches cursor client names", () => {
    assert.equal(cursorAdapter.id, "cursor");
    assert.equal(cursorAdapter.isClient("cursor"), true);
    assert.equal(cursorAdapter.isClient("Cursor Agent"), true);
    assert.equal(cursorAdapter.isClient("claude-code"), false);
  });

  it("parses cursor-agent status output including teamId and team spend", () => {
    assert.deepEqual(parseCursorStatus("✓ Logged in as dev@example.com\nTeam: Acme (id 1234567)\n"), {
      email: "dev@example.com",
      teamId: 1234567,
    });
    assert.deepEqual(parseCursorStatus("Logged in as me@example.com\n"), {
      email: "me@example.com",
    });
    assert.equal(parseCursorStatus("Not logged in"), undefined);

    const dec10 = Date.UTC(2026, 11, 10, 12, 0, 0);
    const pool = parseCursorTeamSpend(
      {
        teamMemberSpend: [
          {
            email: "dev@example.com",
            overallSpendCents: 150046,
            monthlyLimitDollars: 1500,
            effectivePerUserLimitDollars: 1500,
          },
        ],
      },
      { planInfo: { billingCycleEnd: "1798761600000" } },
      "dev@example.com",
      dec10,
    );
    assert.ok(pool);
    assert.equal(pool.unmetered, true);
    assert.equal(pool.windows[0]?.remaining, 0);
    assert.equal(pool.windows[0]?.resetsAt, 1798761600000);
    assert.deepEqual(pool.usd, { left: 0, granted: 1500, spentMonth: 1500.46 });
  });

  it("launches cursor-agent in ACP mode with agent mode and model (no separate effort)", async () => {
    const lane: Lane = {
      id: "cursor@default:claude-opus-5-6[context=300k,reasoning_effort=high,fast=false]",
      agent: "cursor",
      account: "default",
      key: "cursor",
      tier: 3,
      model: "claude-opus-5-6[context=300k,reasoning_effort=high,fast=false]",
      effort: "high",
    };
    const spec = await cursorAdapter.launch(lane, "/tmp", "/usr/local/bin/cursor-agent");
    assert.equal(spec.command, "/usr/local/bin/cursor-agent");
    assert.deepEqual(spec.args, ["acp"]);
    assert.deepEqual(spec.config, {
      mode: "agent",
      model: "claude-opus-5-6[context=300k,reasoning_effort=high,fast=false]",
    });
  });

  it("classifies quota/billing failures vs general failures and sets failReply", async () => {
    assert.equal(cursorAdapter.classifyFailure({ message: "You've hit your usage limit" }), "quota");
    assert.equal(cursorAdapter.classifyFailure({ message: "Upgrade your plan to continue" }), "quota");
    assert.equal(
      cursorAdapter.classifyFailure({ message: "Error: cannot read src/billing/invoice.ts" }),
      "failed",
    );
    assert.equal(cursorAdapter.classifyFailure({ message: "rate limit middleware failed" }), "failed");
    assert.equal(cursorAdapter.classifyFailure({ message: "syntax error in file" }), "failed");

    const spec = await cursorAdapter.launch(
      {
        id: "cursor@default:composer-2.5[fast=true]",
        agent: "cursor",
        account: "default",
        key: "cursor",
        tier: 1,
        model: "composer-2.5[fast=true]",
        effort: "medium",
      },
      "/tmp",
      "/usr/local/bin/cursor-agent",
    );
    assert.ok(spec.failReply?.test("\n\nUpgrade your plan to continue"));
    assert.ok(spec.failReply?.test("You've reached your spend limit for this month"));
    assert.equal(spec.failReply?.test("PONG"), false);
  });

  it("classifies Claude Enterprise spend limit errors as quota", () => {
    assert.equal(
      claudeAdapter.classifyFailure({
        message: "You've hit your individual spend limit · run /usage-credits to ask your admin",
      }),
      "quota",
    );
  });
});

describe("unmetered billing config and routing", () => {
  const now = 1_700_000_000_000;
  const subLane: Lane = {
    id: "claude@claude2:sonnet",
    agent: "claude",
    account: "claude2",
    key: "claude",
    tier: 2,
    model: "sonnet",
    effort: "medium",
  };
  const workLane: Lane = {
    id: "claude@claudew:sonnet",
    agent: "claude",
    account: "claudew",
    key: "claude",
    tier: 2,
    model: "sonnet",
    effort: "medium",
  };
  const cursorLane: Lane = {
    id: "cursor@default:composer-2.5[fast=true]",
    agent: "cursor",
    account: "default",
    key: "cursor",
    tier: 2,
    model: "composer-2.5[fast=true]",
    effort: "medium",
  };

  it("accepts billing, priority, budget fields, and hideInactive in ConfigSchema", () => {
    const parsed = ConfigSchema.parse({
      version: 1,
      hideInactive: true,
      agents: {
        "claude@claudew": {
          consent: true,
          path: "/opt/homebrew/bin/claude",
          home: "/Users/test/.claude-work",
          billing: "unmetered",
          priority: "fallback",
          budgetUsd: 500,
          spentUsd: 125.5,
          resetDay: 15,
          allowSpend: true,
        },
        "cursor@default": {
          consent: true,
          path: "/Users/test/.local/bin/cursor-agent",
          budgetUsd: 200,
        },
      },
    });
    assert.equal(parsed.hideInactive, true);
    assert.equal(parsed.agents["claude@claudew"]?.billing, "unmetered");
    assert.equal(parsed.agents["claude@claudew"]?.budgetUsd, 500);
    assert.equal(parsed.agents["claude@claudew"]?.spentUsd, 125.5);
    assert.equal(parsed.agents["claude@claudew"]?.resetDay, 15);
    assert.equal(parsed.agents["claude@claudew"]?.allowSpend, true);
    assert.equal(parsed.agents["cursor@default"]?.budgetUsd, 200);
  });

  it("computes monthly cycle bounds and tracks cycle USD spend", async () => {
    const dec10 = Date.UTC(2026, 11, 10, 12, 0, 0);
    const c1 = cycleBounds(dec10, 1);
    assert.equal(c1.start, Date.UTC(2026, 11, 1, 0, 0, 0));
    assert.equal(c1.end, Date.UTC(2027, 0, 1, 0, 0, 0));
    assert.equal(c1.periodHours, 31 * 24);

    const c15 = cycleBounds(dec10, 15);
    assert.equal(c15.start, Date.UTC(2026, 10, 15, 0, 0, 0));
    assert.equal(c15.end, Date.UTC(2026, 11, 15, 0, 0, 0));

    const prevState = process.env.XDG_STATE_HOME;
    const tmp = await mkdtemp(join(tmpdir(), "schmear-spend-"));
    process.env.XDG_STATE_HOME = tmp;
    try {
      await recordSpend("claude@claudew", 10.5, c1.start - 1000); // prior cycle
      await recordSpend("claude@claudew", 4.25, c1.start + 1000);
      await recordSpend("claude@claudew", 1.75, dec10);
      const spent = await readCycleSpend("claude@claudew", c1.start);
      assert.equal(spent, 6);
      await Promise.all(Array.from({ length: 10 }, () => recordSpend("cursor@default", 1, dec10)));
      assert.equal(await readCycleSpend("cursor@default", c1.start), 10);
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prefers expiring weekly subscriptions over fallback unmetered accounts, then falls back when exhausted", () => {
    const config: Config = {
      version: 1,
      agents: {
        "claude@claude2": { consent: true, path: "/bin/claude", home: "/tmp/c2" },
        "claude@claudew": { consent: true, path: "/bin/claude", home: "/tmp/cw", billing: "unmetered" },
        "cursor@default": { consent: true, path: "/bin/cursor-agent", billing: "unmetered" },
      },
    };
    const readings: UsageReading[] = [
      {
        agent: "claude",
        account: "claude2",
        fetchedAt: now,
        warnings: [],
        pools: [
          {
            id: "claude@claude2",
            agent: "claude",
            account: "claude2",
            keys: ["claude"],
            windows: [{ kind: "period", remaining: 0.4, resetsAt: now + 72 * 3.6e6, periodHours: 168 }],
          },
        ],
      },
      {
        agent: "claude",
        account: "claudew",
        fetchedAt: now,
        warnings: [],
        pools: [
          {
            id: "claude@claudew",
            agent: "claude",
            account: "claudew",
            keys: ["claude"],
            windows: [{ kind: "period", remaining: 1, resetsAt: null, periodHours: 168 }],
            unmetered: true,
          },
        ],
      },
      {
        agent: "cursor",
        account: "default",
        fetchedAt: now,
        warnings: [],
        pools: [
          {
            id: "cursor@default",
            agent: "cursor",
            account: "default",
            keys: ["cursor"],
            windows: [{ kind: "period", remaining: 1, resetsAt: null, periodHours: 168 }],
            unmetered: true,
          },
        ],
      },
    ];

    // Expiring weekly pool wins over unmetered fallback pools.
    const r1 = route({
      now,
      holder: null,
      readings,
      config,
      exclude: new Set(),
      running: [],
      tasks: [[subLane, workLane, cursorLane]],
    });
    assert.ok(r1.assignments[0] && r1.assignments[0] !== "wait");
    assert.equal(r1.assignments[0].id, subLane.id);

    // When weekly pool is exhausted, unmetered account takes over.
    const exhaustedReadings: UsageReading[] = [
      {
        ...readings[0],
        pools: [
          {
            ...readings[0].pools[0],
            windows: [{ kind: "period", remaining: 0, resetsAt: now + 72 * 3.6e6, periodHours: 168 }],
          },
        ],
      },
      readings[1],
      readings[2],
    ];
    const r2 = route({
      now,
      holder: null,
      readings: exhaustedReadings,
      config,
      exclude: new Set(),
      running: [],
      tasks: [[subLane, workLane, cursorLane]],
    });
    assert.ok(r2.assignments[0] && r2.assignments[0] !== "wait");
    assert.equal(r2.assignments[0].id, workLane.id);
  });

  it("lets priority: normal unmetered accounts compete alongside weekly subscriptions", () => {
    const config: Config = {
      version: 1,
      agents: {
        "claude@claude2": { consent: true, path: "/bin/claude", home: "/tmp/c2" },
        "claude@claudew": {
          consent: true,
          path: "/bin/claude",
          home: "/tmp/cw",
          billing: "unmetered",
          priority: "normal",
        },
      },
    };
    const readings: UsageReading[] = [
      {
        agent: "claude",
        account: "claude2",
        fetchedAt: now,
        warnings: [],
        pools: [
          {
            id: "claude@claude2",
            agent: "claude",
            account: "claude2",
            keys: ["claude"],
            // Low pace (0.18 remaining with 168h left -> pace ~0.16)
            windows: [{ kind: "period", remaining: 0.18, resetsAt: now + 168 * 3.6e6, periodHours: 168 }],
          },
        ],
      },
      {
        agent: "claude",
        account: "claudew",
        fetchedAt: now,
        warnings: [],
        pools: [
          {
            id: "claude@claudew",
            agent: "claude",
            account: "claudew",
            keys: ["claude"],
            windows: [{ kind: "period", remaining: 1, resetsAt: null, periodHours: 168 }],
            unmetered: true,
          },
        ],
      },
    ];
    const r = route({
      now,
      holder: null,
      readings,
      config,
      exclude: new Set(),
      running: [],
      tasks: [[subLane, workLane]],
    });
    assert.ok(r.assignments[0] && r.assignments[0] !== "wait");
    assert.equal(r.assignments[0].id, workLane.id);
  });

  it("auto-reads Claude Enterprise spend/extra_usage dollar limits when seven_day is absent", () => {
    const dec10 = Date.UTC(2026, 11, 10, 12, 0, 0);
    const exhausted = parseClaudeLimits(
      {
        five_hour: null,
        seven_day: null,
        spend: {
          enabled: true,
          used: { amount_minor: 70202, currency: "USD", exponent: 2 },
          limit: { amount_minor: 70000, currency: "USD", exponent: 2 },
        },
      },
      [],
      dec10,
    );
    assert.equal(exhausted.error, undefined);
    assert.equal(exhausted.pools.length, 1);
    assert.equal(exhausted.pools[0]?.windows[0]?.remaining, 0);
    assert.deepEqual(exhausted.pools[0]?.usd, { left: 0, granted: 700, spentMonth: 702.02 });
    assert.equal(exhausted.pools[0]?.unmetered, true);
    assert.equal(exhausted.spends, undefined);

    const partial = parseClaudeLimits(
      {
        seven_day: null,
        extra_usage: { is_enabled: true, monthly_limit: 50000, used_credits: 12500, decimal_places: 2 },
      },
      [],
      dec10,
    );
    assert.equal(partial.error, undefined);
    assert.equal(partial.pools[0]?.windows[0]?.remaining, 0.75);
    assert.deepEqual(partial.pools[0]?.usd, { left: 375, granted: 500, spentMonth: 125 });
    assert.equal(partial.pools[0]?.unmetered, true);
    assert.match(partial.spends ?? "", /extra usage is on/);
  });

  it("auto-reads Codex Business individualLimit when primary/secondary windows are null", () => {
    const dec10 = Date.UTC(2026, 11, 10, 12, 0, 0);
    const reading = parseCodexUsage(
      {
        rateLimits: {
          limitId: "codex",
          primary: null,
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: null },
          individualLimit: {
            unit: "credit",
            limit: "15000",
            used: "13500",
            remainingPercent: 10,
            resetsAt: 1798761600,
          },
          spendControlReached: false,
          planType: "business",
        },
      },
      dec10,
    );
    assert.equal(reading.error, undefined);
    assert.equal(reading.spends, "codex credits can pay past your plan limit");
    assert.equal(reading.pools[0]?.unmetered, true);
    assert.equal(reading.pools.length, 1);
    assert.ok(Math.abs((reading.pools[0]?.windows[0]?.remaining ?? 0) - 0.1) < 1e-6);
    assert.equal(reading.pools[0]?.windows[0]?.resetsAt, 1798761600 * 1000);
    assert.equal(reading.pools[0]?.name, "1,500 of 15,000 credits left (13,500 used)");

    const capped = parseCodexUsage(
      {
        rateLimits: {
          limitId: "codex",
          primary: null,
          secondary: null,
          individualLimit: { limit: "15000", used: "12000", resetsAt: 1798761600 },
          spendControlReached: true,
        },
      },
      dec10,
    );
    assert.equal(capped.pools[0]?.windows[0]?.remaining, 0);
  });
});
