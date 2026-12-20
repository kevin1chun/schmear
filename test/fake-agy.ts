#!/usr/bin/env node
// Fake `agy`: --version, `login --status` (FAKE_AGY_EMAIL), `-p /usage --output-format json` (readAgyUsage), and
// `acp`, which runs fake-agent.ts with the script in FAKE_AGY_ACP_SCRIPT, or with FAKE_AGY_DAEMON set acts as the
// language server readAgyPlan polls.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2).join(" ");
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") {
  console.error("AGY_CLI_DISABLE_AUTO_UPDATE not true");
  process.exit(2);
}
if (process.env.FAKE_AGY_LOG) {
  appendFileSync(process.env.FAKE_AGY_LOG, `${args}\n`, "utf8");
}

if (args === "--version") {
  if (process.env.FAKE_AGY_VERSION_FAIL) {
    console.error("version check failed");
    process.exit(1);
  }
  process.stdout.write(`${process.env.FAKE_AGY_VERSION ?? "1.5.14"}\n`);
  process.exit(0);
}

if (args === "login --status") {
  const email = process.env.FAKE_AGY_EMAIL;
  process.stdout.write(email ? `Signed in as ${email} (Google OAuth).\n` : "Not signed in.\n");
  process.exit(0);
}

// FAKE_AGY_DAEMON: JSON { tier?: string, notReady?: number, noFile?: true, ignoreEof?: true }. Like agy, starts on the
// first request after `initialize` (not on initialize itself): serves GetUserStatus (the first `notReady` replies carry no tier) and writes its discovery file unless noFile;
// on stdin EOF removes the file and exits 0 unless ignoreEof.
if (args === "acp" && process.env.FAKE_AGY_DAEMON) {
  const opts = JSON.parse(process.env.FAKE_AGY_DAEMON);
  if (process.env.FAKE_AGY_PID) {
    writeFileSync(process.env.FAKE_AGY_PID, String(process.pid), "utf8");
  }
  const dir = join(process.env.HOME ?? "", ".gemini", "antigravity-cli", "daemon");
  let file = "";
  let served = 0;
  const server = createServer((req, res) => {
    const ok =
      req.method === "POST" &&
      req.url === "/exa.language_server_pb.LanguageServerService/GetUserStatus" &&
      req.headers["x-codeium-csrf-token"] === "fake-csrf" &&
      req.headers["connect-protocol-version"] === "1";
    served++;
    res.writeHead(ok ? 200 : 403, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        ok && served > (opts.notReady ?? 0) && opts.tier
          ? { userStatus: { userTier: { id: "g1-pro-tier", name: opts.tier } } }
          : { message: "You are not logged into Antigravity." },
      ),
    );
  });
  const lines = createInterface({ input: process.stdin });
  let initialized = false;
  let started = false;
  lines.on("line", (line) => {
    const method = JSON.parse(line).method;
    if (method === "initialize") {
      initialized = true;
      return;
    }
    if (initialized && !started && !opts.noFile) {
      started = true;
      server.listen(0, "127.0.0.1", () => {
        const port = (server.address() as AddressInfo).port;
        mkdirSync(dir, { recursive: true });
        file = join(dir, `cli_${port}.json`);
        writeFileSync(
          file,
          JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: "fake-csrf" }),
          "utf8",
        );
      });
    }
  });
  lines.on("close", () => {
    if (opts.ignoreEof) {
      return;
    }
    if (file) {
      rmSync(file, { force: true });
    }
    process.exit(0);
  });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
} else if (args === "acp") {
  process.argv[2] = process.env.FAKE_AGY_ACP_SCRIPT ?? "{}";
  await import("./fake-agent.ts");
  await new Promise(() => {});
} else if (args !== "-p /usage --output-format json") {
  console.error(`unexpected invocation: ${args}`);
  process.exit(2);
}

if (process.env.FAKE_AGY_INSPECT) {
  const probe = (cmd: string, cmdArgs: string[]) => {
    const res = spawnSync(cmd, cmdArgs, { stdio: "ignore" });
    return { status: res.status, error: res.error ? res.error.message : null };
  };
  const pathHead = (process.env.PATH ?? "").split(delimiter)[0] ?? "";
  writeFileSync(
    process.env.FAKE_AGY_INSPECT,
    JSON.stringify({
      cwd: process.cwd(),
      pathHead: pathHead ? realpathSync(pathHead) : "",
      browser: process.env.BROWSER ?? "",
      browserDir: process.env.BROWSER ? realpathSync(dirname(process.env.BROWSER)) : "",
      open: probe("open", ["https://example.com"]),
      xdgOpen: probe("xdg-open", ["https://example.com"]),
      browserExec: process.env.BROWSER ? probe(process.env.BROWSER, ["https://example.com"]) : null,
    }),
    "utf8",
  );
}

if (process.env.FAKE_AGY_FAIL) {
  console.error("FAKE_AGY_SECRET_STDERR");
  process.exit(1);
}
if (process.env.FAKE_AGY_PID) {
  writeFileSync(process.env.FAKE_AGY_PID, String(process.pid), "utf8");
}
if (process.env.FAKE_AGY_HANG) {
  if (process.env.FAKE_AGY_IGNORE_TERM) {
    process.on("SIGTERM", () => {});
  }
  setInterval(() => {}, 1000);
} else if (process.env.FAKE_AGY_BG_PID) {
  const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "inherit", "ignore"],
  });
  bg.unref();
  writeFileSync(process.env.FAKE_AGY_BG_PID, String(bg.pid), "utf8");
  process.stdout.write(readFileSync(process.env.FAKE_AGY_OUT ?? "", "utf8"));
} else {
  process.stdout.write(readFileSync(process.env.FAKE_AGY_OUT ?? "", "utf8"));
}
