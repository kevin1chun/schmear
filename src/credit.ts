import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { agyCreditExhausted, agyCreditSpec, agyCreditUnspent } from "./agents/agy.ts";
import { budgetStopped, creditExhausted, creditSpec } from "./agents/claude.ts";
import {
  readConsole,
  readSessionEntries,
  type SessionEntry,
  type SessionVendor,
  type VendorBalance,
} from "./console.ts";
import { readGoogle } from "./google.ts";
import { stateDir, usage, writeAtomic } from "./state.ts";
import {
  type AgentId,
  type CreditKey,
  type CreditPoolConfig,
  DEFAULT_ACCOUNT,
  type LaunchSpec,
  parseCreditPool,
  parseInstance,
  type UsageReading,
  type WorkerFailure,
  type WorkerRun,
} from "./types.ts";
import { errorMessage, execFileAsync, isRecord } from "./util.ts";
import { formatDate, formatUsd, NAMES } from "./view.ts";

const LedgerLineSchema = z.discriminatedUnion("kind", [
  z.object({
    at: z.number(),
    kind: z.literal("balance"),
    usd: z.number(),
    floorUsd: z.number().min(0),
    tranche: z.string().optional(),
    // The rest of the read, so a pool no session reads can be estimated from it (§13).
    grantedUsd: z.number().optional(),
    resetsAt: z.number().nullable().optional(),
    expiring: z.object({ usd: z.number(), grantedUsd: z.number() }).optional(),
    name: z.string().optional(),
    // A seed from the plan's monthly grant, not a read.
    estimated: z.literal(true).optional(),
  }),
  z.object({
    at: z.number(),
    taskId: z.string().min(1),
    kind: z.enum(["reserve", "settle", "exhausted"]),
    usd: z.number().min(0),
  }),
  // `schmear credits reset`: clears `exhausted` without a new base, so the settles since the base still count.
  z.object({ at: z.number(), kind: z.literal("cleared") }),
]);
export type LedgerLine = z.infer<typeof LedgerLineSchema>;
type TaskKind = Exclude<LedgerLine["kind"], "balance" | "cleared">;
type BalanceLine = Extract<LedgerLine, { kind: "balance" }>;
type Balance = Exclude<VendorBalance, { error: string }>;

/** Credits are valued as a 30-day allowance, so a grant near expiry outranks subscriptions (§13). */
const PERIOD_HOURS = 720;
/** Above Claude Code's ~28 h per-call limit (R11), so an older unsettled reserve is a killed process's leak. */
const RESERVE_TTL_MS = 30 * 3_600_000;
/** A seed's guess at when the monthly grant resets; a wrong one self-corrects when the vendor reports the credit out. */
const SEED_PERIOD_MS = 30 * 24 * 3_600_000;

const ledgerPath = (poolId: string): string => join(stateDir(), "ledger", `${poolId}.jsonl`);

/** One `O_APPEND` write per line, so every reader sees the same line order. */
export async function appendLedger(poolId: string, line: LedgerLine): Promise<void> {
  await mkdir(dirname(ledgerPath(poolId)), { recursive: true, mode: 0o700 });
  await appendFile(ledgerPath(poolId), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** Line `n` (1-based) parsed, or a throw naming the first invalid field. */
function ledgerLine(text: string, n: number): LedgerLine {
  let l: unknown;
  try {
    l = JSON.parse(text);
  } catch {
    throw new Error(`ledger line ${n}: not JSON`);
  }
  const result = LedgerLineSchema.safeParse(l);
  if (!result.success)
    throw new Error(`ledger line ${n}: ${String(result.error.issues[0].path[0] ?? "not an object")}`);
  return result.data;
}

/** Complete lines only (one still being written is skipped); an invalid complete line throws. */
export async function readLedger(poolId: string): Promise<LedgerLine[]> {
  let text: string;
  try {
    text = await readFile(ledgerPath(poolId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const end = text.lastIndexOf("\n");
  return end < 0
    ? []
    : text
        .slice(0, end)
        .split("\n")
        .map((l, i) => ledgerLine(l, i + 1));
}

/**
 * Replays ledger lines in file order (§13). `base`: the newest balance line; one not newer than the current base is
 * ignored, so a duplicate append cannot drop the settles before it. A reserve is valid only if it fits above the
 * base's floor given the lines before it; an invalid one is void, so every process agrees without a lock.
 * `open`: the valid reservations not yet settled, held across balance lines until older than RESERVE_TTL_MS at the
 * next line's `at` (or at `now` after the last line), so the room a reserve was sized on is the room it is checked on.
 */
export function replay(
  lines: LedgerLine[],
  now = Date.now(),
): {
  base?: { usd: number; floorUsd: number };
  left: number;
  open: Map<string, number>;
  exhausted: boolean;
} {
  let base: { at: number; usd: number; floorUsd: number } | undefined;
  let left = 0;
  let exhausted = false;
  const open = new Map<string, { usd: number; at: number }>();
  const release = (at: number) => {
    for (const [taskId, r] of open) {
      if (r.at < at - RESERVE_TTL_MS) {
        left += r.usd;
        open.delete(taskId);
      }
    }
  };
  for (const l of lines) {
    release(l.at);
    if (l.kind === "balance") {
      if (base && l.at <= base.at) continue;
      base = l;
      left = l.usd;
      for (const r of open.values()) left -= r.usd;
      exhausted = false;
    } else if (l.kind === "reserve") {
      if (base && !exhausted && l.usd > 0 && l.usd <= left - base.floorUsd) {
        left -= l.usd;
        open.set(l.taskId, { usd: l.usd, at: l.at });
      }
    } else if (l.kind === "settle") {
      left -= l.usd;
      const reserved = open.get(l.taskId);
      if (reserved !== undefined) {
        left += reserved.usd;
        open.delete(l.taskId);
      }
    } else if (l.kind === "cleared") {
      exhausted = false;
    } else {
      exhausted = true;
    }
  }
  release(now);
  return {
    ...(base ? { base: { usd: base.usd, floorUsd: base.floorUsd } } : {}),
    left: exhausted ? 0 : left,
    open: new Map([...open].map(([taskId, r]) => [taskId, r.usd])),
    exhausted,
  };
}

/** A pool that cannot route, windowless so the router reports `error` under its id. */
function skipped(id: string, error: string, fetchedAt: number): UsageReading {
  const parsed = parseCreditPool(id);
  // An id that names no credit key (the 0.4 shape's keys) is shown under Claude, 0.4's only credit vendor.
  const agent: AgentId = parsed?.agent ?? "claude";
  const account = parsed?.name ?? id;
  return {
    agent,
    account,
    fetchedAt,
    warnings: [],
    error,
    pools: [{ id, agent, account, keys: [parsed?.key ?? "claude-credits"], windows: [] }],
  };
}

const BILLING_ACCOUNT_RE = /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/;

/** The first problem of a hand-edited entry, or undefined when it can spend. */
function entryError(id: string, entry: unknown): string | undefined {
  const parsed = parseCreditPool(id);
  if (!parsed) return "credit pool id invalid";
  const invalid = (field: string) => `credit pool config invalid: ${field}`;
  if (!isRecord(entry) || Array.isArray(entry)) return invalid("not an object");
  const { keyCommand, overageOff, taskCapUsd, org, billingAccount, grantUsd } = entry;
  if (
    !Array.isArray(keyCommand) ||
    keyCommand.length === 0 ||
    !keyCommand.every((a) => typeof a === "string")
  )
    return invalid("keyCommand");
  if (overageOff !== true) return invalid("overageOff");
  if (
    taskCapUsd !== undefined &&
    !(typeof taskCapUsd === "number" && Number.isFinite(taskCapUsd) && taskCapUsd > 0)
  )
    return invalid("taskCapUsd");
  if (grantUsd !== undefined && !(typeof grantUsd === "number" && Number.isFinite(grantUsd) && grantUsd > 0))
    return invalid("grantUsd");
  if (parsed.key === "claude-credits" && !(typeof org === "string" && org.length > 0)) return invalid("org");
  if (parsed.key === "gemini-credits") {
    // agy has no budget stop, so a cap would be ledger-only.
    if (taskCapUsd !== undefined) return invalid("taskCapUsd");
    if (
      billingAccount !== undefined &&
      !(typeof billingAccount === "string" && BILLING_ACCOUNT_RE.test(billingAccount))
    )
      return invalid("billingAccount");
  }
  return undefined;
}

/** The org or billing account a pool spends. */
const owner = (pool: CreditPoolConfig): string | undefined => pool.org ?? pool.billingAccount;

/**
 * `config.credits` split into the pools that can spend and a skipped reading per bad entry; a pool whose agent has no
 * instance in `routable` is skipped too (a credit run launches as one of them, `creditLogin`).
 */
export function parseCredits(
  credits: Record<string, unknown> | undefined,
  routable: string[],
  now = Date.now(),
): { pools: Map<string, CreditPoolConfig>; invalid: Map<string, UsageReading> } {
  const pools = new Map<string, CreditPoolConfig>();
  const invalid = new Map<string, UsageReading>();
  for (const [id, entry] of Object.entries(credits ?? {})) {
    const agent = parseCreditPool(id)?.agent ?? "claude";
    const error =
      entryError(id, entry) ??
      (routable.some((r) => parseInstance(r)?.agent === agent)
        ? undefined
        : `no consented ${NAMES[agent]} account to run this pool; tick one in schmear init, or run: schmear credits remove ${id}`);
    if (error === undefined) pools.set(id, entry as CreditPoolConfig);
    else invalid.set(id, skipped(id, error, now));
  }
  // Two pools on one org or billing account would each spend its whole balance, so both are skipped.
  for (const [id, pool] of pools) {
    const other = [...pools].find(([o, p]) => o !== id && owner(p) !== undefined && owner(p) === owner(pool));
    if (other)
      invalid.set(
        id,
        skipped(
          id,
          `credit pool config invalid: ${pool.org ? "org" : "billingAccount"} shared with ${other[0]}`,
          now,
        ),
      );
  }
  for (const id of invalid.keys()) pools.delete(id);
  return { pools, invalid };
}

/**
 * A provider's balances by pool id, cached as one usage reading; `error` set when any pool failed, so it rereads within
 * 60 s. `owners`: each pool's org or billing account when read, so a pool re-added elsewhere rereads.
 */
type ProviderReading = UsageReading & {
  balances: Record<string, VendorBalance>;
  owners?: Record<string, string | undefined>;
};

/** Every pool of `pools` gets an entry, so a session file that cannot be read fails each pool alike. */
const readWith =
  (
    vendor: SessionVendor,
    read: (
      sessions: Record<string, SessionEntry>,
      pools: [string, CreditPoolConfig][],
    ) => Promise<Record<string, VendorBalance>>,
  ) =>
  async (pools: [string, CreditPoolConfig][]): Promise<Record<string, VendorBalance>> => {
    let sessions: Record<string, SessionEntry>;
    try {
      sessions = await readSessionEntries(vendor);
    } catch (err) {
      const error = errorMessage(err);
      return Object.fromEntries(pools.map(([id]) => [id, { error }]));
    }
    return read(sessions, pools);
  };

const readBalances = readWith("claude", (sessions, pools) =>
  readConsole(sessions, Object.fromEntries(pools.map(([id, p]) => [id, p.org as string]))),
);

const readGoogleBalances = readWith("google", async (sessions, pools) => {
  const billed = pools.filter(([, p]) => p.billingAccount !== undefined);
  return {
    ...Object.fromEntries(pools.map(([id]) => [id, { error: "no billing account recorded for this pool" }])),
    ...(billed.length === 0
      ? {}
      : await readGoogle(
          Object.fromEntries(Object.entries(sessions).map(([label, e]) => [label, e.cookie])),
          Object.fromEntries(billed.map(([id, p]) => [id, p.billingAccount as string])),
        )),
  };
});

/** What differs per credit key: the balance read, the key's launch, and how a run's outcome is read. */
interface Vendor {
  read(pools: [string, CreditPoolConfig][]): Promise<Record<string, VendorBalance>>;
  spec(spec: LaunchSpec, key: string, budgetUsd: number): LaunchSpec;
  exhausted(f: WorkerFailure): boolean;
  budgetStopped(run: WorkerRun): boolean;
  /** The vendor rejected the run before any spend, so its prompted run settles 0, not B. */
  unspent(f: WorkerFailure): boolean;
}

const VENDORS: Record<CreditKey, Vendor> = {
  "claude-credits": {
    read: readBalances,
    spec: creditSpec,
    exhausted: creditExhausted,
    budgetStopped,
    unspent: () => false,
  },
  "gemini-credits": {
    read: readGoogleBalances,
    spec: agyCreditSpec,
    exhausted: agyCreditExhausted,
    budgetStopped: () => false,
    unspent: agyCreditUnspent,
  },
};

/** The vendor of a validated pool id. */
const vendorOf = (poolId: string): Vendor =>
  VENDORS[(parseCreditPool(poolId) as NonNullable<ReturnType<typeof parseCreditPool>>).key];

/** A failed ledger write as its errno code, else its message. */
const writeError = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? errorMessage(err);

/**
 * The balance line to append for a read at `fetchedAt`, or undefined when `last` stands: the read is not newer, or
 * has the same amounts, expiry and no differing tranche. An absent tranche never counts as a change, so a field that
 * flaps cannot clear `exhausted` or drop settles; a new tranche with equal amounts is the next grant. A line without
 * the whole read, or an estimate, is always replaced.
 */
export function newBase(
  last: BalanceLine | undefined,
  balance: Balance,
  fetchedAt: number,
): LedgerLine | undefined {
  const { usd, floorUsd, tranche, grantedUsd, expiring, name } = balance;
  const { resetsAt } = balance.window;
  // An older read (another process's, cached before this one's) never replaces a newer base.
  if (last && last.at >= fetchedAt) return undefined;
  const changed =
    !last ||
    last.grantedUsd === undefined ||
    last.estimated === true ||
    last.resetsAt !== resetsAt ||
    last.usd !== usd ||
    last.floorUsd !== floorUsd ||
    (last.tranche !== undefined && tranche !== undefined && last.tranche !== tranche);
  if (!changed) return undefined;
  return {
    at: fetchedAt,
    kind: "balance",
    usd,
    floorUsd,
    ...(tranche !== undefined ? { tranche } : {}),
    grantedUsd,
    resetsAt,
    ...(expiring === undefined ? {} : { expiring }),
    ...(name === undefined ? {} : { name }),
  };
}

/** A ledger line read back as the balance it recorded. */
const lineBalance = (l: BalanceLine & { grantedUsd: number }): Balance => ({
  usd: l.usd,
  grantedUsd: l.grantedUsd,
  floorUsd: l.floorUsd,
  window: { resetsAt: l.resetsAt ?? null },
  ...(l.expiring === undefined ? {} : { expiring: l.expiring }),
  warnings: [],
  ...(l.name === undefined ? {} : { name: l.name }),
});

/** One pool's reading, with its last key failure as a warning (decision 6). */
async function poolReading(
  id: string,
  balance: VendorBalance,
  fetchedAt: number,
  grantUsd: number | undefined,
): Promise<UsageReading> {
  const reading = await balanceReading(id, balance, fetchedAt, grantUsd);
  const failure = await readKeyError(id);
  if (failure) {
    const at = new Date(failure.at).toISOString().slice(0, 16).replace("T", " ");
    reading.warnings = [
      ...reading.warnings,
      `key command failed ${at} UTC: ${failure.error}; each task tries it and falls back to another lane until it works (schmear credits status rechecks)`,
    ];
  }
  return reading;
}

/**
 * The window's remaining fraction: 0 at or under the pool floor. A dated window measures only the money expiring at its
 * reset (`expiring`, at most `left`), so purchased or later money adds no urgency.
 */
function creditWindow(balance: Balance, left: number): { remaining: number; expiring?: number } {
  const floor = left <= balance.floorUsd;
  if (balance.expiring) {
    const expiring = Math.min(balance.expiring.usd, Math.max(0, left));
    const granted = balance.expiring.grantedUsd;
    return { remaining: floor || granted <= 0 ? 0 : Math.min(1, expiring / granted), expiring };
  }
  const granted = balance.grantedUsd;
  return { remaining: floor ? 0 : granted > 0 ? Math.min(1, left / granted) : 1 };
}

/**
 * The vendor balance, recorded as a `balance` line when it differs from the last one and is newer, minus what the
 * ledger holds and settled since. A balance no session could read is estimated from the newest balance line while
 * its grant is live, else from a seed of the plan's monthly `grantUsd`. A refused balance, an unreadable ledger, or an
 * unreadable balance with nothing to estimate from skips the pool.
 */
async function balanceReading(
  id: string,
  read: VendorBalance,
  fetchedAt: number,
  grantUsd: number | undefined,
): Promise<UsageReading> {
  if ("error" in read && read.refused) return skipped(id, read.error, fetchedAt);
  const parsed = parseCreditPool(id) as NonNullable<ReturnType<typeof parseCreditPool>>;
  let lines: LedgerLine[];
  try {
    lines = await readLedger(id);
  } catch (err) {
    return skipped(id, `credit ledger unreadable: ${errorMessage(err)}`, fetchedAt);
  }
  const last = lines.findLast((l) => l.kind === "balance");
  let line: LedgerLine | undefined;
  let balance: Balance;
  let estimate: string | undefined;
  if ("error" in read) {
    const now = Date.now();
    const live =
      last?.grantedUsd !== undefined && (last.resetsAt ?? Number.POSITIVE_INFINITY) > now
        ? (last as BalanceLine & { grantedUsd: number })
        : undefined;
    // A seed from a grant the config no longer names (the owner's plan changed) is redone, keeping its month and
    // the spending settled since it.
    const reseed =
      live?.estimated === true && grantUsd !== undefined && live.grantedUsd !== grantUsd ? live : undefined;
    let base = reseed ? undefined : live;
    if (!base) {
      if (grantUsd === undefined) return skipped(id, read.error, fetchedAt);
      const spent = reseed
        ? lines.reduce((sum, l) => (l.kind === "settle" && l.at > reseed.at ? sum + l.usd : sum), 0)
        : 0;
      const usd = Math.max(0, grantUsd - spent);
      base = {
        at: now,
        kind: "balance",
        usd,
        floorUsd: 0.02 * grantUsd,
        grantedUsd: grantUsd,
        resetsAt: reseed?.resetsAt ?? now + SEED_PERIOD_MS,
        expiring: { usd, grantedUsd: grantUsd },
        estimated: true,
      };
      line = base;
    }
    balance = lineBalance(base);
    estimate = `balance estimated from ${base.estimated ? `the ${formatUsd(base.grantedUsd)} monthly grant` : `the read of ${formatDate(base.at)}`} and spending since; ${read.error}`;
  } else {
    balance = read;
    line = newBase(last, balance, fetchedAt);
  }
  if (line) {
    try {
      await appendLedger(id, line);
    } catch (err) {
      return skipped(id, `credit ledger write failed: ${writeError(err)}`, fetchedAt);
    }
    lines.push(line);
  }
  const { left, exhausted } = replay(lines);
  const granted = balance.grantedUsd;
  const { remaining, expiring } = creditWindow(balance, left);
  return {
    agent: parsed.agent,
    account: parsed.name,
    fetchedAt,
    warnings: [
      ...balance.warnings,
      ...(estimate === undefined ? [] : [estimate]),
      ...(exhausted
        ? [
            `${id} stopped after the vendor reported its credit exhausted; after you add credit, run schmear credits reset ${id}`,
          ]
        : []),
    ],
    pools: [
      {
        id,
        agent: parsed.agent,
        account: parsed.name,
        keys: [parsed.key],
        windows: [
          { kind: "period", remaining, resetsAt: balance.window.resetsAt, periodHours: PERIOD_HOURS },
        ],
        ...(balance.name === undefined ? {} : { name: balance.name }),
        usd: {
          left,
          granted,
          ...(expiring === undefined ? {} : { expiring }),
          ...(balance.grantUsd === undefined ? {} : { grant: balance.grantUsd }),
          ...(balance.purchasedUsd === undefined ? {} : { purchased: balance.purchasedUsd }),
          ...(balance.spentMonthUsd === undefined ? {} : { spentMonth: balance.spentMonthUsd }),
          ...(estimate === undefined ? {} : { estimated: true }),
        },
      },
    ],
  };
}

/** The readings of `agent`'s pools, one vendor read per credit key through the usage cache (id = the key). */
export async function readCreditPools(
  agent: AgentId,
  pools: Map<string, CreditPoolConfig>,
  maxAgeMs: number,
): Promise<Map<string, UsageReading>> {
  const byKey = new Map<CreditKey, [string, CreditPoolConfig][]>();
  for (const [id, pool] of pools) {
    const parsed = parseCreditPool(id);
    if (parsed?.agent === agent) byKey.set(parsed.key, [...(byKey.get(parsed.key) ?? []), [id, pool]]);
  }
  const out = new Map<string, UsageReading>();
  for (const [key, mine] of byKey) {
    const read = async (): Promise<ProviderReading> => {
      const fetchedAt = Date.now();
      const balances = await VENDORS[key].read(mine);
      const errors = Object.values(balances).flatMap((b) => ("error" in b ? [b.error] : []));
      return {
        agent,
        account: DEFAULT_ACCOUNT,
        fetchedAt,
        warnings: [],
        pools: [],
        balances,
        owners: Object.fromEntries(mine.map(([id, p]) => [id, owner(p)])),
        ...(errors.length > 0 ? { error: errors.join(" ") } : {}),
      };
    };
    let reading = (await usage(key, read, maxAgeMs)) as ProviderReading;
    if (mine.some(([id, p]) => reading.owners?.[id] !== owner(p)))
      reading = (await usage(key, read, 0)) as ProviderReading;
    for (const [id, pool] of mine) {
      out.set(
        id,
        await poolReading(id, reading.balances[id] as VendorBalance, reading.fetchedAt, pool.grantUsd),
      );
    }
  }
  return out;
}

/**
 * B = min(left − floor, cap), cap = `taskCapUsd`, else a tenth of the grant (of the balance when no grant is live).
 * Appended as a reserve when > 0 and returned once the replay holds it open; a reserve voided by a line that landed
 * first is retried. B ≤ 0 (or no balance read yet) is a quota outcome. `clipped`: the pool, not the cap, set B.
 */
export async function reserveCredit(
  poolId: string,
  pool: CreditPoolConfig,
  grantedUsd: number,
  taskId: string,
): Promise<{ budget: number; clipped: boolean }> {
  for (;;) {
    const { base, left } = replay(await readLedger(poolId));
    if (!base) return { budget: 0, clipped: true };
    const cap = pool.taskCapUsd ?? (grantedUsd > 0 ? grantedUsd : base.usd) / 10;
    const budget = Math.min(left - base.floorUsd, cap);
    if (budget <= 0) return { budget, clipped: true };
    await appendLedger(poolId, { at: Date.now(), taskId, kind: "reserve", usd: budget });
    if (replay(await readLedger(poolId)).open.has(taskId)) return { budget, clipped: budget < cap };
  }
}

/**
 * The credit key: `keyCommand`'s stdout, run without a shell. The error names argv[0] and the exit only, never its
 * output. The timeout keeps an unanswered Keychain dialog from holding a task until the host's timeout.
 */
export async function readKey(command: string[], signal: AbortSignal, timeoutMs = 15_000): Promise<string> {
  const [file, ...args] = command;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(file as string, args, {
      signal,
      timeout: timeoutMs,
      encoding: "utf8",
    }));
  } catch (err) {
    const {
      code,
      signal: killed,
      killed: timedOut,
    } = err as { code?: unknown; signal?: unknown; killed?: unknown };
    if (timedOut === true && !signal.aborted)
      throw new Error(`${file} timed out after ${timeoutMs / 1000} s`);
    const why = typeof code === "number" ? `exit ${code}` : String(killed ?? code);
    throw new Error(`${file} ${why}`);
  }
  const key = stdout.trim();
  if (!key) {
    throw new Error(`${file} printed no key`);
  }
  return key;
}

const keyErrorPath = (poolId: string): string => join(stateDir(), "key-errors", `${poolId}.json`);

async function readKeyError(poolId: string): Promise<{ at: number; error: string } | undefined> {
  try {
    return JSON.parse(await readFile(keyErrorPath(poolId), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export const clearKeyError = (poolId: string): Promise<void> => rm(keyErrorPath(poolId), { force: true });

/** `readKey`, recording a failure (not an abort) for `usage` to show until a later read succeeds. */
export async function readPoolKey(poolId: string, command: string[], signal: AbortSignal): Promise<string> {
  let key: string;
  try {
    key = await readKey(command, signal);
  } catch (err) {
    if (!signal.aborted)
      await writeAtomic(keyErrorPath(poolId), JSON.stringify({ at: Date.now(), error: errorMessage(err) }));
    throw err;
  }
  await clearKeyError(poolId);
  return key;
}

/**
 * A credit lane's run (§13). `spec` carries the key and the reserved budget B; `settle` writes the run's ledger lines
 * and says whether the pool stopped it (then the key is dead for every model), with a note if a line failed to write.
 */
export interface CreditRun {
  spec: LaunchSpec;
  settle: (run: WorkerRun, costUsd: number | undefined) => Promise<{ stopped: boolean; note?: string }>;
}

/**
 * Reads the key, then reserves B. `"quota"`: B ≤ 0. `note`: the lane key cannot run this call. `cancelled`: the key
 * command was aborted.
 */
export async function openCreditRun(
  poolId: string,
  pool: CreditPoolConfig,
  grantedUsd: number,
  spec: LaunchSpec,
  signal: AbortSignal,
): Promise<CreditRun | "quota" | { note: string } | { cancelled: string }> {
  let key: string;
  try {
    key = await readPoolKey(poolId, pool.keyCommand, signal);
  } catch (err) {
    const message = errorMessage(err);
    return signal.aborted ? { cancelled: message } : { note: `${poolId} key command failed: ${message}` };
  }
  const vendor = vendorOf(poolId);
  const taskId = randomUUID();
  let reserved: { budget: number; clipped: boolean };
  try {
    reserved = await reserveCredit(poolId, pool, grantedUsd, taskId);
  } catch (err) {
    return { note: `${poolId} ledger write failed: ${writeError(err)}` };
  }
  const { budget, clipped } = reserved;
  if (budget <= 0) return "quota";
  const line = (kind: TaskKind, usd: number) => appendLedger(poolId, { at: Date.now(), taskId, kind, usd });
  return {
    spec: vendor.spec(spec, key, budget),
    settle: async (run, costUsd) => {
      const exhausted = run.failure !== undefined && vendor.exhausted(run.failure);
      // B below the cap: the pool, not the task, set the budget, so its stop is a quota outcome.
      const stopped = exhausted || (clipped && vendor.budgetStopped(run));
      // A prompted run without a cost may have spent all of B; the next balance read corrects it.
      const spent = run.prompted && !(run.failure && vendor.unspent(run.failure)) ? (costUsd ?? budget) : 0;
      try {
        await line("settle", spent);
        if (exhausted) await line("exhausted", 0);
      } catch (err) {
        // The reservation then stays counted.
        return { stopped, note: `${poolId} ledger write failed after the run: ${writeError(err)}` };
      }
      return { stopped };
    },
  };
}
