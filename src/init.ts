import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { workerEnv } from "./acp.ts";
import { cursorConfigDir } from "./agents/cursor.ts";
import { grokHome } from "./agents/grok.ts";
import { opencodeConfigDir } from "./agents/opencode.ts";
import {
  type ConsoleOrg,
  listOrgs,
  readCredits,
  readSessionEntries,
  readSessions,
  removeSession,
  SessionExpired,
  type SessionVendor,
  sessionProblem,
  type VendorBalance,
  writeSession,
} from "./console.ts";
import { appendLedger, clearKeyError, readLedger, readPoolKey, replay } from "./credit.ts";
import { loadRouting } from "./delegate.ts";
import { type Credit, type GoogleAccount, googleAccounts, nonUsd } from "./google.ts";
import { HOST_CONFIGS, HOSTS, tilde } from "./hosts.ts";
import {
  checkKey,
  deleteKey,
  KEY_SHAPE,
  type KeyVendor,
  keyService,
  ownKey,
  readCommand,
  storedKey,
  storeKey,
  storeName,
} from "./keystore.ts";
import { isOutStatus } from "./router.ts";
import { configPath, dataDir, dropUsage, readConfig, stateDir, USAGE_SHOW_MS, writeAtomic } from "./state.ts";
import {
  type AgentAdapter,
  type AgentId,
  type Config,
  type CreditKey,
  type CreditPoolConfig,
  creditLogin,
  DEFAULT_ACCOUNT,
  homeEnv,
  instanceId,
  keyId,
  parseCreditPool,
  parseInstance,
  type UsageReading,
} from "./types.ts";
import { type InitIO, paint } from "./ui.ts";
import {
  errorMessage,
  execFileAsync,
  findExecutableOnPath,
  isExecutable,
  isRecord,
  PACKAGE_VERSION,
  SYS,
  type Sys,
} from "./util.ts";
import {
  apiOnlyAccounts,
  creditsOf,
  expiringUsd,
  formatDate,
  formatUsd,
  NAMES,
  type QuotaAccount,
  type QuotaAgent,
  type QuotaRows,
  quotaAccount,
  renderQuotas,
} from "./view.ts";

const TIMEOUT_S = 86_400;
const HOST_CMD_TIMEOUT_MS = 30_000;

// Global skill folders, as the `skills` CLI (github.com/vercel-labs/skills, docs/agents.md) installs them.
const SKILL_DIRS: Record<AgentId, () => string> = {
  claude: () => join(homedir(), ".claude", "skills"),
  codex: () => join(homedir(), ".agents", "skills"),
  grok: () => join(grokHome(), "skills"),
  agy: () => join(homedir(), ".gemini", "config", "skills"),
  opencode: () => join(opencodeConfigDir(), "skills"),
  cursor: () => join(cursorConfigDir(), "skills"),
};
const SKILL = new URL("../skills/schmear/SKILL.md", import.meta.url);

// User-level subagent definitions; the packaged `subagents/<id><ext>` is each one's source.
const AGENT_FILES: Record<AgentId, () => string> = {
  claude: () => join(homedir(), ".claude", "agents", "schmear.md"),
  codex: () => join(dirname(HOST_CONFIGS.codex()), "agents", "schmear.toml"),
  grok: () => join(grokHome(), "agents", "schmear.md"),
  agy: () => join(homedir(), ".gemini", "config", "agents", "schmear.md"),
  opencode: () => join(opencodeConfigDir(), "agents", "schmear.md"),
  cursor: () => join(cursorConfigDir(), "agents", "schmear.md"),
};

/** A host's subagent definition; Antigravity's names the server command itself, so it carries `entry`. */
async function subagentText(id: AgentId, entry: ServerCommand): Promise<string> {
  const text = await readFile(
    new URL(`../subagents/${id}${extname(AGENT_FILES[id]())}`, import.meta.url),
    "utf8",
  );
  return text
    .replace("{{command}}", JSON.stringify(entry.command))
    .replace("{{args}}", JSON.stringify(entry.args));
}

// Where a subscription's browser sign-in is already open, so the user can switch accounts before linking.
const SITES: Record<AgentId, string> = {
  claude: "at claude.ai",
  codex: "at chatgpt.com",
  grok: "at grok.com",
  agy: "in your Google account",
  opencode: "at opencode.ai",
  cursor: "at cursor.com",
};

const CLI_NAMES: Partial<Record<AgentId, string>> = {
  cursor: "cursor-agent",
};

type Found = Awaited<ReturnType<AgentAdapter["find"]>>;

/** `claude@work  work@x.com · Max 5x`: the instance id, then what the login itself reports. */
function subscriptionLabel(id: string, found?: Found): string {
  if (!found) return id;
  if ("error" in found) return `${id}  not signed in`;
  const who = [found.email, found.plan && planName(found.plan)].filter(Boolean).join(" · ");
  return who ? `${id}  ${who}` : id;
}

type Outcome = "added" | "updated" | "unchanged";

interface ServerCommand {
  command: string;
  args: string[];
}

/** Keeps an executable custom wrapper file (different basename than the PATH CLI), while still refreshing relocated/upgraded standard binaries. */
async function resolvedPath(storedPath: string | undefined, detectedBin: string): Promise<string> {
  if (
    storedPath &&
    basename(storedPath) !== basename(detectedBin) &&
    (await isExecutable(storedPath)) &&
    (await stat(storedPath).then(
      (s) => s.isFile(),
      () => false,
    ))
  ) {
    return storedPath;
  }
  return detectedBin;
}

/** `init [--yes]` (§3.1, §12): detect, pick subscriptions, write config, read usage once, register in each host, check. */
export async function init(
  opts: { yes: boolean; cliPath: string },
  io: InitIO,
  adapters: Record<AgentId, AgentAdapter>,
  installAdapters: () => Promise<void>,
  fetchFn: typeof fetch = fetch,
  sys: Sys = SYS,
): Promise<void> {
  if (opts.cliPath.includes("/_npx/")) {
    throw new Error(
      `refusing to register ${opts.cliPath}: it is in npx's cache, which npm may delete. Install with \`npm i -g schmear\` and run \`schmear init\`.`,
    );
  }
  const entry: ServerCommand = {
    command: await onPathIfSame("node", process.execPath),
    args: [await onPathIfSame("schmear", opts.cliPath), "serve"],
  };
  const ids = Object.keys(adapters) as AgentId[];
  io.start(
    `schmear ${PACKAGE_VERSION}`,
    "route subtasks to the subscription that would waste the most quota",
  );

  const prior = await readConfig();
  const defaultId = (agent: AgentId) => instanceId(agent, DEFAULT_ACCOUNT);
  // Added subscriptions follow the default ones; one whose agent was not detected stays as stored.
  const accounts = Object.entries(prior.agents).flatMap(([id, entry]) => {
    const instance = parseInstance(id);
    return instance && instance.account !== DEFAULT_ACCOUNT ? [{ id, entry, ...instance }] : [];
  });
  const { detected, accountFound, accountPaths } = await io.task(
    "Looking for agent CLIs",
    async (update) => {
      let checked = 0;
      const detected = await Promise.all(
        ids.map(async (id) => {
          const pathBin = await findExecutableOnPath(CLI_NAMES[id] ?? id);
          const bin = pathBin ? await resolvedPath(prior.agents[defaultId(id)]?.path, pathBin) : undefined;
          const found = bin ? await adapters[id].find(bin) : undefined;
          update(`Looking for agent CLIs (${++checked}/${ids.length})`);
          return { id, bin, pathBin, found };
        }),
      );
      const ok = (agent: AgentId) => {
        const found = detected.find((d) => d.id === agent)?.found;
        return found !== undefined && !("error" in found);
      };
      const accountProbes = await Promise.all(
        accounts
          .filter((a) => ok(a.agent))
          .map(async (a) => {
            const pathBin = detected.find((d) => d.id === a.agent)?.pathBin as string;
            const bin = await resolvedPath(a.entry.path, pathBin);
            const env = homeEnv(
              adapters[a.agent].home as NonNullable<AgentAdapter["home"]>,
              a.entry.home as string,
            );
            return { id: a.id, bin, found: await adapters[a.agent].find(bin, env) };
          }),
      );
      const accountFound = new Map(accountProbes.map((p) => [p.id, p.found] as const));
      const accountPaths = new Map(accountProbes.map((p) => [p.id, p.bin] as const));
      return { detected, accountFound, accountPaths };
    },
    ({ detected }) => `Found ${detected.filter((d) => d.bin).length} of ${ids.length} agent CLIs`,
  );
  const hosts = new Map<AgentId, string>();
  const workers: AgentId[] = [];
  const width = Math.max(...ids.map((id) => id.length));
  const version = (v: string) => v.match(/\d+(\.\d+)+/)?.[0] ?? v;
  const versionWidth = Math.max(
    ...detected.map((d) => (d.found && !("error" in d.found) ? version(d.found.version).length : 0)),
  );
  for (const { id, bin, found } of detected) {
    const label = id.padEnd(width);
    if (!bin || !found) {
      io.log("info", paint(io.color, "dim", `${label}  not found on PATH`));
      continue;
    }
    hosts.set(id, bin);
    if ("error" in found) {
      io.log(
        "warn",
        `${label}  ${paint(io.color, "dim", tilde(bin))} failed detection (${found.error}); not offered as a worker`,
      );
      continue;
    }
    workers.push(id);
    io.log(
      "ok",
      `${label}  ${version(found.version).padEnd(versionWidth)}  ${paint(io.color, "dim", tilde(bin))}`,
    );
  }
  if (hosts.size === 0) {
    throw new Error(
      "Found none of claude, codex, grok, agy, opencode or cursor on your PATH. Install one and sign in, then run schmear init again.",
    );
  }

  const foundOf = (id: AgentId) => detected.find((d) => d.id === id)?.found;
  // Each detected login's plan and email by instance id.
  const plans = new Map<string, string>();
  const emails = new Map<string, string>();
  const noteFound = (id: string, found?: Found) => {
    if (!found || "error" in found) return;
    if (found.plan) plans.set(id, found.plan);
    if (found.email) emails.set(id, found.email);
  };
  for (const { id, found } of detected) noteFound(defaultId(id), found);
  for (const [id, found] of accountFound) noteFound(id, found);
  const offeredAccounts = (Object.keys(adapters) as AgentId[]).flatMap((agent) =>
    workers.includes(agent) ? accounts.filter((a) => a.agent === agent) : [],
  );
  const options = [
    ...workers.map((id) => ({ value: defaultId(id), label: subscriptionLabel(defaultId(id), foundOf(id)) })),
    ...offeredAccounts.map((a) => ({ value: a.id, label: subscriptionLabel(a.id, accountFound.get(a.id)) })),
  ];
  // A stored `"consent": false` stays unticked; `--yes` takes the ticked set without asking.
  // Antigravity is opt-in (docs/safety.md): ticked only when already consented.
  // A `--yes` reconnect (prior agents exist) never turns on a subscription the user has not chosen.
  const isAgy = (id: string) => parseInstance(id)?.agent === "agy";
  const reconnect = opts.yes && Object.keys(prior.agents).length > 0;
  const ticked = options
    .map((o) => o.value)
    .filter((id) =>
      isAgy(id) || reconnect ? prior.agents[id]?.consent === true : prior.agents[id]?.consent !== false,
    );
  io.log(
    "info",
    "schmear reads each ticked subscription's usage through its CLI and, only when that read fails or comes back incomplete, with the CLI's stored login token; nothing leaves your machine except to that vendor (docs/safety.md).",
  );
  if (options.some((o) => isAgy(o.value) && !ticked.includes(o.value))) {
    io.log(
      "info",
      `Antigravity is off until you tick it: Google says wrapping agy in other agents is unsupported on consumer plans and may suspend the account (docs/safety.md). ${opts.yes ? "Run `schmear init` and tick it to use it." : "Tick it below to use it."}`,
    );
  }
  if (options.some((o) => parseInstance(o.value)?.agent === "opencode")) {
    io.log(
      "info",
      "OpenCode Go can bill your pay-as-you-go balance after a Go limit when Extra Usage is on in OpenCode Console (Go Teams starts with it on). schmear cannot read that setting and assumes it is off: turn it off on the Console Go page.",
    );
  }
  if (reconnect) {
    for (const { value } of options) {
      if (!(value in prior.agents)) io.log("info", `Found ${value}; run schmear init to use it.`);
    }
  }
  const chosen = opts.yes
    ? ticked
    : await io.choose("Which subscriptions should schmear use?", options, ticked);
  // A default entry whose agent was not detected stays as stored while its stored path is an executable (PATH
  // differences, a transient failure); a gone path is an uninstall, so the entry is dropped. Added accounts stay.
  const undetected = await Promise.all(
    ids.map(async (id) => {
      const stored = prior.agents[defaultId(id)];
      return !workers.includes(id) && stored && (await isExecutable(stored.path)) ? stored : undefined;
    }),
  );
  const agents: Config["agents"] = {
    ...Object.fromEntries(
      ids.flatMap((id, n) => {
        if (workers.includes(id)) {
          return [
            [
              defaultId(id),
              {
                ...prior.agents[defaultId(id)],
                consent: chosen.includes(defaultId(id)),
                path: hosts.get(id) as string,
              },
            ],
          ];
        }
        const kept = undetected[n];
        return kept ? [[defaultId(id), kept]] : [];
      }),
    ),
    ...Object.fromEntries(
      accounts.map((a) => [
        a.id,
        workers.includes(a.agent)
          ? { ...a.entry, consent: chosen.includes(a.id), path: accountPaths.get(a.id) as string }
          : a.entry,
      ]),
    ),
  };
  const credits = reconcileCredits(io, prior.credits, agents, plans, emails);
  let config: Config = { ...prior, agents, ...(credits === undefined ? {} : { credits }) };
  await writeIfChanged(configPath(), `${JSON.stringify(config, null, 2)}\n`);

  if (!opts.yes && workers.length > 0) {
    const run = io.run;
    if (!run) {
      io.log("info", "Add more subscriptions by running `schmear init` in a terminal.");
    } else {
      // Every labeled login seen so far, to refuse a sign-in that returns one of them again. The default account is
      // the ambient login, so a labeled profile on its login is allowed: it becomes that login's fixed handle.
      const known = [
        ...offeredAccounts.map((a) => ({ id: a.id, agent: a.agent, found: accountFound.get(a.id) })),
      ];
      const menu = [
        ...workers
          .filter((agent) => adapters[agent].home !== undefined)
          .map((agent) => ({ value: agent as string, label: NAMES[agent] })),
        { value: "done", label: "Done" },
      ];
      const addSubscription = async (agent: AgentId): Promise<void> => {
        const adapter = adapters[agent];
        const home = adapter.home as NonNullable<AgentAdapter["home"]>;
        const bin = detected.find((d) => d.id === agent)?.pathBin as string;
        const name = NAMES[agent];
        const nickname = await io.text(`Nickname for this ${name} subscription`, {
          placeholder: "work",
          validate: (v) => {
            if (!parseInstance(instanceId(agent, v)))
              return 'use lowercase letters, digits and "-", up to 32';
            if (v === DEFAULT_ACCOUNT) return `"${DEFAULT_ACCOUNT}" is your first ${name} login`;
            if (instanceId(agent, v) in config.agents) return `${instanceId(agent, v)} is already added`;
            return undefined;
          },
        });
        const id = instanceId(agent, nickname);
        io.log(
          "info",
          `Linking ${id}: first sign in to the account you're linking ${SITES[agent]} in your browser. The sign-in that opens next approves whichever account your browser is signed in to.`,
        );
        const go = await io.select(
          "Signed in to the account you're linking?",
          [
            { value: "continue", label: "Yes, open the sign-in" },
            { value: "cancel", label: "Cancel" },
          ],
          "continue",
        );
        if (go === "cancel") return;

        const accountHome = join(dataDir(), "logins", `${agent}-${nickname}`);
        const env = homeEnv(home, accountHome);
        await mkdir(accountHome, { recursive: true, mode: 0o700 });
        const reject = async (why: string) => {
          await rm(accountHome, { recursive: true, force: true });
          io.log("warn", `${id} not added: ${why}.`);
        };
        io.log(
          "info",
          `Opening ${name}'s sign-in…${home.login.length === 0 ? " Antigravity opens; sign in, then quit it." : ""}`,
        );
        const outcome = await run(bin, home.login, workerEnv(env)).then(
          (code) => (code === 0 ? undefined : `exit ${code}`),
          (err: unknown) => errorMessage(err),
        );
        if (outcome !== undefined) return reject(`sign-in did not finish (${outcome})`);
        const found = await adapter.find(bin, env);
        if ("error" in found) return reject(found.error);
        const twin = known.find(
          (k) =>
            k.agent === agent &&
            found.email !== undefined &&
            k.found &&
            !("error" in k.found) &&
            k.found.email === found.email,
        );
        if (twin) return reject(`that is the same login as ${twin.id}. Sign in with a different account`);
        const next: Config = {
          ...config,
          agents: { ...config.agents, [id]: { consent: true, path: bin, home: accountHome } },
        };
        await writeIfChanged(configPath(), `${JSON.stringify(next, null, 2)}\n`);
        const routing = await loadRouting(adapters);
        await routing.read(id, 0);
        const error = routing.readings.get(id)?.error;
        if (error !== undefined) {
          await writeIfChanged(configPath(), `${JSON.stringify(config, null, 2)}\n`);
          return reject(error);
        }
        config = next;
        known.push({ id, agent, found });
        accountFound.set(id, found);
        noteFound(id, found);
        io.log("ok", `Added ${subscriptionLabel(id, found)}`);
        if (agent === "agy" || (agent === "claude" && planCredits(found.plan) !== undefined)) {
          await addPool(
            io,
            { agent, account: nickname, plan: found.plan, email: found.email },
            { fetchFn, sys, emails },
          );
          config = await readConfig();
        }
      };
      for (;;) {
        const pick = await io.select("Add another subscription?", menu, "done");
        if (pick === "done") break;
        await addSubscription(pick as AgentId);
      }
    }
  }

  for (const [id, e] of Object.entries(config.agents)) {
    if (e.consent && e.home && parseInstance(id)?.agent === "claude") await linkClaudeSettings(e.home);
  }

  const usesAcp = Object.entries(config.agents).some(
    ([id, e]) => e.consent && ["claude", "codex"].includes(parseInstance(id)?.agent ?? ""),
  );
  if (usesAcp) {
    const failure = await io.task(
      "Installing the Claude and Codex ACP adapters",
      () =>
        installAdapters().then(
          () => undefined,
          (err: unknown) => errorMessage(err),
        ),
      (message) => (message === undefined ? "ACP adapters ready" : "ACP adapters not installed"),
    );
    if (failure !== undefined) io.log("warn", failure);
  }

  const quotas = await io.task(
    "Reading quotas",
    (update) => quotaRows(adapters, plans, emails, update),
    () => "Quotas",
  );
  const quotaText = renderQuotas(quotas, { color: io.color, width: io.width });
  if (quotaText !== "") io.log("info", quotaText);

  const register: Record<AgentId, (bin: string, notes: string[]) => Promise<Outcome>> = {
    claude: (bin, notes) => registerClaude(bin, entry, notes),
    codex: () =>
      registerToml(HOST_CONFIGS.codex(), {
        ...entry,
        tool_timeout_sec: TIMEOUT_S,
        env_vars: ["SCHMEAR_WORKER"],
      }),
    grok: () =>
      registerToml(HOST_CONFIGS.grok(), {
        ...entry,
        tool_timeout_sec: TIMEOUT_S,
      }),
    agy: () =>
      registerJson(HOST_CONFIGS.agy(), ["mcpServers"], {
        ...entry,
        timeoutSeconds: TIMEOUT_S,
      }),
    opencode: () =>
      registerJson(HOST_CONFIGS.opencode(), ["mcp", "servers"], {
        type: "local",
        command: [entry.command, ...entry.args],
        timeout: { execution: TIMEOUT_S * 1000 },
      }),
    cursor: () =>
      registerJson(HOST_CONFIGS.cursor(), ["mcpServers"], {
        ...entry,
      }),
  };
  const list: Record<AgentId, string[]> = {
    claude: ["mcp", "get", "schmear"],
    codex: ["mcp", "list"],
    grok: ["mcp", "list"],
    agy: ["mcp", "list"],
    opencode: ["debug", "config", "--standalone"],
    cursor: ["mcp", "list"],
  };
  const skill = await readFile(SKILL, "utf8");
  const hostNames = [...hosts.keys()].map((id) => HOSTS[id]);
  const results = await io.task(
    `Registering with ${hostNames.join(", ")}`,
    async (update) => {
      let doneCount = 0;
      return Promise.all(
        [...hosts].map(async ([id, bin]) => {
          const notes: string[] = [];
          const registered = await register[id](bin, notes).then(
            (outcome) => ({ outcome }),
            (err: unknown) => ({ error: errorMessage(err) }),
          );
          const installed = await install(join(SKILL_DIRS[id](), "schmear", "SKILL.md"), skill);
          const agent = await subagentText(id, entry).then((text) => install(AGENT_FILES[id](), text));
          const listed = "outcome" in registered ? await run(bin, list[id]) : undefined;
          update(`Registering with hosts (${++doneCount}/${hosts.size}) · ${HOSTS[id]}`);
          return { id, notes, registered, installed, agent, listed };
        }),
      );
    },
    () => "Registered",
  );
  const failed: string[] = [];
  const hostWidth = Math.max(...hostNames.map((name) => name.length));
  for (const { id, notes, registered, installed, agent, listed } of results) {
    const host = HOSTS[id];
    for (const note of notes) {
      io.log("warn", `${host}: ${note}`);
    }
    if ("error" in registered) {
      failed.push(host);
      io.log("error", `${host}: not registered (${registered.error})`);
    }
    if ("error" in installed) {
      failed.push(`${host} skill`);
      io.log("error", `${host}: skill not installed (${installed.error})`);
    }
    if ("error" in agent) {
      failed.push(`${host} subagent`);
      io.log("error", `${host}: subagent not installed (${agent.error})`);
    }
    if (listed && !(listed.ok && listed.output.includes("schmear"))) {
      io.log(
        "warn",
        `${host.padEnd(hostWidth)}  registered, but \`${id} ${list[id].join(" ")}\` does not list schmear yet:\n${listed.output}`,
      );
    } else if ("outcome" in registered && "status" in installed && "status" in agent) {
      const done = { added: "registered", updated: "updated", unchanged: "already registered" }[
        registered.outcome
      ];
      io.log(
        "ok",
        `${host.padEnd(hostWidth)}  ${done} ${paint(io.color, "dim", `· skill ${installed.status} · agent ${agent.status}`)}`,
      );
    }
  }
  if (failed.length > 0) {
    throw new Error(`not registered in ${failed.join(", ")}`);
  }
  const working = await Promise.all(
    Object.values(config.agents).map((e) => e.consent && isExecutable(e.path)),
  );
  if (!working.includes(true)) {
    const failures = detected.flatMap(({ id, found }) =>
      found && "error" in found ? [`${id} failed detection: ${found.error.split("\n")[0]}.`] : [],
    );
    throw new Error(
      [
        ...failures,
        "No subscription is turned on, so delegate has nothing to run. Run schmear init and tick one.",
      ].join(" "),
    );
  }
  if (!opts.yes) {
    // Each account is separate: only its own pool hides its row.
    const claudeRows = consentedAccounts(config, plans, "claude").flatMap(({ account, plan }) => {
      const usd = planCredits(plan);
      return usd === undefined || keyId("claude-credits", account) in (config.credits ?? {})
        ? []
        : [`Claude · ${account}  $${usd} / month`];
    });
    const chatgptRows = consentedAccounts(config, plans, "codex").flatMap(({ account, plan }) => {
      const tier = plan?.trim().toLowerCase();
      if (tier === "pro") return [`ChatGPT Pro · ${account}  $100, $200 or $500 / month by Pro tier`];
      if (tier === "business" || tier === "team") {
        return [`ChatGPT Business · ${account}  $20 or $100 per seat / month, pooled up to $500`];
      }
      return [];
    });
    const googleRows = consentedAccounts(config, plans, "agy").flatMap(({ account }) =>
      keyId("gemini-credits", account) in (config.credits ?? {})
        ? []
        : [
            `Google AI · agy@${account}  Pro $10, Ultra 5x $40, Ultra 20x $100 / month in Google Cloud credits`,
          ],
    );
    const body = [
      ...claudeRows,
      ...chatgptRows,
      ...googleRows,
      ...(claudeRows.length > 0
        ? [
            "schmear spends these on a separate API-key lane, routed like any quota: whatever would expire unused goes first, so a grant near its expiry is spent before your subscriptions. Link the plan to a Console org in claude.ai Settings > Billing > API credits first.",
            "Purchased credits in the same org are spent too, down to 2%.",
          ]
        : []),
      ...(chatgptRows.length > 0 ? ["ChatGPT plan credits are not spent: Codex cannot draw on them."] : []),
      ...(googleRows.length > 0
        ? [
            "schmear spends Google credits through Antigravity on a Gemini API key. Apply the credit at me.developers.google.com/benefits, then run schmear credits.",
          ]
        : []),
    ].join("\n");
    if (body !== "") io.panel?.("API credits", body);
    if (claudeRows.length > 0 || googleRows.length > 0) {
      const answer = await io.select(
        "Set up API credits now?",
        [
          { value: "now", label: "Yes, set up now" },
          { value: "later", label: "Later", hint: "schmear credits" },
        ],
        "later",
      );
      if (answer === "now") {
        try {
          await runCreditsWizard(io, adapters, fetchFn, undefined, sys);
        } catch (err) {
          io.log("warn", errorMessage(err));
        }
      } else {
        io.log("info", "Run `schmear credits` anytime to spend them.");
      }
    }
  }
  // The apps run `init --yes` to reconnect, so only an interactive run opens one.
  if (!opts.yes) await desktopApp(io, process.platform, homedir());
  const nextBody = [
    "Restart your agents so they load schmear.",
    'Ask it to delegate, e.g. "Have another agent write tests for src/parse.ts."',
    `Run ${paint(io.color, "cyan", "schmear usage")} anytime to check quotas.`,
  ].join("\n");
  io.panel?.("Next", nextBody);
  io.end("Done.");
}

/**
 * Links an added Claude login's `settings.json` to the default login's, so every Claude worker runs under the same
 * permissions and hooks. A file already there is the account's own and is kept.
 */
async function linkClaudeSettings(home: string): Promise<void> {
  const target = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json");
  if (!existsSync(target) || !existsSync(home)) return;
  await symlink(target, join(home, "settings.json")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
}

const TRAY_INSTALLER = fileURLToPath(new URL("../scripts/install-tray.sh", import.meta.url));
const APP_DOCS = "https://github.com/kevin1chun/schmear#";

/** Opens the menu bar app (macOS) or tray app (Linux), offering to install it first; both apps take a second launch. */
export async function desktopApp(
  io: InitIO,
  platform: NodeJS.Platform,
  home: string,
  apps = ["/Applications", join(home, "Applications")],
): Promise<void> {
  const { run, launch } = io;
  if (!run || !launch || (platform !== "darwin" && platform !== "linux")) return;
  const mac = platform === "darwin";
  const tray = join(home, ".local", "bin", "schmear-tray");
  const find = () =>
    mac
      ? apps.map((dir) => join(dir, "Schmear.app")).find((p) => existsSync(p))
      : existsSync(tray)
        ? tray
        : undefined;
  const open = (path: string) => {
    if (mac) launch("open", [path]);
    else launch(path, []);
    io.log("ok", mac ? "Opened the menu bar app." : "Opened the tray app.");
  };
  const found = find();
  if (found) return open(found);

  const brew = mac ? await findExecutableOnPath("brew") : null;
  if (mac && !brew) {
    io.log("info", `Menu bar app: ${APP_DOCS}menu-bar-and-tray-apps`);
    return;
  }
  const hint = brew
    ? "brew install --cask kevin1chun/tap/schmear"
    : "downloads the release, checks its sha256 and runs its install.sh";
  const ask = mac ? "Install the schmear menu bar app?" : "Install the schmear tray app?";
  const answer = await io.select(
    ask,
    [
      { value: "install", label: "Install it", hint },
      { value: "skip", label: "Not now" },
    ],
    "install",
  );
  if (answer !== "install") return;
  const env = process.env as Record<string, string>;
  const code = brew
    ? await run(brew, ["install", "--cask", "kevin1chun/tap/schmear"], env)
    : await run("sh", [TRAY_INSTALLER], env);
  // brew can fail after the app is in place (the cask's CLI formula not linking over an npm install), so the
  // app's presence decides, and the exit only adds a warning.
  const installed = find();
  if (code !== 0) {
    io.log(
      "warn",
      installed
        ? `${mac ? "brew" : "The installer"} exited ${code} after installing the app; its output above says what else failed.`
        : mac
          ? `Menu bar app not installed (brew exited ${code}).`
          : `Tray app not installed (exit ${code}); see ${APP_DOCS}linux-tray-app`,
    );
  }
  if (installed) open(installed);
  else if (code === 0)
    io.log(
      "warn",
      mac
        ? "Installed, but Schmear.app is not in /Applications or ~/Applications."
        : `Installed, but ${tray} is missing.`,
    );
}

/** Reads every consented subscription's quotas and groups them by agent → account → pool. */
export async function quotaRows(
  adapters: Record<AgentId, AgentAdapter>,
  plans: ReadonlyMap<string, string> = new Map(),
  emails: ReadonlyMap<string, string> = new Map(),
  onProgress?: (status: string) => void,
): Promise<QuotaRows> {
  const { config, reads, readings, credits, read, routeTasks } = await loadRouting(adapters);
  let done = 0;
  await Promise.all(
    reads.map(async (id) => {
      await read(id, USAGE_SHOW_MS);
      onProgress?.(`Reading quotas (${++done}/${reads.length}) · ${id}`);
    }),
  );
  const outPools = new Set(
    routeTasks(null, new Set(), [], [])
      .pools.filter((p) => isOutStatus(p.status))
      .map((p) => p.id),
  );
  const markOut = (r: UsageReading) => ({
    ...r,
    pools: r.pools.map((p) => (outPools.has(p.id) ? { ...p, out: true as const } : p)),
  });
  const agents: QuotaAgent[] = [];
  const unused: string[] = [];
  const creditReadings = [...credits.values()].map(markOut);

  for (const agent of Object.keys(adapters) as AgentId[]) {
    const ids = Object.keys(config.agents).filter((id) => parseInstance(id)?.agent === agent);
    const isDefault = (id: string) => id === instanceId(agent, DEFAULT_ACCOUNT);
    const ordered = [...ids.filter(isDefault), ...ids.filter((id) => !isDefault(id))];
    const accounts: QuotaAccount[] = ordered.map((id) => {
      const account = parseInstance(id)?.account ?? id;
      const reading = readings.get(id);
      if (!reading) return { account, notUsed: true, warnings: [], pools: [] };
      const plan = plans.get(id);
      const planCreditsUsd = agent === "claude" ? planCredits(plan) : undefined;
      const owned = creditsOf(creditReadings, agent, account);
      const creditsHint = planCreditsUsd !== undefined && owned.length === 0;
      const email = reading.email ?? emails.get(id);
      return {
        ...quotaAccount(account, markOut(reading), owned),
        ...(email !== undefined ? { email } : {}),
        ...(plan !== undefined ? { plan: planName(plan) } : {}),
        ...(planCreditsUsd !== undefined ? { planCreditsUsd } : {}),
        ...(creditsHint ? { creditsHint: true } : {}),
      };
    });
    const owners = accounts.filter((a) => !a.notUsed).map((a) => a.account);
    const apiOnly = apiOnlyAccounts(agent, owners, creditReadings);
    if (owners.length > 0 || apiOnly.length > 0)
      agents.push({ agent, name: NAMES[agent], accounts: [...accounts, ...apiOnly] });
    else if (ids.length > 0) unused.push(NAMES[agent]);
  }
  return { agents, unused };
}

/** `uninstall [--yes]`: removes what init and credits wrote: each host's entry, the skills and subagent definitions, config (with the Console sessions), state, the data directory's logins and adapter trees, and the API keys schmear stored. */
export async function uninstall(opts: { yes: boolean }, io: InitIO, sys: Sys = SYS): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · uninstall`, "remove schmear from each host and delete local files");
  const ids = Object.keys(HOSTS) as AgentId[];
  const paths = [
    dirname(configPath()),
    stateDir(),
    dataDir(),
    ...ids.map((id) => join(SKILL_DIRS[id](), "schmear")),
    ...ids.map((id) => AGENT_FILES[id]()),
  ];
  // A malformed config is deleted below all the same.
  const prior = await readConfig().catch(() => undefined);
  const pools = Object.entries(prior?.credits ?? {});
  const ownKeys = pools.flatMap(([id, pool]) => {
    const service = isRecord(pool) ? ownKey(id, pool.keyCommand, sys.platform) : undefined;
    return service === undefined ? [] : [service];
  });
  if (!opts.yes) {
    const answer = await io.text("Type yes to remove schmear", {
      detail: `Removes schmear from ${ids.map((id) => HOSTS[id]).join(", ")} and deletes:\n${paths.map(tilde).join("\n")}${ownKeys.length > 0 ? `\nand the API keys schmear stored: ${ownKeys.join(", ")}` : ""}`,
      placeholder: "no",
    });
    if (answer.toLowerCase() !== "yes") {
      io.end("Nothing removed.");
      return;
    }
  }
  const logins = Object.entries(prior?.agents ?? {}).flatMap(([id, e]) =>
    e.home ? [{ id, home: e.home }] : [],
  );
  const unregister: Record<AgentId, () => Promise<boolean | undefined>> = {
    claude: unregisterClaude,
    codex: () => unregisterToml(HOST_CONFIGS.codex()),
    grok: () => unregisterToml(HOST_CONFIGS.grok()),
    agy: () => unregisterJson(HOST_CONFIGS.agy(), ["mcpServers"]),
    opencode: () => unregisterJson(HOST_CONFIGS.opencode(), ["mcp", "servers"]),
    cursor: () => unregisterJson(HOST_CONFIGS.cursor(), ["mcpServers"]),
  };
  const removed = await io.task(
    "Removing schmear from hosts",
    async (update) => {
      const out: Array<{ id: AgentId; status?: boolean; error?: string }> = [];
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i] as AgentId;
        update(`Removing schmear from hosts (${i + 1}/${ids.length}) · ${HOSTS[id]}`);
        try {
          out.push({ id, status: await unregister[id]() });
        } catch (err) {
          out.push({ id, error: errorMessage(err) });
        }
      }
      return out;
    },
    () => "Hosts updated",
  );
  const failed: string[] = [];
  const width = Math.max(...ids.map((id) => HOSTS[id].length));
  for (const { id, status, error } of removed) {
    const host = HOSTS[id].padEnd(width);
    if (error !== undefined) {
      failed.push(HOSTS[id]);
      io.log("error", `${host}  not removed (${error})`);
    } else if (status) {
      io.log("ok", `${host}  removed`);
    } else {
      io.log(
        "info",
        paint(io.color, "dim", `${host}  ${status === undefined ? "not installed" : "not registered"}`),
      );
    }
  }
  for (const path of paths) {
    const existed = await stat(path).then(
      () => true,
      () => false,
    );
    await rm(path, { recursive: true, force: true });
    if (existed) io.log("ok", `Deleted ${paint(io.color, "dim", tilde(path))}`);
  }
  for (const { id, home } of logins) {
    if (home.startsWith(`${dataDir()}${sep}`)) continue;
    io.log("info", `Your ${id} login stays in ${paint(io.color, "dim", tilde(home))}.`);
  }
  for (const [id, pool] of pools) await forgetKey(io, id, pool, sys, `Your ${id} API key`);
  if (failed.length > 0) {
    throw new Error(`not removed from ${failed.join(", ")}`);
  }
  io.panel?.(
    "Remove the command",
    `Run ${paint(io.color, "cyan", "npm uninstall -g schmear")} or ${paint(io.color, "cyan", "brew uninstall schmear")}.`,
  );
  io.end("Removed.");
}

/** `undefined`: no `claude` on PATH; otherwise whether a user-scope entry was removed. */
async function unregisterClaude(): Promise<boolean | undefined> {
  const bin = await findExecutableOnPath("claude");
  if (!bin) return undefined;
  const removed = await run(bin, ["mcp", "remove", "-s", "user", "schmear"]);
  if (removed.ok) return true;
  // Older claude: "No user-scoped MCP server found …"; newer: "No MCP server named \"schmear\" in user scope".
  if (/No user-scoped MCP server|No MCP server named "schmear" in user scope/.test(removed.output))
    return false;
  throw new Error(removed.output);
}

const OWN_TOML_HEADER = /^\s*\[\s*mcp_servers\.schmear(\.[^\]]*)?\s*\]/;

/** Drops `[mcp_servers.schmear]` and its subtables as text, so every other line stays. */
async function unregisterToml(path: string): Promise<boolean> {
  const { text, mode } = await readText(path);
  let servers: unknown;
  try {
    servers = parseToml(text).mcp_servers;
  } catch (err) {
    throw new Error(`cannot parse ${path}: ${errorMessage(err)}`);
  }
  if (!isRecord(servers) || servers.schmear === undefined) return false;
  let inside = false;
  const kept = text.split("\n").filter((line) => {
    if (/^\s*\[/.test(line)) inside = OWN_TOML_HEADER.test(line);
    return !inside;
  });
  const next = kept.join("\n").replace(/\n{2,}$/, "\n");
  const check = parseToml(next).mcp_servers;
  if (isRecord(check) && check.schmear !== undefined) {
    throw new Error(
      `${path} defines mcp_servers.schmear without a [mcp_servers.schmear] header; edit it by hand`,
    );
  }
  await writeAtomic(path, next, mode);
  return true;
}

async function unregisterJson(path: string, container: string[]): Promise<boolean> {
  const { text, mode } = await readText(path);
  if (text.trim() === "") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse ${path}: ${errorMessage(err)}`);
  }
  const chain = jsonChain(parsed, container);
  const servers = chain?.at(-1);
  if (!chain || servers?.schmear === undefined) return false;
  const { schmear: _, ...rest } = servers;
  await writeAtomic(path, `${JSON.stringify(withServers(chain, container, rest), null, 2)}\n`, mode);
  return true;
}

// planTier as `claude auth status --json` prints it: display name and monthly API credits included (docs/research/api-credits.md).
const PLANS: Record<string, { name: string; creditsUsd: number }> = {
  max_5x: { name: "Max 5x", creditsUsd: 100 },
  max_20x: { name: "Max 20x", creditsUsd: 200 },
};

const planName = (plan: string): string => (Object.hasOwn(PLANS, plan) ? PLANS[plan].name : plan);

const planCredits = (plan?: string): number | undefined =>
  plan !== undefined && Object.hasOwn(PLANS, plan) ? PLANS[plan].creditsUsd : undefined;

/** Consented accounts of `agent` with their detected plan, the default account first. */
const consentedAccounts = (config: Config, plans: ReadonlyMap<string, string>, agent: AgentId) =>
  Object.entries(config.agents)
    .flatMap(([id, e]) => {
      const instance = parseInstance(id);
      return instance?.agent === agent && e.consent
        ? [{ account: instance.account, plan: plans.get(id) }]
        : [];
    })
    .sort((a, b) => (a.account === DEFAULT_ACCOUNT ? -1 : b.account === DEFAULT_ACCOUNT ? 1 : 0));

/**
 * §13: keeps each Claude pool's owner `email` and `grantUsd` in step with the detected logins. A pool without `email`
 * takes its labeled owner's; one under `@default` has no knowable owner and is only warned about. The grant follows
 * the plan of the login whose email the pool names.
 */
function reconcileCredits(
  io: InitIO,
  credits: Config["credits"],
  agents: Config["agents"],
  plans: ReadonlyMap<string, string>,
  emails: ReadonlyMap<string, string>,
): Config["credits"] {
  if (credits === undefined) return undefined;
  const routable = Object.keys(agents).filter(
    (id) => agents[id].consent && parseInstance(id)?.agent === "claude",
  );
  const next = { ...credits };
  for (const [id, pool] of Object.entries(credits)) {
    const parsed = parseCreditPool(id);
    if (parsed?.agent !== "claude" || !isRecord(pool)) continue;
    let email = pool.email;
    if (email === undefined) {
      if (parsed.name === DEFAULT_ACCOUNT) {
        io.log(
          "warn",
          `${id} was added under whichever login was default; its owner is unknown. Rename it to the owner's profile name in "credits" in ${paint(io.color, "dim", tilde(configPath()))}, or remove it: schmear credits remove ${id}`,
        );
        continue;
      }
      const owner = instanceId("claude", parsed.name);
      email = routable.includes(owner) ? emails.get(owner) : undefined;
      if (email === undefined) continue;
      io.log("ok", `${id} owner ${email}`);
    }
    const login = creditLogin(id, routable, emails, email);
    const plan = login !== undefined && emails.get(login) === email ? plans.get(login) : undefined;
    const { grantUsd: old, ...rest } = pool;
    const grantUsd = plan === undefined ? old : planCredits(plan);
    if (grantUsd === old && email === pool.email) continue;
    if (grantUsd !== old) {
      const was = old === undefined ? "none" : `$${old}`;
      const now = grantUsd === undefined ? `none (${planName(plan as string)})` : `$${grantUsd}`;
      io.log("ok", `${id} grant ${was} → ${now}`);
    }
    next[id] = { ...rest, email, ...(grantUsd === undefined ? {} : { grantUsd }) };
  }
  return next;
}

/** Each API org of a Console session with its balance. Throws the session's problem (never the cookie). */
async function orgBalances(
  cookie: string,
  fetchFn: typeof fetch,
  label?: string,
): Promise<{ org: ConsoleOrg; balance: VendorBalance }[]> {
  const orgs = await listOrgs(cookie, fetchFn, label);
  return Promise.all(
    orgs.map(async (org) => ({ org, balance: await readCredits(cookie, org, fetchFn, Date.now(), label) })),
  );
}

function logOrg(io: InitIO, org: ConsoleOrg, balance: VendorBalance, note?: string, session?: string): void {
  const dim = (text: string) => paint(io.color, "dim", text);
  const name = session === undefined ? org.name : `${org.name} · session ${session}`;
  if ("error" in balance) {
    io.log("warn", `${name}  ${dim(org.id)}  ${balance.error}`);
  } else {
    const { usd, grantedUsd, window } = balance;
    const left = grantedUsd > 0 ? `${formatUsd(usd)} of ${formatUsd(grantedUsd)}` : formatUsd(usd);
    const expiry = window.resetsAt === null ? [] : [`expires ${formatDate(window.resetsAt)}`];
    io.log("ok", `${name}  ${left}  ${dim([...expiry, org.id, ...(note ? [note] : [])].join(" · "))}`);
  }
}

/** The Cookie header as one line of printable ASCII, after checking the session label. */
function cookieOf(header: string, label: string): string {
  if (!parseCreditPool(`claude-credits@${label}`)) {
    throw new Error('--label must be lowercase letters, digits and "-", up to 32');
  }
  const cookie = header.trim().replace(/^cookie:\s*/i, "");
  if (!/^[\x20-\x7e]+$/.test(cookie)) {
    throw new Error("the Cookie header must be one line of printable ASCII");
  }
  return cookie;
}

/** A login's cookie is the problem, not a stored session: say what to copy instead of which command to rerun. */
const rejectedCookie = (name: string, site: string) => (err: unknown) => {
  throw err instanceof SessionExpired
    ? new Error(
        `${name} rejected this cookie. Copy the Cookie request header of a signed-in request to ${site} (DevTools → Network).`,
      )
    : err;
};

const savedMessage = (name: string, label: string, replaced: boolean) =>
  `${
    replaced
      ? `Replaced ${name} session ${label}.\nTo add another login instead, pass a new --label.`
      : `Saved ${name} session ${label}.`
  }\nNext: schmear credits`;

/** `credits login claude --stdin`: stores the Cookie header once the Console accepts it. The header is never printed or put in an error. */
export async function loginConsole(
  io: InitIO,
  header: string,
  label: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  io.start(
    `schmear ${PACKAGE_VERSION} · credits login`,
    "let schmear read your Claude Console credit balances",
  );
  const cookie = cookieOf(header, label);
  if (!/(^|;\s*)sessionKey=/.test(cookie)) {
    throw new Error(
      "the Cookie header has no sessionKey; copy the whole Cookie header of a platform.claude.com request",
    );
  }
  const rows = await io.task(
    "Checking the Console session",
    () => orgBalances(cookie, fetchFn, label).catch(rejectedCookie("Console", "platform.claude.com")),
    (r) => `Console accepted the session: ${r.length} API org${r.length === 1 ? "" : "s"}`,
  );
  const replaced = Object.hasOwn(await readSessions(), label);
  await writeSession(
    label,
    cookie,
    "claude",
    undefined,
    rows.map((r) => r.org.id),
  );
  await dropUsage("claude-credits");
  for (const { org, balance } of rows) logOrg(io, org, balance);
  io.end(savedMessage("Console", label, replaced));
}

const amount = (n: number, currency: string) =>
  currency === "USD" ? formatUsd(n) : `${n.toFixed(2)} ${currency}`;

function logGoogle(io: InitIO, { email, credit }: GoogleAccount, note?: string): void {
  const dim = (text: string) => paint(io.color, "dim", text);
  if (credit === undefined) {
    io.log("info", `${email}  ${dim("no Google credit")}`);
  } else if (credit === "unapplied") {
    io.log("warn", `${email}  Not applied: apply it at me.developers.google.com/benefits`);
  } else {
    const { remaining, granted, currency, expiresAt, billing } = credit;
    const expiry = expiresAt === undefined ? [] : [`expires ${formatDate(expiresAt * 1000)}`];
    const detail = [...expiry, billing ?? "billing account unknown", ...(note ? [note] : [])].join(" · ");
    io.log("ok", `${email}  ${amount(remaining, currency)} of ${amount(granted, currency)}  ${dim(detail)}`);
  }
}

/** `credits login google --stdin`: stores the Cookie header once Google shows a signed-in account. The header is never printed or put in an error. */
export async function loginGoogle(
  io: InitIO,
  header: string,
  label: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  io.start(
    `schmear ${PACKAGE_VERSION} · credits login`,
    "let schmear read your Google Developer Program credit",
  );
  const cookie = cookieOf(header, label);
  const found = await io.task(
    "Checking the Google session",
    () => googleAccounts(cookie, fetchFn, label).catch(rejectedCookie("Google", "me.developers.google.com")),
    (r) => `Google accepted the session: ${r.length} account${r.length === 1 ? "" : "s"}`,
  );
  const replaced = Object.hasOwn(await readSessions("google"), label);
  await writeSession(label, cookie, "google");
  await dropUsage("gemini-credits");
  for (const account of found) logGoogle(io, account);
  io.end(savedMessage("Google", label, replaced));
}

/** `credits logout <label>`, or `credits logout google <label>`. */
export async function logoutConsole(
  io: InitIO,
  label: string,
  vendor: SessionVendor = "claude",
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · credits logout`);
  const name = SESSION_NAME[vendor];
  const sessions = await readSessions(vendor);
  if (!Object.hasOwn(sessions, label)) {
    throw new Error(`no ${name} session ${label}; stored: ${Object.keys(sessions).join(", ") || "none"}`);
  }
  let orphaned: [string, string][] = [];
  try {
    orphaned = await orphanedPools(vendor, sessions, label, fetchFn);
  } catch (err) {
    io.log("warn", `Could not check which pools used this session: ${errorMessage(err)}`);
  }
  await removeSession(label, vendor);
  for (const [id, owner] of orphaned)
    io.log(
      "warn",
      `${id} read ${owner} only through this session; its balance is estimated, or it is skipped with no plan grant or earlier read, until you run: schmear credits login ${vendor}`,
    );
  io.end(`Removed ${name} session ${label}.`);
}

/** Each pool of `vendor` whose org or billing account only session `label` lists, with its display name. */
async function orphanedPools(
  vendor: SessionVendor,
  sessions: Record<string, string>,
  label: string,
  fetchFn: typeof fetch,
): Promise<[string, string][]> {
  const field = vendor === "claude" ? "org" : "billingAccount";
  const key = vendor === "claude" ? "claude-credits" : "gemini-credits";
  const pools = Object.entries((await readConfig()).credits ?? {}).flatMap(([id, pool]) =>
    parseCreditPool(id)?.key === key && isRecord(pool) && typeof pool[field] === "string"
      ? [[id, pool[field]] as [string, string]]
      : [],
  );
  const rest = Object.entries(sessions).filter(([l]) => l !== label);
  if (pools.length === 0 || rest.length === 0) return pools;
  const lists = (l: string, cookie: string): Promise<Map<string, string>> =>
    vendor === "claude"
      ? listOrgs(cookie, fetchFn, l).then((orgs) => new Map(orgs.map((o) => [o.id, o.name])))
      : googleAccounts(cookie, fetchFn, l).then(
          (accounts) =>
            new Map(
              accounts.flatMap(({ credit }) =>
                typeof credit === "object" && credit.billing !== undefined
                  ? [[credit.billing, credit.billing]]
                  : [],
              ),
            ),
        );
  const mine = await lists(label, sessions[label] as string);
  const others = await Promise.all(rest.map(([l, cookie]) => lists(l, cookie)));
  return pools.flatMap(([id, owner]) =>
    mine.has(owner) && !others.some((o) => o.has(owner)) ? [[id, mine.get(owner) as string]] : [],
  );
}

const noPool = (id: string, credits: Config["credits"]) => {
  const ids = Object.keys(credits ?? {});
  return ids.length === 0
    ? `No credit pool "${id}". You have none; run schmear credits to set one up.`
    : `No credit pool "${id}". Configured: ${ids.join(", ")}.`;
};

/** `credits remove <id>`: the config entry, the pool's ledger, its credit home and the key schmear stored for it. */
export async function removeCredit(io: InitIO, id: string, sys: Sys = SYS): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · credits remove`);
  const prior = await readConfig();
  if (!Object.hasOwn(prior.credits ?? {}, id)) throw new Error(noPool(id, prior.credits));
  const { [id]: pool, ...rest } = prior.credits ?? {};
  await writeIfChanged(configPath(), `${JSON.stringify({ ...prior, credits: rest }, null, 2)}\n`);
  if (parseCreditPool(id)) {
    await rm(join(stateDir(), "ledger", `${id}.jsonl`), { force: true });
    await rm(join(dataDir(), "credit-homes", id), { recursive: true, force: true });
    await clearKeyError(id);
  }
  await forgetKey(io, id, pool, sys, "Your API key");
  io.end(`Removed ${id}.`);
}

/** `credits reset <id>`: a `cleared` ledger line ends the exhausted mark and keeps the settles since the last balance. */
export async function resetCredit(io: InitIO, id: string): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · credits reset`);
  const credits = (await readConfig()).credits ?? {};
  if (!Object.hasOwn(credits, id)) throw new Error(noPool(id, credits));
  if (!replay(await readLedger(id)).exhausted) {
    io.end(`${id} is not marked exhausted.`);
    return;
  }
  await appendLedger(id, { at: Date.now(), kind: "cleared" });
  io.end(
    `Cleared the exhausted mark on ${id}. It routes again on the last balance read; if the vendor still refuses, it is marked again.`,
  );
}

const SESSION_NAME: Record<SessionVendor, string> = { claude: "Console", google: "Google" };

/** `credits status` (§3): each stored session read live, then each pool's balance, login and key. Reads no browser. */
export async function creditsStatus(
  io: InitIO,
  adapters: Record<AgentId, AgentAdapter>,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · credits status`);
  const orgNames = new Map<string, string>();
  const sessions = await io.task(
    "Checking stored sessions",
    async () => {
      const lines: ["ok" | "warn", string][] = [];
      for (const vendor of ["claude", "google"] as const) {
        for (const [label, { cookie, source }] of Object.entries(await readSessionEntries(vendor))) {
          const head = `${SESSION_NAME[vendor]} ${label} · ${source ? `${source.browser} · ${source.profile}` : "pasted"}`;
          try {
            let listed: string[];
            if (vendor === "claude") {
              const orgs = await listOrgs(cookie, fetchFn, label);
              for (const org of orgs) orgNames.set(org.id, org.name);
              listed = orgs.map((org) => org.name);
            } else {
              listed = (await googleAccounts(cookie, fetchFn, label)).map((a) => a.email);
            }
            lines.push(["ok", `${head} · ${listed.join(", ")}`]);
          } catch (err) {
            lines.push(["warn", `${head} · ${sessionProblem(label, err)}`]);
          }
        }
      }
      return lines;
    },
    (lines) => (lines.length === 0 ? "No sessions stored. Run: schmear credits" : "Sessions"),
  );
  for (const [kind, text] of sessions) io.log(kind, text);

  const pools = await io.task(
    "Reading credit pools and their keys",
    async () => {
      const { config, creditPools, credits, read } = await loadRouting(adapters);
      for (const key of new Set([...creditPools.keys()].map((id) => parseCreditPool(id)?.key as CreditKey)))
        await read(key, 0);
      const lines: ["ok" | "warn", string][] = [];
      for (const [id, entry] of Object.entries(config.credits ?? {})) {
        const reading = credits.get(id) as UsageReading; // every entry is read or skipped
        const pool = reading.pools[0];
        const owner = isRecord(entry) ? (entry.org ?? entry.billingAccount) : undefined;
        const name = pool?.name ?? (typeof owner === "string" ? (orgNames.get(owner) ?? owner) : "no org");
        let balance: string;
        if (pool?.usd === undefined) {
          balance = `skipped: ${reading.error}`;
        } else {
          const { left, granted } = pool.usd;
          const resetsAt = pool.windows[0]?.resetsAt;
          const expiring = expiringUsd(pool.usd);
          balance = [
            `${formatUsd(left)}${granted > 0 ? ` of ${formatUsd(granted)}` : ""} left`,
            ...(resetsAt
              ? [`${expiring === undefined ? "" : `${formatUsd(expiring)} `}expires ${formatDate(resetsAt)}`]
              : []),
          ].join(" · ");
        }
        const parts = [id, name, balance, `runs under ${reading.login ?? "no consented account"}`];
        let ok = pool?.usd !== undefined;
        const command = isRecord(entry) ? entry.keyCommand : undefined;
        if (parseCreditPool(id) && Array.isArray(command) && command.every((a) => typeof a === "string")) {
          try {
            await readPoolKey(id, command, new AbortController().signal);
            parts.push("key ok");
          } catch (err) {
            parts.push(`key: ${errorMessage(err)}`);
            ok = false;
          }
        }
        lines.push([ok ? "ok" : "warn", parts.join(" · ")]);
      }
      return lines;
    },
    (lines) => (lines.length === 0 ? "No credit pools. Run: schmear credits" : "Pools"),
  );
  for (const [kind, text] of pools) io.log(kind, text);
  io.end("Done.");
}

/** `credits [account]` (§13): one pool per plan's API credit, set up from its key; `account` (`claude@<n>`, bare `<n>` or `agy@<n>`) names the owner. */
export async function setupCredits(
  io: InitIO,
  adapters: Record<AgentId, AgentAdapter>,
  fetchFn: typeof fetch = fetch,
  account?: string,
  sys: Sys = SYS,
): Promise<void> {
  io.start(`schmear ${PACKAGE_VERSION} · credits`, "spend each plan's API credits on a separate lane");
  io.end(await runCreditsWizard(io, adapters, fetchFn, account, sys));
}

/** Each consented Claude account with the plan and email its own login reports. */
function claudePlans(
  config: Config,
  adapter: AgentAdapter,
): Promise<{ account: string; plan?: string; email?: string }[]> {
  return Promise.all(
    Object.entries(config.agents).flatMap(([id, entry]) => {
      const instance = parseInstance(id);
      if (instance?.agent !== "claude" || !entry.consent) return [];
      const env = entry.home && adapter.home ? homeEnv(adapter.home, entry.home) : undefined;
      return [
        adapter.find(entry.path, env).then((found) => ({
          account: instance.account,
          ...("error" in found || !found.plan ? {} : { plan: found.plan }),
          ...("error" in found || !found.email ? {} : { email: found.email }),
        })),
      ];
    }),
  );
}

const KEY_SITE: Record<KeyVendor, string> = {
  anthropic: "platform.claude.com/settings/keys",
  gemini: "aistudio.google.com/apikey",
};

/** §3.4: a stored key reused or a pasted key checked, then the typed yes, then a pasted key stored; returns the pool's `keyCommand` and, for Anthropic, the key's org, or undefined when no pool is to be written. */
async function askKey(
  io: InitIO,
  o: {
    vendor: KeyVendor;
    poolId: string;
    name: string;
    subject: string;
    keyDetail: string;
    title: string;
    detail: string;
    /** Why a key of this org cannot be used, if it cannot. */
    orgProblem?: (org: string) => string | undefined;
  },
  fetchFn: typeof fetch,
  sys: Sys,
): Promise<{ keyCommand: string[]; org?: string } | undefined> {
  const service = keyService(o.poolId);
  const store = storeName(sys.platform);
  const check = async (key: string) => {
    const result = await checkKey(o.vendor, key, fetchFn);
    const problem = "error" in result || result.org === undefined ? undefined : o.orgProblem?.(result.org);
    return problem === undefined ? result : { error: problem };
  };
  let found: Awaited<ReturnType<typeof check>> | undefined;
  let reuse = false;
  const stored = await storedKey(service, sys);
  if (stored !== undefined) {
    const result = await io.task(
      "Checking the stored key",
      () => check(stored),
      (r) => ("error" in r ? "The stored key does not work" : "The stored key works"),
    );
    if ("error" in result) {
      io.log("warn", `${result.error} Paste a new one.`);
    } else {
      found = result;
      reuse =
        (await io.select(
          `A key for ${o.poolId} is already in ${store}.`,
          [
            { value: "use", label: "Use the stored key" },
            { value: "replace", label: "Replace it" },
          ],
          "use",
        )) === "use";
    }
  }
  let key = "";
  while (!reuse) {
    key = await io.secret(`Paste ${o.subject}'s API key`, { detail: o.keyDetail });
    if (key === "") {
      io.log("warn", `No key; no pool written for ${o.subject}.`);
      return undefined;
    }
    const pasted = key;
    // check() refuses a value that is not key-shaped without sending it; the prompt then reopens empty.
    const result = !KEY_SHAPE[o.vendor].test(pasted)
      ? await check(pasted)
      : await io.task(
          "Checking the key",
          () => check(pasted),
          (r) => ("error" in r ? "The key was not accepted" : "The key works"),
        );
    if (!("error" in result)) {
      found = result;
      break;
    }
    io.log("warn", result.error);
  }
  const confirmed = await io.text(o.title, { detail: o.detail, placeholder: "no" });
  if (confirmed.toLowerCase() !== "yes") {
    io.log("warn", `Not confirmed; no pool written for ${o.subject}.`);
    return undefined;
  }
  if (!reuse) {
    await io.task(
      "Storing the key",
      () => storeKey(service, o.name, key, sys),
      () => `Stored the key in ${store} as ${service}`,
    );
  }
  return { keyCommand: readCommand(sys.platform, service), ...found };
}

/** Deletes a pool's key when schmear stored it (`ownKey`), and says what became of the key either way. */
async function forgetKey(io: InitIO, id: string, pool: unknown, sys: Sys, whose: string): Promise<void> {
  const command = isRecord(pool) && Array.isArray(pool.keyCommand) ? pool.keyCommand : undefined;
  if (!command) return;
  const service = ownKey(id, command, sys.platform);
  if (service === undefined) {
    io.log("info", `${whose} stays where \`${command.join(" ")}\` reads it.`);
  } else if (await deleteKey(service, sys)) {
    const vendor: KeyVendor = parseCreditPool(id)?.key === "gemini-credits" ? "gemini" : "anthropic";
    io.log(
      "ok",
      `Deleted the API key schmear stored as ${service} in ${storeName(sys.platform)}. The key still works at the vendor: revoke it at ${KEY_SITE[vendor]}.`,
    );
  } else {
    io.log(
      "warn",
      `Could not delete the stored key ${service}; delete it in ${sys.platform === "darwin" ? "Keychain Access" : "your keyring"}.`,
    );
  }
}

/** The owner `schmear credits <account>` names: `claude@<n>`, bare `<n>` (Claude) or `agy@<n>`. */
function creditsOwner(arg: string): { agent: "claude" | "agy"; account: string } {
  const instance = parseInstance(arg.includes("@") ? arg : instanceId("claude", arg));
  if (instance?.agent !== "claude" && instance?.agent !== "agy")
    throw new Error("schmear credits takes claude@<name> or agy@<name>");
  return { agent: instance.agent, account: instance.account };
}

// Google AI plans' monthly Developer Program credit (docs/research/api-credits.md).
const GOOGLE_PLANS = [
  { value: "pro", label: "Pro", usd: 10 },
  { value: "ultra-5x", label: "Ultra 5x", usd: 40 },
  { value: "ultra-20x", label: "Ultra 20x", usd: 100 },
];

type PoolOwner =
  | { agent: "claude" | "agy"; account: string; plan?: string; email?: string; apiOnly?: undefined }
  | { agent: "claude"; account: string; apiOnly: true };

/** Asks for `owner`'s API key and writes its credit pool (§13); needs no session. */
async function addPool(
  io: InitIO,
  owner: PoolOwner,
  ctx: { fetchFn: typeof fetch; sys: Sys; emails: ReadonlyMap<string, string> },
): Promise<void> {
  const prior = await readConfig();
  // Entries whose id is no credit pool (the 0.4 shape) are dropped on this write.
  const credits: Record<string, CreditPoolConfig> = Object.fromEntries(
    Object.entries(prior.credits ?? {}).filter(([id]) => parseCreditPool(id)),
  );
  const claude = owner.agent === "claude";
  const id = keyId(claude ? "claude-credits" : "gemini-credits", owner.account);
  const subject = instanceId(owner.agent, owner.account);
  const vendor: SessionVendor = claude ? "claude" : "google";
  const sessions = Object.entries(await readSessions(vendor));
  let pool: CreditPoolConfig;
  if (claude) {
    const grantUsd = owner.apiOnly ? undefined : planCredits(owner.plan);
    const key = await askKey(
      io,
      {
        vendor: "anthropic",
        poolId: id,
        name: owner.account,
        subject,
        keyDetail: `Create it at ${KEY_SITE.anthropic} in ${owner.apiOnly ? "the Console org to spend" : "the Console org this plan's API credits are linked to (claude.ai Settings > Billing > API credits)"}. Input is hidden. Enter alone skips.`,
        title: "Type yes to confirm auto-reload is off",
        detail:
          "Spend this org's whole credit balance, purchased credits included, down to 2%. schmear can check auto-reload only while a Console session reads the org; keep it off at platform.claude.com/settings/billing, or Anthropic bills your card past the balance.",
        orgProblem: (org) => {
          const spent = Object.entries(credits).find(([, p]) => p.org?.toLowerCase() === org)?.[0];
          return spent === undefined ? undefined : `This key's org ${org} is spent by ${spent} already.`;
        },
      },
      ctx.fetchFn,
      ctx.sys,
    );
    if (!key) return;
    pool = {
      org: key.org as string,
      keyCommand: key.keyCommand,
      overageOff: true,
      ...(grantUsd === undefined ? {} : { grantUsd }),
      ...(owner.apiOnly || owner.email === undefined ? {} : { email: owner.email }),
    };
  } else {
    const plan = await io.select(
      `Which Google AI plan does ${subject} have?`,
      [
        ...GOOGLE_PLANS.map(({ value, label, usd }) => ({ value, label: `${label} $${usd}` })),
        { value: "skip", label: "Skip" },
      ],
      "skip",
    );
    const grantUsd = GOOGLE_PLANS.find((p) => p.value === plan)?.usd;
    if (grantUsd === undefined) {
      io.log("warn", `No plan; no pool written for ${subject}.`);
      return;
    }
    const billingAccount =
      sessions.length > 0 ? await pickBilling(io, sessions, credits, ctx.fetchFn) : undefined;
    const key = await askKey(
      io,
      {
        vendor: "gemini",
        poolId: id,
        name: owner.account,
        subject,
        keyDetail: `Create it at ${KEY_SITE.gemini} in a project billed to the billing account your Developer Program credit is applied to (me.developers.google.com/benefits). Input is hidden. Enter alone skips.`,
        title: "Type yes to confirm the Gemini API key and billing account",
        detail:
          "Spend this credit down to 2% through Antigravity on your Gemini API key. schmear reads the monthly credit from a Google session, or estimates it without one; it cannot see your AI Studio prepaid balance, and a run has no spend limit, so it can spend past the credit into that balance before Google stops at zero; whether runs draw the credit before that balance is not yet verified. Keep that balance small, keep auto-reload off, and confirm this key's project bills to the billing account your credit is applied to. Credit runs do not load your Antigravity settings, MCP servers or skills.",
      },
      ctx.fetchFn,
      ctx.sys,
    );
    if (!key) return;
    pool = {
      keyCommand: key.keyCommand,
      overageOff: true,
      grantUsd,
      ...(billingAccount === undefined ? {} : { billingAccount }),
    };
  }
  await writeIfChanged(
    configPath(),
    `${JSON.stringify({ ...prior, credits: { ...credits, [id]: pool } }, null, 2)}\n`,
  );
  const login = creditLogin(
    id,
    consentedAccounts(prior, new Map(), owner.agent).map(({ account }) => instanceId(owner.agent, account)),
    ctx.emails,
    pool.email,
  );
  io.log(
    "ok",
    claude
      ? `Added ${id}. It runs under ${login} (that login's CLI, settings and MCP servers) and bills only this org's API key. Edit "credits" in ${paint(io.color, "dim", tilde(configPath()))} to cap a task with taskCapUsd.`
      : `Added ${id}. It runs under ${login} in its own Antigravity home and bills only this Gemini API key.`,
  );
  if (sessions.length > 0) return;
  io.log(
    "info",
    pool.grantUsd === undefined
      ? "It routes once a Console session reads its org: schmear credits login claude."
      : `Its balance is estimated from the $${pool.grantUsd} monthly grant until a session reads it (optional: schmear credits login ${vendor}).`,
  );
}

/** The billing account a stored Google session shows a USD credit applied to that no pool spends, or undefined. */
async function pickBilling(
  io: InitIO,
  sessions: [string, string][],
  credits: Record<string, CreditPoolConfig>,
  fetchFn: typeof fetch,
): Promise<string | undefined> {
  const { rows, errors } = await io.task(
    "Reading your Google credits",
    async () => {
      const rows = new Map<string, { email: string; credit: Credit; billing: string }>();
      const errors: string[] = [];
      for (const [label, cookie] of sessions) {
        try {
          for (const { email, credit } of await googleAccounts(cookie, fetchFn, label)) {
            const billing = typeof credit === "object" ? credit.billing : undefined;
            if (typeof credit !== "object" || billing === undefined || rows.has(billing)) continue;
            if (credit.currency === "USD") rows.set(billing, { email, credit, billing });
            else errors.push(`billing account ${billing}: ${nonUsd(credit.currency)}`);
          }
        } catch (err) {
          errors.push(sessionProblem(label, err));
        }
      }
      return { rows: [...rows.values()], errors };
    },
    ({ rows }) => `Found ${rows.length} Google credit${rows.length === 1 ? "" : "s"}`,
  );
  for (const error of errors) io.log("warn", error);
  const open = rows.filter(
    ({ billing }) => !Object.values(credits).some((p) => p.billingAccount === billing),
  );
  const [first] = open;
  if (!first) return undefined;
  const pick = await io.select(
    "Which billing account is its credit applied to?",
    [
      ...open.map(({ email, credit, billing }) => ({
        value: billing,
        label: billing,
        hint: `${email} · ${amount(credit.remaining, credit.currency)} of ${amount(credit.granted, credit.currency)}`,
      })),
      { value: "skip", label: "Skip" },
    ],
    first.billing,
  );
  return pick === "skip" ? undefined : pick;
}

const API_ONLY = "api-only";

async function runCreditsWizard(
  io: InitIO,
  adapters: Record<AgentId, AgentAdapter>,
  fetchFn: typeof fetch,
  arg: string | undefined,
  sys: Sys,
): Promise<string> {
  const target = arg === undefined ? undefined : creditsOwner(arg);
  const prior = await readConfig();
  if (!Object.values(prior.agents).some((e) => e.consent)) {
    throw new Error("No subscriptions set up yet; run schmear init first.");
  }
  const claudes = await claudePlans(prior, adapters.claude);
  const emails = new Map(
    claudes.flatMap(({ account, email }) => (email ? [[instanceId("claude", account), email] as const] : [])),
  );
  const ctx = { fetchFn, sys, emails };
  const agys = consentedAccounts(prior, new Map(), "agy");
  const pooled = async (key: CreditKey, account: string) =>
    keyId(key, account) in ((await readConfig()).credits ?? {});

  if (target?.agent === "agy") {
    if (agys.length === 0) {
      throw new Error(
        "Antigravity is not set up in schmear; run schmear init and tick an Antigravity account.",
      );
    }
    if (!agys.some((a) => a.account === target.account))
      throw new Error(`agy@${target.account} is not a consented account`);
    if (await pooled("gemini-credits", target.account))
      throw new Error(`agy@${target.account} owns ${keyId("gemini-credits", target.account)} already`);
    await addPool(io, target, ctx);
    return "Ready.";
  }
  if (target !== undefined) {
    if (claudes.length === 0) {
      throw new Error("Claude Code is not set up in schmear; run schmear init and tick a Claude account.");
    }
    const { account } = target;
    const owner = claudes.find((a) => a.account === account);
    if (!owner) throw new Error(`claude@${account} is not a consented account`);
    if (owner.plan === undefined)
      throw new Error(`could not read claude@${account}'s plan; check \`claude auth status\``);
    if (planCredits(owner.plan) === undefined)
      throw new Error(`claude@${account}'s plan includes no API credits`);
    if (await pooled("claude-credits", account))
      throw new Error(`claude@${account} owns ${keyId("claude-credits", account)} already`);
    await addPool(io, { agent: "claude", ...owner }, ctx);
    return "Ready.";
  }
  for (;;) {
    const credits = (await readConfig()).credits ?? {};
    const free = (key: CreditKey, account: string) => !(keyId(key, account) in credits);
    const eligible = [
      ...claudes.flatMap(({ account, plan, email }) =>
        planCredits(plan) !== undefined && free("claude-credits", account)
          ? [
              {
                value: `claude@${account}`,
                label: `claude@${account} · ${planName(plan as string)} · $${planCredits(plan)} / month`,
                owner: { agent: "claude" as const, account, plan, email },
              },
            ]
          : [],
      ),
      ...agys.flatMap(({ account }) =>
        free("gemini-credits", account)
          ? [{ value: `agy@${account}`, label: `agy@${account}`, owner: { agent: "agy" as const, account } }]
          : [],
      ),
    ];
    const pick = await io.select(
      "Add API credits for which account?",
      [
        ...eligible.map(({ value, label }) => ({ value, label })),
        ...(claudes.length > 0 ? [{ value: API_ONLY, label: "API-only Claude org (name it)" }] : []),
        { value: "done", label: "Done" },
      ],
      eligible[0]?.value ?? "done",
    );
    if (pick === "done") return "Ready.";
    const picked = eligible.find((e) => e.value === pick);
    if (picked) {
      await addPool(io, picked.owner, ctx);
      continue;
    }
    const name = await io.text("Pool name", {
      detail: "The pool spends its org as claude-credits@<name>.",
      validate: (v) => {
        if (!parseCreditPool(keyId("claude-credits", v)))
          return 'use lowercase letters, digits and "-", up to 32';
        if (eligible.some((e) => e.value === `claude@${v}`))
          return `that name belongs to claude@${v}; pick it above`;
        if (claudes.some((a) => a.account === v))
          return `that name belongs to claude@${v}; pick another name`;
        return free("claude-credits", v) ? undefined : `${keyId("claude-credits", v)} already exists`;
      },
    });
    await addPool(io, { agent: "claude", account: name, apiOnly: true }, ctx);
  }
}

async function run(bin: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: HOST_CMD_TIMEOUT_MS });
    return { ok: true, output: `${stdout}${stderr}`.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() || e.message };
  }
}

async function readText(path: string): Promise<{ text: string; mode?: number }> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { text, mode: info.mode & 0o777 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { text: "" };
    }
    throw err;
  }
}

/** Writes `text` to `path` unless it already holds it; an error is returned, so one host's failure leaves the rest running. */
async function install(path: string, text: string): Promise<{ status: string } | { error: string }> {
  try {
    const prior = (await readText(path)).text;
    if (prior !== text) await writeAtomic(path, text, 0o644);
    return { status: prior === text ? "current" : prior === "" ? "installed" : "updated" };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

async function writeIfChanged(path: string, data: string): Promise<void> {
  if ((await readText(path)).text !== data) {
    await writeAtomic(path, data);
  }
}

/**
 * `claude mcp get` prints the entry Claude uses, with `Scope:`, `Command:`, `Args:` (space-joined) and
 * `Timeout: <n>ms` lines; it exits non-zero when absent.
 */
async function registerClaude(bin: string, entry: ServerCommand, notes: string[]): Promise<Outcome> {
  const timeout = TIMEOUT_S * 1000;
  const got = await run(bin, ["mcp", "get", "schmear"]);
  const field = (name: string) => new RegExp(`^\\s*${name}: (.*)$`, "m").exec(got.output)?.[1];
  const scope = got.ok ? (field("Scope") ?? "unscoped") : undefined;
  const user = scope !== undefined && /^user\b/i.test(scope);
  if (user) {
    if (
      field("Command") === entry.command &&
      field("Args") === entry.args.join(" ") &&
      field("Timeout") === `${timeout}ms`
    ) {
      return "unchanged";
    }
    await execFileAsync(bin, ["mcp", "remove", "-s", "user", "schmear"], { timeout: HOST_CMD_TIMEOUT_MS });
  } else if (scope !== undefined) {
    notes.push(`the ${scope} schmear entry shadows the user entry`);
    // `get` shows only the shadowing entry, so a user entry may or may not exist: remove it if it does.
    await run(bin, ["mcp", "remove", "-s", "user", "schmear"]);
  }
  const json = JSON.stringify({ type: "stdio", ...entry, timeout });
  await execFileAsync(bin, ["mcp", "add-json", "-s", "user", "schmear", json], {
    timeout: HOST_CMD_TIMEOUT_MS,
  });
  return user ? "updated" : "added";
}

/** `name` on PATH when it resolves to the file `actual`, else `actual`: Homebrew's unversioned symlinks survive upgrades, the Cellar paths they point into do not. */
async function onPathIfSame(name: string, actual: string): Promise<string> {
  const onPath = await findExecutableOnPath(name);
  return onPath && (await realpath(onPath)) === (await realpath(actual)) ? onPath : actual;
}

// Compare only the keys init owns, so user keys (`env`, `enabled`, `disabled`, …) never make an entry differ.
const sameTable = (parsed: unknown, table: Record<string, unknown>): boolean =>
  isRecord(parsed) &&
  !Array.isArray(parsed) &&
  Object.entries(table).every(([k, v]) => Object.hasOwn(parsed, k) && isDeepStrictEqual(parsed[k], v));

const TOML_HEADER = /^\s*\[\s*mcp_servers\.schmear\s*\]\s*(#.*)?$/;

const parsesAlone = (toml: string): boolean => {
  try {
    parseToml(toml);
    return true;
  } catch {
    return false;
  }
};

/** Appends `[mcp_servers.schmear]`, or rewrites only init's keys in it, as text, so every other line stays. */
async function registerToml(path: string, table: Record<string, unknown>): Promise<Outcome> {
  const { text, mode } = await readText(path);
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text);
  } catch (err) {
    throw new Error(`cannot parse ${path}: ${errorMessage(err)}`);
  }
  const servers = parsed.mcp_servers;
  const current = isRecord(servers) ? servers.schmear : undefined;
  if (sameTable(current, table)) {
    return "unchanged";
  }
  let next: string;
  if (current === undefined) {
    const block = `[mcp_servers.schmear]\n${stringifyToml(table)}`;
    next = `${text}${text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n"}${block}`;
  } else {
    const lines = text.split("\n");
    const start = lines.findIndex((line) => TOML_HEADER.test(line));
    if (start < 0) {
      throw new Error(
        `${path} defines mcp_servers.schmear without a [mcp_servers.schmear] header; edit it by hand`,
      );
    }
    const after = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
    let end = after < 0 ? lines.length : after;
    const missing: string[] = [];
    for (const [key, value] of Object.entries(table)) {
      const line = stringifyToml({ [key]: value }).trimEnd();
      const keyLine = new RegExp(`^\\s*${key}\\s*=`);
      const at = lines.findIndex((l, i) => i > start && i < end && keyLine.test(l));
      if (at < 0) {
        missing.push(line);
        continue;
      }
      // A value can span lines (a multi-line array): it ends at the first line where the key parses alone.
      let last = at;
      while (last < end - 1 && !parsesAlone(lines.slice(at, last + 1).join("\n"))) {
        last++;
      }
      lines.splice(at, last - at + 1, line);
      end -= last - at;
    }
    lines.splice(start + 1, 0, ...missing);
    next = lines.join("\n");
  }
  const check = parseToml(next).mcp_servers;
  const expected = { ...(isRecord(current) ? current : {}), ...table };
  if (!isRecord(check) || !isRecord(check.schmear) || !isDeepStrictEqual({ ...check.schmear }, expected)) {
    throw new Error(`rewriting ${path} would not yield the expected [mcp_servers.schmear]; edit it by hand`);
  }
  await writeAtomic(path, next, mode);
  return current === undefined ? "added" : "updated";
}

/** The objects from the root down `container` (`{}` where one is absent); undefined when one is not an object. */
function jsonChain(root: unknown, container: string[]): Record<string, unknown>[] | undefined {
  const chain: Record<string, unknown>[] = [];
  let node = root;
  for (let i = 0; ; i++) {
    if (!isRecord(node) || Array.isArray(node)) return undefined;
    chain.push(node);
    if (i === container.length) return chain;
    node = node[container[i] as string] === undefined ? {} : node[container[i] as string];
  }
}

/** The root of `chain` with its innermost container replaced by `servers`, every other key kept. */
const withServers = (
  chain: Record<string, unknown>[],
  container: string[],
  servers: Record<string, unknown>,
): Record<string, unknown> =>
  container.reduceRight((inner, key, i) => ({ ...chain[i], [key]: inner }), servers);

/** Writes `server` at `<container>.schmear` of a JSON config, keeping every other key. */
async function registerJson(
  path: string,
  container: string[],
  server: Record<string, unknown>,
): Promise<Outcome> {
  const { text, mode } = await readText(path);
  let parsed: unknown = {};
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`cannot parse ${path}: ${errorMessage(err)}`);
    }
  }
  const chain = jsonChain(parsed, container);
  if (!chain) {
    const shape = container.reduceRight((inner, key) => `{"${key}": ${inner}}`, "{...}");
    throw new Error(`${path}: expected ${shape}`);
  }
  const servers = chain.at(-1) as Record<string, unknown>;
  const current = servers.schmear;
  if (sameTable(current, server)) {
    return "unchanged";
  }
  const kept = isRecord(current) && !Array.isArray(current) ? current : {};
  const next = withServers(chain, container, { ...servers, schmear: { ...kept, ...server } });
  await writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`, mode);
  return current === undefined ? "added" : "updated";
}
