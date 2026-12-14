import {
  type AgentId,
  type Config,
  DEFAULT_ACCOUNT,
  instanceId,
  isCreditKey,
  keyId,
  type Lane,
  type Pool,
  type UsageReading,
} from "./types.ts";

export const FLOOR = 0.02;
export const DEFAULT_MAX_PER_POOL = 10;
const OUT_PREFIX = "out: ";
const RESERVE = 0.05;
const WAIVER_H = 2;
const TIE = 0.05;
const MIN_H = 0.1;

export interface PoolRow {
  id: string;
  agent: AgentId;
  pace: number | null;
  status: "ok" | `out: ${string}` | `skipped: ${string}`;
  /** True when a `period` window (its own or a bounding unscoped pool's) is what makes this pool out. */
  periodOut?: boolean;
}

export const isOutStatus = (status: PoolRow["status"] | undefined): boolean =>
  status?.startsWith(OUT_PREFIX) === true;

const pct = (x: number) => `${Math.round(x * 100)}%`;

const isCredit = (p: Pool) => p.keys.some(isCreditKey);

function skipReason(r: UsageReading, config: Config): string | undefined {
  if (r.pools.some(isCredit)) return r.error;
  const a = config.agents[instanceId(r.agent, r.account)];
  if (!a?.consent) return "no consent";
  return r.error;
}

function poolRow(pool: Pool, now: number, driver: AgentId | null, reserve: number): PoolRow {
  const credit = isCredit(pool);
  let out = pool.windows.length === 0 ? "no window" : undefined;
  let periodOut = false;
  let pace = Infinity;
  let periodPace = Infinity;
  for (const w of pool.windows) {
    // A credit balance does not renew at its expiry: it stays out until the next read.
    if (credit && w.resetsAt !== null && w.resetsAt <= now) {
      out ??= "credits expired";
      if (w.kind === "period") periodOut = true;
      continue;
    }
    const [remaining, resetsAt] =
      w.resetsAt !== null && w.resetsAt <= now ? [1, null] : [w.remaining, w.resetsAt];
    const hoursLeft = resetsAt !== null ? (resetsAt - now) / 3.6e6 : w.periodHours;
    // The driver's own login is taken to be its default account.
    const threshold =
      w.kind === "period" &&
      pool.agent === driver &&
      pool.account === DEFAULT_ACCOUNT &&
      !credit &&
      hoursLeft > WAIVER_H
        ? reserve
        : FLOOR;
    if (remaining - threshold <= 0) {
      out ??= `${w.kind} window ${pct(remaining)} left, threshold ${pct(threshold)}`;
      if (w.kind === "period") periodOut = true;
    }
    const p = ((remaining - threshold) * w.periodHours) / Math.max(hoursLeft, MIN_H);
    pace = Math.min(pace, p);
    if (w.kind === "period") periodPace = Math.min(periodPace, p);
  }
  if (out) {
    return {
      id: pool.id,
      agent: pool.agent,
      pace: null,
      status: `${OUT_PREFIX}${out}`,
      ...(periodOut ? { periodOut: true } : {}),
    };
  }
  return {
    id: pool.id,
    agent: pool.agent,
    pace: periodPace < Infinity ? periodPace : pace,
    status: "ok",
  };
}

const drawsOn = (pool: Pool, key: string, account: string, model: string) =>
  pool.account === account &&
  pool.keys.some((k) => k === key) &&
  (!pool.models || pool.models.includes(model));

// A credit lane spends a pool, not the driver's own subscription.
const isDriver = (l: Lane, driver: AgentId | null) =>
  l.agent === driver && l.account === DEFAULT_ACCOUNT && !isCreditKey(l.key);

/** `undated`: the lane draws on a credit pool with no expiry. */
type Scored = { lane: Lane; pace: number; pools: Set<string>; undated: boolean };

function pick(lanes: Scored[], driver: AgentId | null, load: (l: Scored) => number): Scored | undefined {
  // Undated credits never outrank another lane, however high their pace (§13).
  const open = lanes.some((l) => !l.undated) ? lanes.filter((l) => !l.undated) : lanes;
  const best = Math.max(...open.map((l) => l.pace));
  const band = open.filter((l) => l.pace >= best * (1 - TIE));
  band.sort(
    (a, b) =>
      load(a) - load(b) ||
      a.lane.tier - b.lane.tier ||
      Number(!isDriver(b.lane, driver)) - Number(!isDriver(a.lane, driver)) ||
      b.pace - a.pace ||
      (a.lane.id < b.lane.id ? -1 : a.lane.id > b.lane.id ? 1 : 0),
  );
  return band[0];
}

/** Pure: assigns each task the lane whose pools most need spending (§9.2). */
export function route(input: {
  now: number;
  driver: AgentId | null;
  readings: UsageReading[];
  config: Config;
  exclude: Set<string>; // lane ids or key ids
  running: string[]; // lane id of each task already holding a lane, in this process or another
  tasks: Lane[][]; // per task, its candidate lanes in candidates() order
}): { assignments: (Lane | "wait" | null)[]; pools: PoolRow[] } {
  const { now, driver, readings, config } = input;
  const pools: PoolRow[] = [];
  const usable: { pool: Pool; pace: number | null }[] = [];
  for (const r of readings) {
    const skip = skipReason(r, config);
    if (r.pools.length === 0 && skip) {
      pools.push({
        id: instanceId(r.agent, r.account),
        agent: r.agent,
        pace: null,
        status: `skipped: ${skip}`,
      });
    }
    const readingRows = r.pools.map((p) => {
      const reserve = Math.max(config.reserve?.[p.agent] ?? RESERVE, FLOOR);
      return { pool: p, row: poolRow(p, now, driver, reserve) };
    });
    // An unscoped pool (e.g. `claude@default` or an unknown-model window) bounds every other pool
    // sharing its key on the same account: if the unscoped pool is out, those pools cannot report `ok`.
    const unscopedOut = new Map<string, PoolRow>();
    const unscopedPeriodOut = new Map<string, Set<string>>();
    for (const { pool: p, row } of readingRows) {
      if (p.models || row.pace !== null || !isOutStatus(row.status)) continue;
      for (const k of p.keys) {
        const kid = keyId(k, p.account);
        // Prefer the primary key pool (e.g. `claude@default`) as the named blocker when multiple are out.
        if (!unscopedOut.has(kid) || p.id === kid) unscopedOut.set(kid, row);
        if (row.periodOut) {
          const ids = unscopedPeriodOut.get(kid) ?? new Set<string>();
          ids.add(p.id);
          unscopedPeriodOut.set(kid, ids);
        }
      }
    }
    const isPeriodBlocked = (p: Pool): boolean =>
      p.keys.length > 0 &&
      p.keys.every((k) => {
        const ids = unscopedPeriodOut.get(keyId(k, p.account));
        return ids !== undefined && [...ids].some((id) => id !== p.id);
      });
    for (const { pool: p, row: raw } of readingRows) {
      if (skip) {
        const { periodOut: _, ...rest } = raw;
        pools.push({ ...rest, pace: null, status: `skipped: ${skip}` });
        continue;
      }
      let row = raw;
      if (row.pace !== null) {
        const blockers = p.keys.map((k) => {
          const b = unscopedOut.get(keyId(k, p.account));
          return b && b.id !== p.id ? b : undefined;
        });
        if (blockers.every((b): b is PoolRow => b !== undefined) && blockers[0]) {
          const blocker = blockers[0];
          row = {
            ...row,
            pace: null,
            status: `${OUT_PREFIX}bounded by ${blocker.id} (${blocker.status.slice(OUT_PREFIX.length)})`,
            ...(isPeriodBlocked(p) ? { periodOut: true } : {}),
          };
        }
      } else if (!row.periodOut && isPeriodBlocked(p)) {
        row = { ...row, periodOut: true };
      }
      pools.push(row);
      usable.push({ pool: p, pace: row.pace });
    }
  }

  const cap = config.maxPerPool ?? DEFAULT_MAX_PER_POOL;
  const counts = new Map<string, number>(); // tasks per pool id: running, then assigned in this call
  for (const id of input.running) {
    const colon = id.indexOf(":");
    const at = id.lastIndexOf("@", colon);
    if (colon < 0 || at < 0) continue;
    const [key, account, model] = [id.slice(0, at), id.slice(at + 1, colon), id.slice(colon + 1)];
    for (const { pool: p } of usable) {
      if (drawsOn(p, key, account, model)) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
    }
  }
  const count = (id: string) => counts.get(id) ?? 0;
  const load = (l: Scored) => Math.max(...[...l.pools].map(count));
  const assignments = input.tasks.map((candidates) => {
    let eligible: Scored[] = [];
    for (const lane of candidates) {
      const kid = keyId(lane.key, lane.account);
      if (input.exclude.has(lane.id) || input.exclude.has(kid)) continue;
      const own = usable.filter(({ pool: p }) => drawsOn(p, lane.key, lane.account, lane.model));
      const paces = own.flatMap((u) => (u.pace === null ? [] : [u.pace]));
      // A lane needs its own pool; a reading without its own pool id makes it ineligible.
      if (!own.some((u) => u.pool.id === kid) || paces.length < own.length) continue;
      const isFallbackUnmetered = (p: Pool) =>
        Boolean(p.unmetered) && config.agents[instanceId(p.agent, p.account)]?.priority !== "normal";
      const undated = own.some(
        (u) =>
          (isCredit(u.pool) && u.pool.windows.some((w) => w.resetsAt === null)) ||
          isFallbackUnmetered(u.pool),
      );
      eligible.push({ lane, pace: Math.min(...paces), pools: new Set(own.map((u) => u.pool.id)), undated });
    }
    if (eligible.length === 0) return null;
    eligible = eligible.filter((l) => load(l) < cap);
    if (eligible.length === 0) return "wait";
    const chosen = pick(eligible, driver, load);
    if (!chosen) return null;
    for (const id of chosen.pools) counts.set(id, (counts.get(id) ?? 0) + 1);
    return chosen.lane;
  });
  return { assignments, pools };
}
