import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { runWorker } from "./acp.ts";
import { permit } from "./agents/permit.ts";
import { type CreditRun, openCreditRun, parseCredits, readCreditPools } from "./credit.ts";
import { DEFAULT_MAX_PER_POOL, type PoolRow, route } from "./router.ts";
import {
  cycleBounds,
  dropUsage,
  readConfig,
  readCycleSpend,
  readExhaustedAt,
  readOffered,
  recordExhausted,
  recordSpend,
  stateDir,
  USAGE_ROUTE_MS,
  usage,
  writeOffered,
} from "./state.ts";
import { appendTask, otherRunningLanes, type TaskLine } from "./tasks.ts";
import { agySiblingKey, candidates, DEFAULT_TIERS, parseTiers, pinned } from "./tiers.ts";
import {
  AGENT_IDS,
  type AgentAdapter,
  type AgentId,
  type Ask,
  agentOf,
  CREDIT_AGENTS,
  creditLogin,
  DEFAULT_ACCOUNT,
  type DelegateInput,
  type DelegateTask,
  homeEnv,
  instanceId,
  isCreditKey,
  keyId,
  LANE_KEYS,
  type Lane,
  type LaneKey,
  type LaunchSpec,
  type Offered,
  type Pool,
  parseCreditPool,
  parseInstance,
  type SessionHandle,
  type TaskResult,
  type UsageReading,
  type Window,
} from "./types.ts";
import { errorMessage, isExecutable, unreadable } from "./util.ts";

/** ACP's "Quota exceeded" error: the Claude and Codex adapters fail a turn that hit the plan's limit with it. */
const QUOTA_EXCEEDED = -32003;

export const MAX_DESCRIPTION_CHARS = 80;
const MAX_STDERR_LINES = 20;
const MAX_ERROR_CHARS = 2048;
const SLOT_POLL_MS = 2_000;
// Not the billing cycle: the user may raise the limit, so a stale marker costs at most a day.
const EXHAUSTED_MS = 24 * 3_600_000;
/** A reading with no vendor window (`billing: "unmetered"`, Cursor without a team read) never shows a spend limit it hit. */
const noVendorWindow = (r: UsageReading | undefined): boolean =>
  r?.source === "unmetered" || r?.source === "budget";

const held = new Map<string, number>(); // lane id → tasks of this process holding it, across concurrent calls
const wakers = new Set<() => void>();

function claim(laneId: string): void {
  held.set(laneId, (held.get(laneId) ?? 0) + 1);
}

function release(laneId: string): void {
  const n = (held.get(laneId) ?? 0) - 1;
  if (n > 0) held.set(laneId, n);
  else held.delete(laneId);
  const woken = [...wakers];
  wakers.clear();
  for (const wake of woken) wake();
}

/** Resolves on the next `release()`, after `SLOT_POLL_MS` (other processes release silently), or on abort. */
function slotFreed(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      wakers.delete(done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, SLOT_POLL_MS);
    wakers.add(done);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

let othersInFlight: Promise<string[]> | undefined;

/** One `otherRunningLanes()` read shared by every concurrent caller, since a release or poll wakes every waiter at once. */
function othersRunning(): Promise<string[]> {
  othersInFlight ??= otherRunningLanes().finally(() => {
    othersInFlight = undefined;
  });
  return othersInFlight;
}

interface DelegateContext {
  driver: AgentId | null;
  signal: AbortSignal;
  ask?: Ask;
}

export function formatFailureError(message: string, stderr?: string): string {
  const tail = (stderr ?? "").split(/\r?\n/).slice(-MAX_STDERR_LINES).join("\n");
  const text = tail ? `${message}\n${tail}` : message;
  if (text.length <= MAX_ERROR_CHARS) {
    return text;
  }
  const head = MAX_ERROR_CHARS / 2;
  return `${text.slice(0, head)}…${text.slice(text.length - (MAX_ERROR_CHARS - head - 1))}`;
}

function describeTask(task: DelegateTask): string {
  if (task.description !== undefined) {
    return task.description;
  }
  const first = task.prompt.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  return first.trim().slice(0, MAX_DESCRIPTION_CHARS);
}

const HandleSchema = z
  .object({
    agent: z.enum(AGENT_IDS),
    account: z.string().default(DEFAULT_ACCOUNT), // handles issued before accounts were named lack it
    key: z.enum(LANE_KEYS),
    model: z.string().min(1),
    effort: z.string().min(1),
    tier: z.int().min(1),
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
    costUsd: z.number().min(0).optional(),
    login: z.string().optional(), // handles issued before logins were recorded lack it
  })
  .refine((h) => agentOf(h.key) === h.agent && parseInstance(instanceId(h.agent, h.account)) !== undefined);

/** The per-install key that signs session handles (§10), created on first use. */
async function sessionKey(): Promise<Buffer> {
  const path = join(stateDir(), "secret");
  try {
    return await readKey(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // Exclusive create via link, so two processes starting at once agree on one key.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(tmp, randomBytes(32).toString("hex"), { mode: 0o600 });
  try {
    await link(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await unlink(tmp);
  }
  return readKey(path);
}

/** A key that is not 32 bytes (an emptied or edited file) would make handles forgeable, so it is refused. */
async function readKey(path: string): Promise<Buffer> {
  const key = Buffer.from((await readFile(path, "utf8")).trim(), "hex");
  if (key.length !== 32) {
    throw new Error(
      `${path} is not a 32-byte hex key; delete it to make a new one (earlier session handles stop working)`,
    );
  }
  return key;
}

const mac = (body: string, key: Buffer): Buffer => createHmac("sha256", key).update(body).digest();

/** `<base64url JSON>.<base64url HMAC-SHA256>`. */
export async function encodeSession(h: SessionHandle): Promise<string> {
  const { agent, account, key, model, effort, tier, sessionId, cwd, costUsd, login } = h;
  const body = Buffer.from(
    JSON.stringify({ agent, account, key, model, effort, tier, sessionId, cwd, costUsd, login }),
  ).toString("base64url");
  return `${body}.${mac(body, await sessionKey()).toString("base64url")}`;
}

/** The handle `encodeSession` made with this install's key, or undefined when `session` is anything else. */
export async function decodeSession(session: string): Promise<SessionHandle | undefined> {
  const [body, signature, ...rest] = session.split(".");
  if (body === undefined || signature === undefined || rest.length > 0) {
    return undefined;
  }
  const given = Buffer.from(signature, "base64url");
  const expected = mac(body, await sessionKey());
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return undefined;
  }
  const parsed = HandleSchema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  return parsed.success ? parsed.data : undefined;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Throws a tool error naming the task index; returns each task's decoded session handle. */
async function validateInput(
  input: DelegateInput,
  adapters: Partial<Record<AgentId, AgentAdapter>>,
  tierCount: number,
): Promise<(SessionHandle | undefined)[]> {
  const handles: (SessionHandle | undefined)[] = [];
  for (const [i, task] of input.tasks.entries()) {
    const fail: (reason: string) => never = (reason) => {
      throw new Error(`tasks[${i}]: ${reason}`);
    };
    if (task.prompt.trim().length === 0) {
      fail("prompt must be non-empty");
    }
    if (!isAbsolute(task.cwd)) {
      fail(`cwd must be an absolute path: ${task.cwd}`);
    }
    if (!(await isDirectory(task.cwd))) {
      fail(`cwd is not an existing directory: ${task.cwd}`);
    }
    if (task.tier > tierCount) {
      fail(`tier must be an integer from 1 to ${tierCount}`);
    }
    if (task.description !== undefined && /[\r\n]/.test(task.description)) {
      fail("description must be a single line");
    }
    for (const agent of task.agents ?? []) {
      if (!adapters[agent]) {
        fail(`unknown agent: ${agent}`);
      }
    }
    if (task.session === undefined) {
      handles.push(undefined);
    } else {
      if (task.model !== undefined) {
        fail("a resumed task runs its session's model; drop model");
      }
      const handle = await decodeSession(task.session);
      if (!handle || !adapters[handle.agent]) {
        fail("session is not a handle from an earlier result");
      }
      // By session id, not handle text: a resumed result returns a new handle for the same session.
      const first = handles.findIndex((h) => h?.agent === handle.agent && h.sessionId === handle.sessionId);
      if (first !== -1) {
        fail(`session already resumed by tasks[${first}]`);
      }
      if (resolve(handle.cwd) !== resolve(task.cwd)) {
        fail(`a resumed task runs in its session's cwd ${handle.cwd}`);
      }
      if (task.tier > handle.tier) {
        fail(`session ran tier ${handle.tier}; tier ${task.tier} needs a new session`);
      }
      handles.push(handle);
    }
  }
  return handles;
}

const provenance = (lane: Lane): Pick<TaskResult, "provider" | "account" | "lane"> => ({
  provider: lane.agent,
  account: lane.account,
  lane: lane.id,
});

/** A result with no reply. */
function ended(
  description: string,
  notes: string[],
  status: "failed" | "cancelled" | "no_quota",
  error: string,
  lane?: Lane,
): TaskResult {
  return { description, status, ...(lane ? provenance(lane) : {}), reply: "", notes, error };
}

function noLane(task: DelegateTask, pools: PoolRow[]): string {
  const summary = pools
    .map((p) => `${p.id} ${p.status}${p.pace === null ? "" : ` (pace ${p.pace.toFixed(2)})`}`)
    .join("; ");
  return `no lane for ${task.model ?? `tier ${task.tier}`}; pools: ${summary || "none"}`;
}

/** A lane's read unit: its credit key, else its instance. */
const readOf = (lane: Lane): string =>
  isCreditKey(lane.key) ? lane.key : instanceId(lane.agent, lane.account);

/**
 * Each reading of `ordered` (one agent's instances), with an error when another instance reads the same login email:
 * routing both would count one quota twice. Labeled instances are compared first, in order, so a later labeled twin
 * is refused and `@default` on a labeled login folds into it, marking it the `driver`.
 */
export function sameLogins(ordered: [string, UsageReading][]): [string, UsageReading][] {
  const first = new Map<string, string>(); // email → first instance id
  const marked = new Map<string, UsageReading>();
  const isDefault = (id: string) => parseInstance(id)?.account === DEFAULT_ACCOUNT;
  for (const [id, r] of [
    ...ordered.filter(([id]) => !isDefault(id)),
    ...ordered.filter(([id]) => isDefault(id)),
  ]) {
    if (!r.email || r.error) continue;
    const prior = first.get(r.email);
    if (prior === undefined) first.set(r.email, id);
    else if (isDefault(id)) {
      marked.set(id, {
        ...r,
        error: `same login as ${prior} (${r.email}); routes as ${prior}`,
        routesAs: prior,
      });
      marked.set(prior, { ...(ordered.find(([o]) => o === prior)?.[1] as UsageReading), driver: true });
    } else
      marked.set(id, {
        ...r,
        error: `same login as ${prior} (${r.email}): routing both would count one quota twice. Sign ${id} in to a different account: schmear init`,
      });
  }
  return ordered.map(([id, r]) => [id, marked.get(id) ?? r]);
}

/** Each reading's login email by instance id, when it has one and no error: what `creditLogin` matches an owner against. */
export const loginEmails = (readings: Map<string, UsageReading>): Map<string, string> =>
  new Map([...readings].flatMap(([id, r]) => (r.email && !r.error ? [[id, r.email] as const] : [])));

/**
 * The usage cache key of a subscription instance. The cache is shared across processes, and `@default` reads whatever
 * login the agent's home env var points at, so a set one is part of its key.
 */
export function usageKey(instance: string, adapter: AgentAdapter | undefined): string {
  const env = adapter?.home?.env;
  const dir = parseInstance(instance)?.account === DEFAULT_ACCOUNT && env ? process.env[env] : undefined;
  return dir ? `${instance}~${createHash("sha256").update(dir).digest("hex").slice(0, 8)}` : instance;
}

/**
 * The instance that carries the reserve and wins the tie-break: the labeled instance of `driver` signed in to the
 * ambient login (`@default`'s email), else `@default` itself.
 */
export function sessionHolder(driver: AgentId | null, readings: Map<string, UsageReading>): string | null {
  if (driver === null) return null;
  const ambient = instanceId(driver, DEFAULT_ACCOUNT);
  const email = readings.get(ambient)?.email;
  if (!email) return ambient;
  for (const [id, r] of readings) {
    const i = parseInstance(id);
    if (i?.agent === driver && i.account !== DEFAULT_ACCOUNT && r.email === email && !r.error) return id;
  }
  return ambient;
}

/** Config, the tier list, the offered lists, readers of usage, and `route()` bound to them (§10 steps 1–3). Reads no usage. */
export async function loadRouting(adapters: Partial<Record<AgentId, AgentAdapter>>) {
  const config = await readConfig();
  const tiers = parseTiers(config.tiers ?? DEFAULT_TIERS);
  // Per adapter: its default account, then its added ones in config order.
  const configured = Object.keys(config.agents).flatMap((id) => {
    const instance = parseInstance(id);
    return instance && config.agents[id]?.consent ? [{ id, ...instance }] : [];
  });
  const binOf = (instance: string): string => config.agents[instance]?.path as string;
  const consented = (Object.keys(adapters) as AgentId[]).flatMap((agent) =>
    configured
      .filter((i) => i.agent === agent)
      .sort((a, b) => Number(a.account !== DEFAULT_ACCOUNT) - Number(b.account !== DEFAULT_ACCOUNT)),
  );
  // init keeps a CLI's entry when it cannot find it (§14), so a stored path may be gone: that login neither routes
  // nor hosts a credit pool, and is never read.
  const found = await Promise.all(consented.map((i) => isExecutable(binOf(i.id))));
  const instances = consented.filter((_, n) => found[n]);
  const routable = instances.map((i) => i.id);
  const envOf = (instance: string): Record<string, string> => {
    const { agent, account } = parseInstance(instance) as { agent: AgentId; account: string };
    if (account === DEFAULT_ACCOUNT) return {};
    return homeEnv(
      (adapters[agent] as AgentAdapter).home as NonNullable<AgentAdapter["home"]>,
      config.agents[instance]?.home as string,
    );
  };
  const readings = new Map<string, UsageReading>(
    consented
      .filter((_, n) => !found[n])
      .map(({ id, agent, account }) => [
        id,
        {
          ...unreadable(agent, `${agent} not found at ${binOf(id)}; reinstall it or run schmear init`),
          account,
          pools: [],
        },
      ]),
  );
  const offered: Offered = {};
  const { pools: creditPools, invalid } = parseCredits(config.credits, routable);
  const creditReads = new Map<string, UsageReading>(invalid); // credit readings by pool id, as read
  const credits = new Map<string, UsageReading>(); // the same, with the login each runs under
  const ownerOf = (id: string): string | undefined =>
    creditLogin(id, routable, loginEmails(readings), creditPools.get(id)?.email);
  /** Sets each credit reading's login and owner; warns when its owner email is on no read login of its agent (§13). */
  const placeCredits = (): void => {
    const emails = loginEmails(readings);
    for (const [id, r] of creditReads) {
      const login = ownerOf(id);
      const email = creditPools.get(id)?.email;
      const agent = parseCreditPool(id)?.agent;
      const owned = email !== undefined && login !== undefined && emails.get(login) === email;
      // Only when every login of the agent reports an email (errored ones too) and none is the owner's.
      const known = routable
        .filter((i) => parseInstance(i)?.agent === agent)
        .map((i) => readings.get(i)?.email);
      const lost =
        email !== undefined && login !== undefined && known.every(Boolean) && !known.includes(email);
      credits.set(id, {
        ...r,
        ...(login === undefined ? {} : { login }),
        ...(owned ? { owner: login } : {}),
        ...(lost
          ? {
              warnings: [
                ...r.warnings,
                `owner ${email} is not signed in to any profile; runs under ${login}`,
              ],
            }
          : {}),
      });
    }
  };
  placeCredits();
  const fresh = new Map<string, UsageReading>(); // subscription readings as read, before sameLogins
  /** Reads an instance's subscription (the reading and its pools carry the account, and pool ids gain `@account`) or a credit key's pool balances. */
  const read = async (instance: string, maxAgeMs: number): Promise<void> => {
    if (isCreditKey(instance)) {
      for (const [id, reading] of await readCreditPools(CREDIT_AGENTS[instance], creditPools, maxAgeMs))
        creditReads.set(id, reading);
      placeCredits();
      return;
    }
    if (!routable.includes(instance)) return;
    const { agent, account } = parseInstance(instance) as { agent: AgentId; account: string };
    const adapter = adapters[agent] as AgentAdapter;
    const readAccount = async (): Promise<UsageReading> => {
      const entry = config.agents[instance];
      const now = Date.now();
      if (entry?.budgetUsd !== undefined && !adapter.reportsCost) {
        const error = `budgetUsd cannot be enforced: ${agent} tasks report no cost; remove budgetUsd from ${instance}`;
        return { ...unreadable(agent, error), account, pools: [] };
      }
      const applyBudget = async (basePools: Pool[]): Promise<Pool[]> => {
        if (entry?.budgetUsd === undefined) return basePools;
        const cycle = cycleBounds(now, entry.resetDay ?? 1);
        const tracked = await readCycleSpend(instance, cycle.start);
        const spentMonth = (entry.spentUsd ?? 0) + tracked;
        const left = Math.max(0, entry.budgetUsd - spentMonth);
        const remaining = Math.max(0, Math.min(1, left / entry.budgetUsd));
        const budget: Window = {
          kind: "period",
          remaining,
          resetsAt: cycle.end,
          periodHours: cycle.periodHours,
        };
        const usd = { left, granted: entry.budgetUsd, spentMonth, estimated: true as const };
        // A synthetic unmetered pool's window is a placeholder; a vendor's windows still bind under the budget.
        return basePools.map((p) =>
          entry.billing === "unmetered"
            ? { ...p, windows: [budget], usd, unmetered: true }
            : { ...p, windows: [...p.windows, budget], usd: p.usd ?? usd, unmetered: true },
        );
      };
      /** Holds a reading with no vendor window at 0 for 24 h after a spend-limit marker. */
      const applyExhausted = async (r: UsageReading): Promise<UsageReading> => {
        const at = await readExhaustedAt(instance);
        if (at === undefined || now - at >= EXHAUSTED_MS || !noVendorWindow(r)) return r;
        const until = at + EXHAUSTED_MS;
        const held: Window = { kind: "period", remaining: 0, resetsAt: until, periodHours: 24 };
        return {
          ...r,
          pools: r.pools.map((p) => ({ ...p, windows: [...p.windows, held] })),
          warnings: [
            ...r.warnings,
            `${instance} reported its spend limit at ${new Date(at).toISOString()}; schmear tries it again after ${new Date(until).toISOString()}`,
          ],
        };
      };
      if (entry?.billing === "unmetered") {
        const keys = LANE_KEYS.filter((k) => !isCreditKey(k) && agentOf(k) === agent);
        const windows: Window[] = [{ kind: "period", remaining: 1, resetsAt: null, periodHours: 168 }];
        const basePools: Pool[] = keys.map((key) => ({
          id: keyId(key, account),
          agent,
          account,
          keys: [key],
          windows,
          unmetered: true,
        }));
        return applyExhausted({
          agent,
          account,
          fetchedAt: now,
          pools: await applyBudget(basePools),
          warnings: [],
          source: entry.budgetUsd !== undefined ? "budget" : "unmetered",
        });
      }
      const raw = await adapter.readUsage(binOf(instance), envOf(instance));
      const reading =
        raw.spends === undefined
          ? raw
          : entry?.allowSpend === true
            ? { ...raw, warnings: [...raw.warnings, raw.spends] }
            : { ...raw, error: raw.spends };
      const basePools = reading.pools.map((p) => ({ ...p, id: keyId(p.id, account), account }));
      if (reading.error !== undefined) return { ...reading, account, pools: basePools };
      return applyExhausted({ ...reading, account, pools: await applyBudget(basePools) });
    };
    // An unreadable spend ledger skips the account: its budget and spend-limit marker are unknown.
    const readOrSkip = (): Promise<UsageReading> =>
      readAccount().catch((err) => ({ ...unreadable(agent, errorMessage(err)), account, pools: [] }));
    fresh.set(instance, await usage(usageKey(instance, adapter), readOrSkip, maxAgeMs));
    const ordered = instances.flatMap(({ id }) => {
      const r = fresh.get(id);
      return parseInstance(id)?.agent === agent && r ? [[id, r] as [string, UsageReading]] : [];
    });
    for (const [id, r] of sameLogins(ordered)) readings.set(id, r);
    placeCredits();
  };
  const reads = [
    ...routable,
    ...new Set(
      [...creditPools.keys()].map(
        (id) => (parseCreditPool(id) as NonNullable<ReturnType<typeof parseCreditPool>>).key,
      ),
    ),
  ];
  // A credit pool runs as its owner, or another login of its agent (§13); only loaded pools route, so one exists.
  const loginOf = (lane: Lane): string =>
    isCreditKey(lane.key)
      ? (ownerOf(keyId(lane.key, lane.account)) as string)
      : instanceId(lane.agent, lane.account);
  // Every key, not only the tier list's, so a pinned model outside the list is found.
  const keysOf = (agent: AgentId): LaneKey[] =>
    LANE_KEYS.filter((key) => !isCreditKey(key) && agentOf(key) === agent);
  const keyIds = [
    ...instances.flatMap(({ agent, account }) => keysOf(agent).map((key) => keyId(key, account))),
    ...creditPools.keys(),
  ];
  await Promise.all(
    keyIds.map(async (kid) => {
      const models = await readOffered(kid);
      if (models) {
        offered[kid] = models;
      }
    }),
  );

  // A credit pool's lanes are its own key's, under the pool name; no subscription login gets a credit lane.
  const lanes = ({ tier, agents, model }: Pick<DelegateTask, "tier" | "agents" | "model">): Lane[] => {
    const pin = model?.split("@");
    const of = (account: string, keys: readonly LaneKey[]): Lane[] =>
      pin
        ? pinned(tier, pin[0] as string, pin[1] as string, tiers, offered, account, keys)
        : candidates(tier, tiers, offered, account);
    return [
      ...instances
        .filter(({ agent }) => !agents || agents.includes(agent))
        .flatMap(({ agent, account }) =>
          of(account, keysOf(agent)).filter((l) => l.agent === agent && !isCreditKey(l.key)),
        ),
      ...[...creditPools.keys()].flatMap((id) => {
        const { key, agent, name } = parseCreditPool(id) as NonNullable<ReturnType<typeof parseCreditPool>>;
        return agents && !agents.includes(agent) ? [] : of(name, [key]).filter((l) => l.key === key);
      }),
    ];
  };
  const holderOf = (driver: AgentId | null) => sessionHolder(driver, readings);
  const routeTasks = (driver: AgentId | null, exclude: Set<string>, tasks: Lane[][], running: string[]) =>
    route({
      now: Date.now(),
      holder: holderOf(driver),
      readings: [...routable.flatMap((id) => readings.get(id) ?? []), ...credits.values()],
      config,
      exclude,
      running,
      tasks,
    });
  return {
    config,
    tiers,
    offered,
    creditPools,
    routable,
    reads,
    readings,
    credits,
    binOf,
    envOf,
    loginOf,
    read,
    lanes,
    holderOf,
    routeTasks,
  };
}

export async function delegate(
  input: DelegateInput,
  ctx: DelegateContext,
  adapters: Partial<Record<AgentId, AgentAdapter>>,
): Promise<TaskResult[]> {
  const {
    config,
    tiers,
    offered,
    creditPools,
    routable,
    readings,
    credits,
    binOf,
    envOf,
    loginOf,
    read,
    lanes,
    routeTasks,
  } = await loadRouting(adapters);
  const handles = await validateInput(input, adapters, tiers.length);

  const exclude = new Set<string>();
  // A handle resumes its own lane whatever the list says now, so excluding it ends in no_quota, not a new session.
  const lanesFor = (i: number): Lane[] => {
    const h = handles[i];
    const task = input.tasks[i] as DelegateTask;
    return h
      ? [
          {
            id: `${keyId(h.key, h.account)}:${h.model}`,
            agent: h.agent,
            account: h.account,
            key: h.key,
            tier: h.tier,
            model: h.model,
            effort: h.effort,
          },
        ]
      : lanes(task);
  };
  // A pool with an owner email runs as the login that reads it, so its agent's logins are read too.
  const readsOfLane = (lane: Lane): string[] =>
    isCreditKey(lane.key) && creditPools.get(keyId(lane.key, lane.account))?.email !== undefined
      ? [lane.key, ...routable.filter((id) => parseInstance(id)?.agent === lane.agent)]
      : [readOf(lane)];
  const readsOf = (indices: number[]): Set<string> =>
    new Set(indices.flatMap((i) => lanesFor(i).flatMap(readsOfLane)));
  const notesOf = input.tasks.map((): string[] => []);
  const logReadNoted = new Set<number>();
  /** Routes the tasks at `indices` counting every running lane, and claims each assigned lane with no `await` between the two (§10 step 3). */
  const routeAndClaim = async (indices: number[]) => {
    let others: string[] = [];
    try {
      others = await othersRunning();
    } catch (err) {
      for (const i of indices) {
        if (logReadNoted.has(i)) continue;
        logReadNoted.add(i);
        notesOf[i]?.push(`task log read failed: ${errorMessage(err)}`);
      }
    }
    const mine = [...held].flatMap(([id, n]) => Array<string>(n).fill(id));
    const routed = routeTasks(ctx.driver, exclude, indices.map(lanesFor), [...mine, ...others]);
    for (const lane of routed.assignments) {
      if (typeof lane === "object" && lane) claim(lane.id);
    }
    return routed;
  };
  const cap = config.maxPerPool ?? DEFAULT_MAX_PER_POOL;

  await Promise.all([...readsOf(input.tasks.map((_, i) => i))].map((id) => read(id, USAGE_ROUTE_MS)));
  // Resumed tasks route alone (§10 step 4), so they are not part of the batch split.
  const freshAt = input.tasks.flatMap((_, i) => (handles[i] ? [] : [i]));
  const first = await routeAndClaim(freshAt);

  const runTask = async (
    task: DelegateTask,
    index: number,
    description: string,
    notes: string[],
    onRun: (lane: Lane) => Promise<void>,
  ): Promise<TaskResult> => {
    const handle = handles[index];
    // A Lane here is this task's one claim.
    let lane: Lane | "wait" | null = first.assignments[freshAt.indexOf(index)] ?? null;
    let pools: PoolRow[] = first.pools;
    let unoffered: string | undefined; // the last notOffered message, which lists what the option offers
    const reroute = async () => {
      if (typeof lane === "object" && lane) release(lane.id);
      const routed = await routeAndClaim([index]);
      lane = routed.assignments[0] ?? null;
      pools = routed.pools;
    };
    /** Excludes a lane id or key, rereads `reread`'s usage, reroutes and notes it; `ran` names the lane rerouted to. */
    const next = async (excluded: string, note: string, opts: { reread?: string; ran?: boolean } = {}) => {
      exclude.add(excluded);
      if (opts.reread) await read(opts.reread, 0);
      await reroute();
      notes.push(opts.ran && typeof lane === "object" && lane ? `${note}; ran ${lane.id}` : note);
    };
    const quota = (from: Lane, excluded = from.id) =>
      next(excluded, `rerouted from ${from.id}: quota`, { reread: readOf(from) });

    try {
      if (task.model !== undefined && lanesFor(index).length === 0) {
        const seen = Object.entries(offered).flatMap(([kid, models]) => {
          const agent = agentOf(kid.slice(0, kid.lastIndexOf("@")) as LaneKey);
          return !task.agents || task.agents.includes(agent) ? (models ?? []) : [];
        });
        const list = [...new Set(seen)].sort().join(", ") || "none yet";
        const error = `no consented account offers ${task.model.split("@")[0]}; models seen: ${list}`;
        return ended(description, notes, "failed", error);
      }
      if (handle) {
        await reroute();
      }
      let waitedFrom: number | undefined;
      for (;;) {
        if (lane === "wait") {
          waitedFrom ??= Date.now();
          await slotFreed(ctx.signal);
          if (ctx.signal.aborted) {
            return ended(description, notes, "cancelled", "cancelled while waiting for a free slot");
          }
          await Promise.all([...readsOf([index])].map((id) => read(id, USAGE_ROUTE_MS)));
          await reroute();
          continue;
        }
        if (waitedFrom !== undefined) {
          notes.push(
            `waited ${Math.round((Date.now() - waitedFrom) / 1000)} s for a free slot (maxPerPool ${cap})`,
          );
          waitedFrom = undefined;
        }
        if (!lane) {
          const error = noLane(task, pools);
          return ended(description, notes, "no_quota", unoffered ? `${error}; ${unoffered}` : error);
        }
        const current: Lane = lane;
        const agentId = current.agent;
        const instance = loginOf(current);
        const currentKey = keyId(current.key, current.account);
        const adapter = adapters[agentId] as AgentAdapter;
        // A session lives in its login's home, so another login cannot find it.
        if (handle?.login !== undefined && handle.login !== instance) {
          const error = `session ran under ${handle.login}; ${currentKey} now runs under ${instance}, which cannot resume it. Start a new session.`;
          return ended(description, notes, "failed", error, current);
        }

        let spec: LaunchSpec;
        try {
          spec = await adapter.launch(current, task.cwd, binOf(instance), envOf(instance));
        } catch (err) {
          return ended(description, notes, "failed", formatFailureError(errorMessage(err)), current);
        }

        let credit: CreditRun | undefined;
        if (isCreditKey(current.key)) {
          const pool = creditPools.get(currentKey);
          if (!pool) {
            await next(currentKey, `${currentKey} credit pool not configured`);
            continue;
          }
          const granted = credits.get(currentKey)?.pools[0]?.usd?.granted ?? 0;
          const open = await openCreditRun(currentKey, pool, granted, spec, ctx.signal);
          if (open === "quota") {
            await quota(current);
            continue;
          }
          if ("cancelled" in open) {
            return ended(description, notes, "cancelled", open.cancelled, current);
          }
          if ("note" in open) {
            await next(currentKey, open.note);
            continue;
          }
          credit = open;
          spec = open.spec;
        }

        const who = `${agentId} worker on '${description}'`;
        let overage = false;
        let declinedNotes = 0;
        let declinedOverflowIdx = -1;
        let declinedOverflow = 0;
        const notePermit = (text: string) => {
          if (!text.startsWith("permission declined (driver cannot prompt):")) {
            notes.push(text);
            return;
          }
          if (declinedNotes < 5) {
            declinedNotes += 1;
            notes.push(text);
            return;
          }
          declinedOverflow += 1;
          const summary = `permission declined (driver cannot prompt): +${declinedOverflow} more`;
          if (declinedOverflowIdx === -1) {
            declinedOverflowIdx = notes.length;
            notes.push(summary);
          } else {
            notes[declinedOverflowIdx] = summary;
          }
        };
        await onRun(current);
        const run = await runWorker(spec, task.cwd, task.prompt, {
          agent: agentId,
          ...(handle ? { resume: handle.sessionId } : {}),
          signal: ctx.signal,
          permit: (req, turn) => permit(req, turn, { who, ask: ctx.ask, note: notePermit }),
          onRateLimit: (rateLimit, cancel) => {
            if (
              adapter.quotaRateLimit?.(
                rateLimit,
                config.agents[instanceId(agentId, current.account)]?.allowSpend === true,
              )
            ) {
              overage = true;
              cancel();
            }
          },
        });

        const costUsd =
          run.costUsd === undefined ? undefined : Math.max(0, run.costUsd - (handle?.costUsd ?? 0));
        let poolStopped = false;
        if (credit) {
          const settled = await credit.settle(run, costUsd);
          poolStopped = settled.stopped;
          if (settled.note) notes.push(settled.note);
        } else if (
          costUsd !== undefined &&
          costUsd > 0 &&
          config.agents[instanceId(agentId, current.account)]?.budgetUsd !== undefined
        ) {
          const inst = instanceId(agentId, current.account);
          try {
            await recordSpend(inst, costUsd);
            await dropUsage(usageKey(inst, adapters[agentId]));
          } catch (err) {
            notes.push(`${inst} spend ledger write failed: ${errorMessage(err)}`);
          }
        }

        if (run.offered) {
          const sibling = agySiblingKey(current.key);
          const keysToWrite = sibling ? [currentKey, keyId(sibling, current.account)] : [currentKey];
          for (const kid of keysToWrite) {
            offered[kid] = run.offered;
            try {
              await writeOffered(kid, run.offered);
            } catch (err) {
              notes.push(`${kid} offered list write failed: ${errorMessage(err)}`);
            }
          }
        }

        if (!ctx.signal.aborted) {
          const failure = run.failure;
          if (failure?.notOffered) {
            const { notOffered } = failure;
            unoffered = failure.message;
            const at = notOffered.effort === undefined ? "" : ` at ${notOffered.effort}`;
            await next(current.id, `${notOffered.model}${at} not offered by ${agentId}`, { ran: true });
            continue;
          }
          // The worker's auth belongs to the account, so every lane of the key would bill it; usage is unchanged.
          if (failure?.auth !== undefined) {
            await next(currentKey, `rerouted from ${current.id}: would bill ${failure.auth}`);
            continue;
          }
          if (
            overage ||
            poolStopped ||
            (failure && (failure.code === QUOTA_EXCEEDED || adapter.classifyFailure(failure) === "quota"))
          ) {
            const inst = readOf(current);
            if (noVendorWindow(readings.get(inst))) {
              try {
                await recordExhausted(inst);
              } catch (err) {
                notes.push(`${inst} spend-limit marker write failed: ${errorMessage(err)}`);
              }
            }
            // The key is dead for every model, even if the "exhausted" ledger line failed to write.
            await quota(current, poolStopped ? currentKey : current.id);
            continue;
          }
        }

        const result: TaskResult = {
          description,
          status: "done",
          ...provenance(current),
          ...(run.model !== undefined ? { model: run.model } : {}),
          ...(run.effort !== undefined ? { effort: run.effort } : {}),
          ...(run.sessionId
            ? {
                session: await encodeSession({
                  agent: agentId,
                  account: current.account,
                  key: current.key,
                  model: current.model,
                  effort: current.effort,
                  tier: current.tier,
                  sessionId: run.sessionId,
                  cwd: task.cwd,
                  login: instance,
                  ...(run.costUsd !== undefined ? { costUsd: run.costUsd } : {}),
                }),
              }
            : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          reply: run.reply,
          notes,
        };
        if (ctx.signal.aborted) {
          result.status = "cancelled";
        } else if (run.failure) {
          result.status = "failed";
          result.error = formatFailureError(run.failure.message, run.failure.stderr);
        } else if (run.stopReason !== "end_turn") {
          result.status = "failed";
          notes.push(`worker stopped: ${run.stopReason}`);
        } else if (run.reply.trim().length === 0) {
          result.status = "failed";
          result.error = "worker ended turn with an empty reply";
        }
        return result;
      }
    } finally {
      if (typeof lane === "object" && lane) release(lane.id);
    }
  };

  // A throw fails its own task only, so the batch's other workers still return.
  const results = await Promise.all(
    input.tasks.map(async (task, index): Promise<TaskResult> => {
      const description = describeTask(task);
      const notes = notesOf[index] as string[];
      const id = randomUUID();
      let ran: Lane | undefined;
      const log = async (status: TaskLine["status"], costUsd?: number): Promise<void> => {
        try {
          await appendTask({
            at: Date.now(),
            id,
            pid: process.pid,
            driver: ctx.driver,
            description,
            tier: task.tier,
            cwd: task.cwd,
            lane: ran?.id ?? null,
            ...(ran ? { effort: ran.effort } : {}),
            status,
            ...(costUsd !== undefined ? { costUsd } : {}),
          });
        } catch (err) {
          notes.push(`task log write failed: ${errorMessage(err)}`);
        }
      };
      let result: TaskResult;
      try {
        result = await runTask(task, index, description, notes, async (lane) => {
          ran = lane;
          await log("running");
        });
      } catch (err) {
        result = ended(description, notes, "failed", formatFailureError(errorMessage(err)));
      }
      await log(result.status, result.costUsd);
      return result;
    }),
  );
  return results;
}
