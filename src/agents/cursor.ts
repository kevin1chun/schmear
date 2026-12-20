import { homedir } from "node:os";
import { join } from "node:path";
import { workerEnv } from "../acp.ts";
import { cycleBounds } from "../state.ts";
import type { AgentAdapter, AgentPool, AgentReading, Lane, LaunchSpec, WorkerFailure } from "../types.ts";
import { DETECT_TIMEOUT_MS, errorMessage, execFileAsync, firstLine, isRecord, unreadable } from "../util.ts";

const SECURITY_BIN = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 1_500;
const STATUS_TIMEOUT_MS = 10_000;
const API_TIMEOUT_MS = 8_000;
const DASHBOARD_BASE = "https://api2.cursor.sh/aiserver.v1.DashboardService";
const QUOTA_RE =
  /upgrade your plan to continue|you(?:'ve| have) (?:reached|hit) your (?:usage|spend) limit|out of (?:credits|usage)/i;
const FAIL_REPLY_RE =
  /^\s*(Upgrade your plan to continue|You(?:'ve| have) reached your (?:usage|spend) limit.*)\s*$/i;

/** `~/.cursor`. */
export const cursorConfigDir = (env?: Record<string, string>): string =>
  join(env?.HOME || process.env.HOME || homedir(), ".cursor");

export function parseCursorStatus(stdout: string): { email: string; teamId?: number } | undefined {
  const emailMatch = /Logged in as\s+(\S+)/i.exec(stdout);
  if (!emailMatch) return undefined;
  const teamMatch = /Team:\s+([^\n(]+)(?:\(id\s+(\d+)\))?/i.exec(stdout);
  const email = emailMatch[1];
  const teamId = teamMatch?.[2] ? Number(teamMatch[2]) : undefined;
  return { email, ...(teamId && Number.isFinite(teamId) ? { teamId } : {}) };
}

export function parseCursorTeamSpend(
  spendData: unknown,
  planData: unknown,
  email: string,
  now: number,
): AgentPool | null {
  const members =
    isRecord(spendData) && Array.isArray(spendData.teamMemberSpend) ? spendData.teamMemberSpend : [];
  const me = members.find(
    (m) => isRecord(m) && typeof m.email === "string" && m.email.toLowerCase() === email.toLowerCase(),
  ) as Record<string, unknown> | undefined;
  if (!me) return null;
  const spendCents = typeof me.overallSpendCents === "number" ? me.overallSpendCents : undefined;
  const limitDollars =
    typeof me.effectivePerUserLimitDollars === "number"
      ? me.effectivePerUserLimitDollars
      : typeof me.monthlyLimitDollars === "number"
        ? me.monthlyLimitDollars
        : undefined;
  if (spendCents === undefined || limitDollars === undefined || !(limitDollars > 0)) return null;
  const usedUsd = spendCents / 100;
  const leftUsd = Math.max(0, limitDollars - usedUsd);
  const remaining = Math.max(0, Math.min(1, leftUsd / limitDollars));
  const cycle = cycleBounds(now, 1);
  const planEndRaw =
    isRecord(planData) && isRecord(planData.planInfo)
      ? Number(planData.planInfo.billingCycleEnd)
      : Number.NaN;
  const resetsAt = Number.isFinite(planEndRaw) && planEndRaw > now ? planEndRaw : cycle.end;
  return {
    id: "cursor",
    agent: "cursor",
    keys: ["cursor"],
    windows: [{ kind: "period", remaining, resetsAt, periodHours: cycle.periodHours }],
    unmetered: true,
    usd: { left: leftUsd, granted: limitDollars, spentMonth: usedUsd },
  };
}

async function readCursorKeychainToken(platform = process.platform): Promise<string | undefined> {
  if (platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync(
      SECURITY_BIN,
      ["find-generic-password", "-s", "cursor-access-token", "-w"],
      { timeout: SECURITY_TIMEOUT_MS },
    );
    const token = stdout.trim();
    return token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

async function fetchDashboard(
  token: string,
  method: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const res = await fetch(`${DASHBOARD_BASE}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
  return res.json();
}

export async function readCursorUsage(
  bin: string,
  env?: Record<string, string>,
  readToken: () => Promise<string | undefined> = readCursorKeychainToken,
): Promise<AgentReading> {
  const fetchedAt = Date.now();
  try {
    const { stdout } = await execFileAsync(bin, ["status"], {
      env: workerEnv(env),
      timeout: STATUS_TIMEOUT_MS,
    });
    const status = parseCursorStatus(stdout);
    if (!status) {
      return unreadable("cursor", "cursor-agent is not signed in (run `cursor-agent login`)", [], fetchedAt);
    }
    const warnings: string[] = [];
    if (status.teamId !== undefined && status.email) {
      const token = await readToken();
      if (!token) {
        warnings.push("cursor team spend unread: no `cursor-access-token` Keychain item (or not macOS)");
      } else {
        try {
          const [spendData, planData] = await Promise.all([
            fetchDashboard(token, "GetTeamSpend", { teamId: status.teamId, search: status.email }),
            fetchDashboard(token, "GetPlanInfo", {}),
          ]);
          const pool = parseCursorTeamSpend(spendData, planData, status.email, fetchedAt);
          if (pool) {
            return { agent: "cursor", fetchedAt, pools: [pool], warnings: [], source: "dashboard" };
          }
          warnings.push(`cursor team spend unread: no spend row for ${status.email}`);
        } catch (err) {
          warnings.push(`cursor team spend unread: ${errorMessage(err)}`);
        }
      }
    }
    const pool: AgentPool = {
      id: "cursor",
      agent: "cursor",
      keys: ["cursor"],
      windows: [{ kind: "period", remaining: 1, resetsAt: null, periodHours: 168 }],
      unmetered: true,
    };
    return { agent: "cursor", fetchedAt, pools: [pool], warnings, source: "unmetered" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    const line = firstLine(e.stdout ?? "") || firstLine(e.stderr ?? "") || errorMessage(err);
    return unreadable("cursor", `cursor-agent status failed: ${line}`, [], fetchedAt);
  }
}

export const cursorAdapter: AgentAdapter = {
  id: "cursor",

  isClient(clientName: string): boolean {
    return /cursor/i.test(clientName);
  },

  async find(
    bin: string,
    env?: Record<string, string>,
  ): Promise<{ version: string; plan?: string; email?: string } | { error: string }> {
    try {
      const { stdout } = await execFileAsync(bin, ["about", "--format", "json"], {
        env: workerEnv(env),
        timeout: DETECT_TIMEOUT_MS,
      });
      const about: unknown = JSON.parse(stdout);
      const field = (key: string): string | undefined => {
        const v = isRecord(about) ? about[key] : undefined;
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const email = field("userEmail");
      if (!email) return { error: "cursor-agent is not signed in (run `cursor-agent login`)" };
      const version = field("cliVersion");
      if (!version) return { error: "cursor-agent about reported no cliVersion" };
      const plan = field("subscriptionTier");
      return { version, ...(plan ? { plan } : {}), email };
    } catch (err) {
      return { error: errorMessage(err) };
    }
  },

  readUsage(bin: string, env?: Record<string, string>): Promise<AgentReading> {
    return readCursorUsage(bin, env);
  },

  async launch(lane: Lane, _cwd: string, bin: string, env?: Record<string, string>): Promise<LaunchSpec> {
    return {
      command: bin,
      args: ["acp"],
      env: workerEnv(env),
      // cursor-agent ACP encodes effort inside the model id (e.g. `claude-opus-5-5[context=300k,effort=medium,fast=false]`)
      // and has no separate `thought_level` config option.
      config: { mode: "agent", model: lane.model },
      failReply: FAIL_REPLY_RE,
    };
  },

  classifyFailure(f: WorkerFailure): "quota" | "failed" {
    return QUOTA_RE.test(f.message) ? "quota" : "failed";
  },
};
