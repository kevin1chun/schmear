import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { Ask } from "../types.ts";
import { errorMessage, isRecord, truncate } from "../util.ts";

function namedPaths(req: RequestPermissionRequest): string[] {
  const paths = (req.toolCall.locations ?? []).map((l) => l.path);
  for (const c of req.toolCall.content ?? []) {
    if (c.type === "diff") {
      paths.push(c.path);
    }
  }
  return [...new Set(paths)];
}

const MAX_DETAIL_CHARS = 1500;
const MAX_LABEL_CHARS = 300;

/** Control, bidi and other invisible characters as `\u{…}`, so a worker cannot hide or restyle what the user approves. */
const visible = (text: string): string =>
  text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${(c.codePointAt(0) as number).toString(16)}}`);

/** What the call would do: its raw input, else the text and new file contents it shows. */
function detail(req: RequestPermissionRequest): string {
  const { rawInput, content } = req.toolCall;
  const shown =
    rawInput !== undefined && rawInput !== null
      ? rawInput
      : (content ?? []).flatMap((c): unknown[] =>
          c.type === "diff"
            ? [{ path: c.path, newText: c.newText }]
            : c.type === "content" && c.content.type === "text"
              ? [c.content.text]
              : [],
        );
  const text = isRecord(shown) || Array.isArray(shown) ? JSON.stringify(shown) : String(shown);
  return text === "[]" || text === "{}" ? "" : `\n${truncate(visible(text), MAX_DETAIL_CHARS)}`;
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

function rejection(req: RequestPermissionRequest): RequestPermissionResponse {
  const reject = req.options.filter((o) => o.kind === "reject_once");
  const option = reject.find((o) => o.optionId === "decline") ?? reject[0];
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : CANCELLED;
}

export async function permit(
  req: RequestPermissionRequest,
  turn: AbortSignal,
  ctx: { who: string; ask?: Ask; note(text: string): void },
): Promise<RequestPermissionResponse> {
  const { kind, title } = req.toolCall;
  const paths = namedPaths(req);
  const label = (text: string) => truncate(visible(text), MAX_LABEL_CHARS);
  const where = paths.length > 0 ? `: ${label(paths.join(", "))}` : "";
  const what = `${label(title ?? "a tool call")} (${kind ?? "other"}${where})`;
  let answer: RequestPermissionResponse;

  if (!ctx.ask) {
    if (!turn.aborted) {
      ctx.note(`permission declined (driver cannot prompt): ${what}`);
    }
    answer = rejection(req);
  } else {
    const message = `${ctx.who} asks: ${what}${detail(req)}`;
    try {
      const optionId = await ctx.ask(message, req.options, turn);
      answer = optionId === undefined ? rejection(req) : { outcome: { outcome: "selected", optionId } };
    } catch (err) {
      if (!turn.aborted) {
        ctx.note(`permission prompt failed: ${errorMessage(err)}; rejected`);
      }
      answer = rejection(req);
    }
  }
  return turn.aborted ? CANCELLED : answer;
}
