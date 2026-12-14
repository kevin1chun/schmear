import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { window } from "../src/agents/shared.ts";
import { type PoolRow, route } from "../src/router.ts";
import { candidates, DEFAULT_TIERS, parseTiers } from "../src/tiers.ts";
import type { AgentId, Config, Lane, LaneKey, Pool, UsageReading, Window } from "../src/types.ts";
import { agentOf } from "../src/types.ts";

const NOW = Date.UTC(2026, 10, 21);
const H = 3.6e6;
const DEFAULT = parseTiers(DEFAULT_TIERS);

const lane = (key: LaneKey, model: string, tier = 1, effort = "medium"): Lane => ({
  id: `${key}@default:${model}`,
  agent: agentOf(key),
  account: "default",
  key,
  tier,
  model,
  effort,
});
/** Tier 1 on claude and codex, model "m": equal tiers so only pace and driver decide. */
const FLAT: Lane[] = [lane("claude", "m"), lane("codex", "m")];

const week = (remaining: number, hours: number): Window => ({
  kind: "period",
  remaining,
  resetsAt: NOW + hours * H,
  periodHours: 168,
});
const short = (remaining: number): Window => ({
  kind: "short",
  remaining,
  resetsAt: NOW + 3 * H,
  periodHours: 5,
});
const pool = (agent: AgentId, windows: Window[], extra: Partial<Pool> = {}): Pool => ({
  id: `${agent}@default`,
  agent,
  account: "default",
  keys: [agent as Pool["keys"][number]],
  windows,
  ...extra,
});
const reading = (agent: AgentId, ...pools: Pool[]): UsageReading => ({
  agent,
  account: "default",
  fetchedAt: NOW,
  pools,
  warnings: [],
});
const config = (...agents: AgentId[]): Config => ({
  version: 1,
  agents: Object.fromEntries(agents.map((a) => [`${a}@default`, { consent: true, path: `/bin/${a}` }])),
});

function run(o: {
  readings: UsageReading[];
  driver?: AgentId | null;
  config?: Config;
  exclude?: string[];
  running?: string[];
  tasks?: Lane[][];
}) {
  const r = route({
    now: NOW,
    driver: o.driver ?? null,
    readings: o.readings,
    config: o.config ?? config(...o.readings.map((x) => x.agent)),
    exclude: new Set(o.exclude),
    running: o.running ?? [],
    tasks: o.tasks ?? [FLAT],
  });
  return { ids: r.assignments.map((l) => (typeof l === "object" && l ? l.id : l)), pools: r.pools };
}
const rowOf = (pools: PoolRow[], id: string) => pools.find((p) => p.id === id);
/** The threshold a row's pace implies: pace = (remaining − threshold) × scale. */
const thresholdOf = (r: PoolRow | undefined, remaining: number, scale: number) =>
  Math.round((remaining - (r?.pace ?? Number.NaN) / scale) * 1e6) / 1e6;

describe("route: pools", () => {
  it("a weekly pool gives usable × 168 / hours_left", () => {
    // usable = remaining − 0.05 driver reserve
    const { pools } = run({
      driver: "claude",
      readings: [reading("claude", pool("claude", [short(0.8), week(0.5, 84)]))],
    });
    const r = rowOf(pools, "claude@default");
    assert.equal(r?.status, "ok");
    assert.ok(Math.abs((r?.pace ?? 0) - (0.45 * 168) / 84) < 1e-9);
  });

  it("the reserve applies only to the driver's pools and is waived at hoursLeft ≤ 2", () => {
    const readings = [
      reading("claude", pool("claude", [week(0.5, 2.5)])),
      reading("codex", pool("codex", [week(0.5, 2.5)])),
    ];
    const threshold = (driver: AgentId | null, rs = readings) =>
      Object.fromEntries(
        run({ driver, readings: rs }).pools.map((p) => [p.id, thresholdOf(p, 0.5, 168 / 2.5)]),
      );
    assert.deepEqual(threshold("claude"), { "claude@default": 0.05, "codex@default": 0.02 });
    assert.deepEqual(threshold("codex"), { "claude@default": 0.02, "codex@default": 0.05 });
    assert.deepEqual(threshold(null), { "claude@default": 0.02, "codex@default": 0.02 });
    const waived = run({ driver: "claude", readings: [reading("claude", pool("claude", [week(0.5, 2)]))] });
    assert.equal(thresholdOf(rowOf(waived.pools, "claude@default"), 0.5, 168 / 2), 0.02);
  });

  it("reserve.claude: 0.2 outs a 15% Claude pool when Claude drives and not when Codex drives", () => {
    const readings = [reading("claude", pool("claude", [week(0.15, 100)]))];
    const cfg: Config = { ...config("claude"), reserve: { claude: 0.2 } };
    const whenClaude = run({ driver: "claude", readings, config: cfg });
    assert.deepEqual(whenClaude.ids, [null]);
    assert.match(String(rowOf(whenClaude.pools, "claude@default")?.status), /^out: /);
    const whenCodex = run({ driver: "codex", readings, config: cfg });
    assert.deepEqual(whenCodex.ids, ["claude@default:m"]);
    assert.equal(rowOf(whenCodex.pools, "claude@default")?.status, "ok");
  });

  it("reserve.claude: 0 leaves the floor", () => {
    const cfg: Config = { ...config("claude"), reserve: { claude: 0 } };
    const at = (remaining: number) =>
      run({
        driver: "claude",
        readings: [reading("claude", pool("claude", [week(remaining, 100)]))],
        config: cfg,
      });
    assert.deepEqual(at(0.02).ids, [null]);
    assert.match(String(rowOf(at(0.02).pools, "claude@default")?.status), /^out: /);
    const ok = at(0.03);
    assert.deepEqual(ok.ids, ["claude@default:m"]);
    assert.equal(thresholdOf(rowOf(ok.pools, "claude@default"), 0.03, 1.68), 0.02);
  });

  it("the floor holds in the waiver window", () => {
    const at = (remaining: number) =>
      run({ driver: "claude", readings: [reading("claude", pool("claude", [week(remaining, 1)]))] });
    assert.match(String(rowOf(at(0.02).pools, "claude@default")?.status), /^out: /);
    assert.deepEqual(at(0.02).ids, [null]);
    assert.deepEqual(at(0.03).ids, ["claude@default:m"]);
  });

  it("a 5 h window at 2% outs the pool", () => {
    const { ids, pools } = run({
      readings: [reading("claude", pool("claude", [short(0.02), week(0.9, 100)]))],
    });
    assert.equal(rowOf(pools, "claude@default")?.pace, null);
    assert.match(String(rowOf(pools, "claude@default")?.status), /^out: short window/);
    assert.deepEqual(ids, [null]);
  });

  it("a 30-day window (R13 shape)", () => {
    // usedPercent 83, windowDurationMins 43200, reset in 240 h
    const w: Window = { kind: "period", remaining: 0.17, resetsAt: NOW + 240 * H, periodHours: 720 };
    const r = rowOf(run({ readings: [reading("codex", pool("codex", [w]))] }).pools, "codex@default");
    assert.ok(Math.abs((r?.pace ?? 0) - (0.15 * 720) / 240) < 1e-9);
  });

  it("a window past its reset reads as full", () => {
    const w: Window = { kind: "period", remaining: 0, resetsAt: NOW - H, periodHours: 168 };
    const r = rowOf(run({ readings: [reading("claude", pool("claude", [w]))] }).pools, "claude@default");
    assert.ok(Math.abs((r?.pace ?? 0) - 0.98) < 1e-9);
  });

  it("a window resetting exactly at now reads as full", () => {
    const w: Window = { kind: "period", remaining: 0, resetsAt: NOW, periodHours: 168 };
    const r = rowOf(run({ readings: [reading("claude", pool("claude", [w]))] }).pools, "claude@default");
    assert.ok(Math.abs((r?.pace ?? 0) - 0.98) < 1e-9);
  });

  it("the driver's reserve holds on the period window only: a short window at 4% still routes", () => {
    const { ids, pools } = run({
      driver: "claude",
      readings: [reading("claude", pool("claude", [short(0.04), week(0.5, 100)]))],
    });
    assert.equal(rowOf(pools, "claude@default")?.status, "ok");
    assert.deepEqual(ids, ["claude@default:m"]);
  });

  describe("credit pools", () => {
    const creditPool = (w: Window) =>
      pool("claude", [w], { id: "claude-credits@main", account: "main", keys: ["claude-credits"] });
    const creditLane: Lane = { ...lane("claude-credits", "m"), id: "claude-credits@main:m", account: "main" };
    // Neither claude@default nor claude@main is consented: credit readings never consult consent.
    const noConsent: Config = { version: 1, agents: {} };
    const asCredit = (w: Window, r: Partial<UsageReading> = {}) => ({
      ...reading("claude", creditPool(w)),
      ...r,
    });

    it("the driver's reserve does not apply to a credit pool", () => {
      const { pools } = run({
        driver: "claude",
        readings: [reading("claude", { ...creditPool(week(0.5, 100)), account: "default" })],
      });
      assert.equal(thresholdOf(rowOf(pools, "claude-credits@main"), 0.5, 1.68), 0.02);
    });

    it("routes without consent", () => {
      const { ids, pools } = run({
        readings: [asCredit(week(0.5, 100))],
        config: noConsent,
        tasks: [[creditLane]],
      });
      assert.equal(rowOf(pools, "claude-credits@main")?.status, "ok");
      assert.deepEqual(ids, ["claude-credits@main:m"]);
    });

    it("a reading error skips the pool with the vendor's message", () => {
      const { ids, pools } = run({
        readings: [asCredit(week(0.5, 100), { error: "Console session expired" })],
        config: noConsent,
        tasks: [[creditLane]],
      });
      assert.equal(rowOf(pools, "claude-credits@main")?.status, "skipped: Console session expired");
      assert.deepEqual(ids, [null]);
    });

    it("a window at or past its expiry is out, never reset to full", () => {
      for (const resetsAt of [NOW - H, NOW]) {
        const w: Window = { kind: "period", remaining: 0.5, resetsAt, periodHours: 720 };
        const { ids, pools } = run({ readings: [asCredit(w)], config: noConsent, tasks: [[creditLane]] });
        assert.equal(rowOf(pools, "claude-credits@main")?.status, "out: credits expired");
        assert.deepEqual(ids, [null]);
      }
    });

    it("an undated credit lane with a higher pace still loses to a subscription outside the tie band", () => {
      const undated: Window = { kind: "period", remaining: 1, resetsAt: null, periodHours: 720 };
      const { ids } = run({
        readings: [reading("codex", pool("codex", [week(0.5, 160)])), asCredit(undated)],
        config: config("codex"),
        tasks: [[lane("codex", "m"), creditLane]],
      });
      assert.deepEqual(ids, ["codex@default:m"]);
    });

    it("a credit lane named default is not the driver's own lane in the tie-break", () => {
      const dated: Window = { kind: "period", remaining: 0.5, resetsAt: NOW + 100 * H, periodHours: 720 };
      const credit = reading("claude", {
        ...creditPool(dated),
        id: "claude-credits@default",
        account: "default",
      });
      const codex = reading("codex", pool("codex", [{ ...dated }]));
      const creditDefault: Lane = { ...creditLane, id: "claude-credits@default:m", account: "default" };
      const { ids } = run({
        driver: "claude",
        readings: [credit, codex],
        config: config("codex"),
        tasks: [[creditDefault, lane("codex", "m")]],
      });
      assert.deepEqual(ids, ["claude-credits@default:m"]);
    });

    it("an undated credit lane in the tie band loses to the driver's subscription, and wins alone", () => {
      const undated: Window = { kind: "period", remaining: 1, resetsAt: null, periodHours: 720 };
      const subscription = reading("claude", pool("claude", [week(0.47, 72)]));
      const { ids, pools } = run({
        driver: "claude",
        readings: [subscription, asCredit(undated)],
        config: config("claude"),
        tasks: [[lane("claude", "m"), creditLane]],
      });
      const [sub, credit] = [rowOf(pools, "claude@default")?.pace, rowOf(pools, "claude-credits@main")?.pace];
      assert.ok(sub !== null && credit !== null && Math.abs((sub as number) - (credit as number)) < 0.05);
      assert.deepEqual(ids, ["claude@default:m"]);
      assert.deepEqual(run({ readings: [asCredit(undated)], config: noConsent, tasks: [[creditLane]] }).ids, [
        "claude-credits@main:m",
      ]);
    });

    it("an undated window stays in", () => {
      const w: Window = { kind: "period", remaining: 0.5, resetsAt: null, periodHours: 720 };
      const { pools } = run({ readings: [asCredit(w)], config: noConsent });
      assert.equal(rowOf(pools, "claude-credits@main")?.status, "ok");
    });
  });
});

describe("route: candidates", () => {
  const claude = (...extra: Pool[]) => reading("claude", pool("claude", [week(0.6, 100)]), ...extra);

  it("seven_day_opus at 0 outs claude:opus but not claude:sonnet", () => {
    const opus = pool("claude", [week(0, 100)], { id: "claude-opus@default", models: ["opus"] });
    const { ids } = run({
      readings: [claude(opus)],
      tasks: [candidates(3, DEFAULT, {}, "default"), candidates(2, DEFAULT, {}, "default")],
    });
    assert.deepEqual(ids, ["claude@default:fable", "claude@default:sonnet"]);
  });

  it("an out parent claude pool also marks claude-fable out instead of ok", () => {
    const fable = pool("claude", [week(0.88, 100)], { id: "claude-fable@default", models: ["fable"] });
    const parentOut = reading("claude", pool("claude", [week(0.01, 100)]), fable);
    const { ids, pools } = run({
      readings: [parentOut],
      tasks: [candidates(3, DEFAULT, {}, "default")],
    });
    assert.deepEqual(ids, [null]);
    assert.deepEqual(rowOf(pools, "claude-fable@default"), {
      id: "claude-fable@default",
      agent: "claude",
      pace: null,
      status: "out: bounded by claude@default (period window 1% left, threshold 2%)",
      periodOut: true,
    });
  });

  it("an out five_hour parent window also bounds claude-fable, and parent reset unblocks it", () => {
    const fable = pool("claude", [week(0.88, 100)], { id: "claude-fable@default", models: ["fable"] });
    const shortOut = reading(
      "claude",
      pool("claude", [
        { kind: "short", remaining: 0, resetsAt: NOW + 3_600_000, periodHours: 5 },
        week(0.6, 100),
      ]),
      fable,
    );
    const { ids, pools } = run({
      readings: [shortOut],
      tasks: [candidates(3, DEFAULT, {}, "default")],
    });
    assert.deepEqual(ids, [null]);
    assert.deepEqual(rowOf(pools, "claude-fable@default"), {
      id: "claude-fable@default",
      agent: "claude",
      pace: null,
      status: "out: bounded by claude@default (short window 0% left, threshold 2%)",
    });

    const resetParent = reading(
      "claude",
      pool("claude", [{ kind: "period", remaining: 0, resetsAt: NOW - 1, periodHours: 168 }]),
      fable,
    );
    const after = run({
      readings: [resetParent],
      tasks: [[lane("claude", "fable")]],
    });
    assert.deepEqual(after.ids, ["claude@default:fable"]);
    assert.equal(rowOf(after.pools, "claude-fable@default")?.status, "ok");
  });

  it("an unknown-model Claude window bounds every Claude lane", () => {
    const unknown = pool("claude", [week(0.01, 100)], { id: "claude-mystery@default" });
    const { ids, pools } = run({
      readings: [claude(unknown)],
      tasks: [
        candidates(1, DEFAULT, {}, "default"),
        candidates(2, DEFAULT, {}, "default"),
        candidates(4, DEFAULT, {}, "default"),
      ],
    });
    assert.deepEqual(ids, [null, null, null]);
    assert.equal(
      rowOf(pools, "claude@default")?.status,
      "out: bounded by claude-mystery@default (period window 1% left, threshold 2%)",
    );
  });

  it("a tier-2 task never gets a tier-1 lane", () => {
    const { ids } = run({ readings: [claude()], tasks: [candidates(2, DEFAULT, {}, "default")] });
    assert.deepEqual(ids, ["claude@default:sonnet"]);
  });

  it("in the band the exact tier beats a higher tier with more pace; outside it pace wins", () => {
    const lanes = [lane("claude", "hi", 3), lane("codex", "ex", 2)];
    const at = (claudeLeft: number) =>
      run({
        tasks: [lanes],
        readings: [
          reading("claude", pool("claude", [week(claudeLeft, 100)])),
          reading("codex", pool("codex", [week(0.5, 100)])),
        ],
      }).ids;
    assert.deepEqual(at(0.51), ["codex@default:ex"]);
    assert.deepEqual(at(0.6), ["claude@default:hi"]);
  });

  it("the driver's lane sorts after another provider's in the band", () => {
    const readings = [
      reading("claude", pool("claude", [week(0.53, 1)])),
      reading("codex", pool("codex", [week(0.52, 1)])),
    ];
    assert.deepEqual(run({ readings, driver: "claude" }).ids, ["codex@default:m"]);
    assert.deepEqual(run({ readings, driver: null }).ids, ["claude@default:m"]);
  });
});

describe("route: removals", () => {
  const readings = [
    reading("claude", pool("claude", [week(0.3, 100)])),
    reading("codex", pool("codex", [week(0.9, 100)])),
  ];

  it("codex leads when nothing removes it", () => {
    assert.deepEqual(run({ readings }).ids, ["codex@default:m"]);
  });

  it("missing consent", () => {
    const c = config("claude", "codex");
    c.agents["codex@default"] = { consent: false, path: "/bin/codex" };
    const { ids, pools } = run({ readings, config: c });
    assert.deepEqual(ids, ["claude@default:m"]);
    assert.equal(rowOf(pools, "codex@default")?.status, "skipped: no consent");
    assert.equal(rowOf(pools, "codex@default")?.pace, null);
  });

  it("an error reading", () => {
    const err: UsageReading = { ...reading("codex"), error: "codex app-server timed out" };
    const { ids, pools } = run({ readings: [readings[0] as UsageReading, err] });
    assert.deepEqual(ids, ["claude@default:m"]);
    assert.equal(rowOf(pools, "codex@default")?.status, "skipped: codex app-server timed out");
  });

  it("exclude by lane id and by lane key", () => {
    assert.deepEqual(run({ readings, exclude: ["codex@default:m"] }).ids, ["claude@default:m"]);
    assert.deepEqual(run({ readings, exclude: ["codex@default"] }).ids, ["claude@default:m"]);
  });

  it("empty candidate list gives null", () => {
    const { ids } = run({ readings, tasks: [[], [lane("claude", "m")]] });
    assert.deepEqual(ids, [null, "claude@default:m"]);
  });
});

describe("route: batch split", () => {
  it("a batch of 3 over 3 disjoint-pool band lanes gets 3 distinct lanes", () => {
    const lanes = [lane("claude", "m"), lane("codex", "m"), lane("grok", "m")];
    const readings = [
      reading("claude", pool("claude", [week(0.51, 100)])),
      reading("codex", pool("codex", [week(0.52, 100)])),
      reading("grok", pool("grok", [week(0.5, 100)])),
    ];
    const { ids } = run({ readings, tasks: [lanes, lanes, lanes] });
    assert.deepEqual(ids, ["codex@default:m", "claude@default:m", "grok@default:m"]);
  });

  it("a lane at pace < best × 0.95 gets no batch task", () => {
    // codex pace 0.50*1.68 = 0.84; 0.84 * 0.95 = 0.798; claude pace 0.47*1.68 = 0.7896 < 0.798
    const readings = [
      reading("claude", pool("claude", [week(0.49, 100)])),
      reading("codex", pool("codex", [week(0.52, 100)])),
    ];
    const { ids } = run({ readings, tasks: [FLAT, FLAT, FLAT] });
    assert.deepEqual(ids, ["codex@default:m", "codex@default:m", "codex@default:m"]);
  });

  it("a lane exactly at best × 0.95 is in the band", () => {
    // At 84 h: codex pace (0.52 − 0.02) × 168 / 84 = 1, claude (0.495 − 0.02) × 168 / 84 = 0.95 exactly in floats.
    const readings = [
      reading("claude", pool("claude", [week(0.495, 84)])),
      reading("codex", pool("codex", [week(0.52, 84)])),
    ];
    const { ids } = run({ readings, tasks: [FLAT, FLAT] });
    assert.deepEqual(ids, ["codex@default:m", "claude@default:m"]);
  });

  it("with claude:haiku, claude:sonnet (one pool) and grok:grok-4.7 in the band, a batch of 3 gets haiku, grok, haiku", () => {
    const lanes = [lane("claude", "haiku", 1), lane("claude", "sonnet", 2), lane("grok", "grok-4.7", 1)];
    const readings = [
      reading("claude", pool("claude", [week(0.5, 100)])),
      reading("grok", pool("grok", [week(0.5, 100)])),
    ];
    const { ids } = run({ readings, tasks: [lanes, lanes, lanes] });
    assert.deepEqual(ids, ["claude@default:haiku", "grok@default:grok-4.7", "claude@default:haiku"]);
  });

  it("two tier-1 tasks when the Claude pool leads never split onto another Claude model", () => {
    const t1 = candidates(1, DEFAULT, {}, "default");
    const { ids } = run({
      readings: [reading("claude", pool("claude", [week(0.9, 100)]))],
      tasks: [t1, t1],
    });
    assert.deepEqual(ids, ["claude@default:haiku", "claude@default:haiku"]);
  });

  it("tasks at different tiers alternate across disjoint pools in the band", () => {
    const readings = [
      reading("codex", pool("codex", [window(50, NOW + 100 * H, "period", 168)])),
      reading("claude", pool("claude", [window(49, NOW + 100 * H, "period", 168)])),
    ];
    const { ids } = run({
      readings,
      tasks: [candidates(1, DEFAULT, {}, "default"), candidates(2, DEFAULT, {}, "default")],
    });
    assert.deepEqual(ids, ["claude@default:haiku", "codex@default:gpt-6.1-terra"]);
  });
});

describe("route: pool cap", () => {
  it("a full pool sends the task to an eligible lane outside the band", () => {
    const readings = [
      reading("claude", pool("claude", [week(0.9, 100)])),
      reading("codex", pool("codex", [week(0.4, 100)])),
    ];
    assert.deepEqual(run({ readings }).ids, ["claude@default:m"]);
    const running = Array<string>(10).fill("claude@default:m");
    assert.deepEqual(run({ readings, running }).ids, ["codex@default:m"]);
  });

  it("a batch over one lane fills the cap, then waits", () => {
    const l = lane("claude", "m");
    const cfg: Config = { ...config("claude"), maxPerPool: 2 };
    const { ids } = run({
      readings: [reading("claude", pool("claude", [week(0.5, 100)]))],
      config: cfg,
      tasks: [[l], [l], [l]],
    });
    assert.deepEqual(ids, ["claude@default:m", "claude@default:m", "wait"]);
  });

  it("lanes sharing a pool count together toward the cap", () => {
    const cfg: Config = { ...config("claude"), maxPerPool: 1 };
    const { ids } = run({
      readings: [reading("claude", pool("claude", [week(0.5, 100)]))],
      config: cfg,
      running: ["claude@default:sonnet"],
      tasks: [[lane("claude", "haiku")]],
    });
    assert.deepEqual(ids, ["wait"]);
  });

  it("no eligible lane is null, not wait", () => {
    const cfg: Config = { ...config("claude"), maxPerPool: 1 };
    const { ids } = run({
      readings: [reading("claude", pool("claude", [week(0.01, 100)]))],
      config: cfg,
      running: ["claude@default:m"],
      tasks: [[lane("claude", "m")]],
    });
    assert.deepEqual(ids, [null]);
  });

  it("a task running elsewhere counts as band load", () => {
    const readings = [
      reading("claude", pool("claude", [week(0.5, 100)])),
      reading("codex", pool("codex", [week(0.52, 100)])),
    ];
    assert.deepEqual(run({ readings }).ids, ["codex@default:m"]);
    assert.deepEqual(run({ readings, running: ["codex@default:m"] }).ids, ["claude@default:m"]);
  });

  it("running ids with no usable pool change nothing", () => {
    const readings = [
      reading("claude", pool("claude", [week(0.5, 100)])),
      reading("codex", pool("codex", [week(0.52, 100)])),
    ];
    assert.deepEqual(
      run({ readings, running: ["grok@default:m", "garbage"] }).ids,
      run({ readings, running: [] }).ids,
    );
  });
});

describe("route: thresholds through window()", () => {
  const single = (w: Window, driver: AgentId | null = null) => {
    const r = run({ driver, readings: [reading("claude", pool("claude", [w]))] });
    return { id: r.ids[0], status: rowOf(r.pools, "claude@default")?.status };
  };

  it("98% used is at the floor: out on a short window, a weekly, and a weekly in the waiver window", () => {
    for (const [w, driver] of [
      [window(98, NOW + 3 * H, "short", 5), null],
      [window(98, NOW + 100 * H, "period", 168), null],
      [window(98, NOW + H, "period", 168), "claude"],
    ] as const) {
      const r = single(w, driver);
      assert.equal(r.id, null);
      assert.match(String(r.status), /^out: /);
    }
  });

  it("95% used is at the driver reserve: out", () => {
    const r = single(window(95, NOW + 100 * H, "period", 168), "claude");
    assert.equal(r.id, null);
    assert.match(String(r.status), /^out: /);
  });

  it("a pool with no window is out", () => {
    const { ids, pools } = run({
      readings: [reading("claude", pool("claude", [])), reading("codex", pool("codex", [week(0.3, 100)]))],
    });
    assert.deepEqual(ids, ["codex@default:m"]);
    assert.equal(rowOf(pools, "claude@default")?.status, "out: no window");
  });
});

describe("route: own pool", () => {
  it("an agy-3p lane is not eligible when the reading has no agy-3p pool", () => {
    const gemini = pool("agy", [week(0.9, 100)], {
      id: "agy-gemini@default",
      keys: ["agy-gemini"],
    });
    const agyLanes = candidates(1, DEFAULT, {}, "default").filter((l) => l.agent === "agy");
    const { ids } = run({
      readings: [reading("agy", gemini)],
      exclude: ["agy-gemini@default"],
      tasks: [agyLanes],
    });
    assert.deepEqual(ids, [null]);
  });
});

describe("route: accounts", () => {
  const work = (remaining: number, hours = 100): UsageReading => ({
    ...reading("claude", pool("claude", [week(remaining, hours)], { id: "claude@work", account: "work" })),
    account: "work",
  });
  const workLane: Lane = { ...lane("claude", "m"), id: "claude@work:m", account: "work" };
  const cfg: Config = {
    version: 1,
    agents: {
      "claude@default": { consent: true, path: "/bin/claude" },
      "claude@work": { consent: true, path: "/bin/claude", home: "/h/work" },
    },
  };
  const both = (def: number, acct: number) => [
    reading("claude", pool("claude", [week(def, 100)])),
    work(acct),
  ];

  it("routes an account's pool independently of the default one", () => {
    const tasks = [[lane("claude", "m"), workLane]];
    assert.deepEqual(run({ readings: both(0.3, 0.9), config: cfg, tasks }).ids, ["claude@work:m"]);
    assert.deepEqual(run({ readings: both(0.9, 0.3), config: cfg, tasks }).ids, ["claude@default:m"]);
    // The default pool alone does not make the account lane eligible.
    const onlyDefault = [reading("claude", pool("claude", [week(0.9, 100)]))];
    assert.deepEqual(run({ readings: onlyDefault, config: cfg, tasks: [[workLane]] }).ids, [null]);
  });

  it("excludes by key id: the account's exclusion leaves the default lane", () => {
    const tasks = [[lane("claude", "m"), workLane]];
    assert.deepEqual(run({ readings: both(0.3, 0.9), config: cfg, tasks, exclude: ["claude@work"] }).ids, [
      "claude@default:m",
    ]);
  });

  it("applies the driver reserve to the default account only", () => {
    const { pools } = run({ driver: "claude", readings: both(0.5, 0.5), config: cfg, tasks: [[]] });
    assert.equal(thresholdOf(rowOf(pools, "claude@default"), 0.5, 1.68), 0.05);
    assert.equal(thresholdOf(rowOf(pools, "claude@work"), 0.5, 1.68), 0.02);
  });

  it("prefers an account of the driver's agent over its default in a tie", () => {
    const tasks = [[lane("claude", "m"), workLane]];
    const readings = [reading("claude", pool("claude", [week(0.5, 100)])), work(0.5)];
    assert.deepEqual(run({ driver: "codex", readings, config: cfg, tasks }).ids, ["claude@default:m"]);
    // Equal pools would differ by the reserve; drop it to isolate the tie-break.
    const flat: Config = { ...cfg, reserve: { claude: 0 } };
    assert.deepEqual(run({ driver: "claude", readings, config: flat, tasks }).ids, ["claude@work:m"]);
  });

  it("a skipped account with no pools is row claude@work", () => {
    const err: UsageReading = { ...reading("claude"), account: "work", error: "not logged in" };
    const { pools } = run({ readings: [err], config: cfg, tasks: [[workLane]] });
    assert.deepEqual(pools, [
      { id: "claude@work", agent: "claude", pace: null, status: "skipped: not logged in" },
    ]);
    const off: Config = {
      ...cfg,
      agents: { ...cfg.agents, "claude@work": { consent: false, path: "/bin/claude", home: "/h/work" } },
    };
    const noConsent = run({ readings: [work(0.9)], config: off, tasks: [[workLane]] });
    assert.deepEqual(noConsent.ids, [null]);
    assert.equal(rowOf(noConsent.pools, "claude@work")?.status, "skipped: no consent");
  });
});
