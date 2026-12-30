// Real E2E: compiled rat-service / rat-chat -> real rat-rex-owner -> scripted
// ACP agent, on a private Rex server. Scenarios use separate sessions, so they
// run side by side.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findChromiumExecutable, loadPlaywright } from "./e2e-support.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const OWNER = process.env.RAT_E2E_OWNER ?? path.join(REPO, "rust/rat-core/target/release/rat-rex-owner");
const SERVICE = path.join(REPO, "packages/rat-chat/dist/rat-service");
const CHAT = path.join(REPO, "packages/rat-chat/dist/rat-chat");
const AGENT = path.join(HERE, "fixtures/real-acp-agent.py");
// Owners fsync each prompt; a loaded CI disk can stall for seconds.
const WAIT_MS = 45_000;

const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
fs.mkdirSync(cacheHome, { recursive: true });
// Short name: macOS limits a unix socket path to about 104 characters.
const root = fs.mkdtempSync(path.join(cacheHome, "rcsvc-"));
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(label, fn, ms = WAIT_MS) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) {
      throw new Error(`Timed out: ${label}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
    }
    await sleep(40);
  }
}

function start(bin, args, env, cwd = root) {
  const proc = spawn(bin, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  proc.log = "";
  proc.stdout.on("data", (d) => (proc.log += d));
  proc.stderr.on("data", (d) => (proc.log += d));
  procs.push(proc);
  return proc;
}

const exited = (proc) => proc.exitCode !== null || proc.signalCode !== null;

async function firstJson(proc) {
  return until("startup JSON", () => {
    const line = proc.log.split("\n").find((l) => l.startsWith("{") && l.endsWith("}"));
    if (!line && exited(proc)) throw new Error(`exited ${proc.exitCode}: ${proc.log}`);
    return line && JSON.parse(line);
  });
}

function api(base, headers) {
  const call = async (method, route, body) => {
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    get: (route) => call("GET", route),
    post: (route, body) => call("POST", route, body),
    async stream(route) {
      const abort = new AbortController();
      const res = await fetch(base + route, { headers, signal: abort.signal });
      assert.equal(res.status, 200);
      const stream = { frames: [], last: null, close: () => abort.abort() };
      void (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop();
          for (const part of parts) {
            const data = part.split("\n").find((l) => l.startsWith("data: "));
            if (data) stream.frames.push((stream.last = JSON.parse(data.slice(6))));
          }
        }
      })().catch(() => {});
      return stream;
    },
  };
}

const liveText = (s) =>
  (s?.turn?.events ?? []).filter((e) => e.kind === "assistant_text").map((e) => e.text).join("");
const idle = (s) => s.pending === null && !s.turn?.active;

function session(client, id) {
  const base = `/v1/sessions/${id}`;
  const self = {
    id,
    state: async () => (await client.get(`${base}/state`)).body,
    stream: () => client.stream(`${base}/events`),
    send: (text, extra = {}) => client.post(`${base}/send`, { text, ...extra }),
    act: (action, body) => client.post(`${base}/${action}`, body),
    settled: (turns) =>
      until(`${turns} turns in ${id}`, async () => {
        const s = await self.state();
        return s.history?.length === turns && idle(s) && s;
      }),
    async ask(text, turns) {
      const sent = await self.send(text);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      return self.settled(turns);
    },
    async offered() {
      return until(`offer in ${id}`, async () => {
        const s = await self.state();
        return s.offers?.length > 0 && s;
      });
    },
    answer: (s, option) => {
      const offer = s.offers.find((o) => o.option_id === option);
      return self.act("permission", {
        turn_id: offer.turn_id,
        permission_id: offer.permission_id,
        option_id: option,
        revision: s.revision,
      });
    },
  };
  return self;
}

const env = {
  ...process.env,
  HOME: path.join(root, "h"),
  XDG_DATA_HOME: path.join(root, "d"),
  XDG_CACHE_HOME: path.join(root, "c"),
  XDG_STATE_HOME: path.join(root, "st"),
  XDG_CONFIG_HOME: path.join(root, "cfg"),
  TMPDIR: path.join(root, "t"),
  REX_SERVER: `unix://${root}/rex.sock`,
};
for (const key of ["REX_BLOCK", "REX_SESSION", "RAT_REX_OWNER", "RAT_ORIGIN_BLOCK", "RAT_TURN_IDLE_SECS"]) delete env[key];

let rexSession = "";
const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim();
const agent = (id, ...args) => ({ id, label: id, command: [python, AGENT, ...args] });

async function startService(name, extraEnv = {}) {
  const sessions = path.join(root, name);
  const proc = start(
    SERVICE,
    ["start", "--port", "0", "--owner", OWNER, "--presets", path.join(root, "presets.json"), "--sessions-dir", sessions,
      "--config", path.join(root, `${name}.json`)],
    { ...env, ...extraEnv },
  );
  const info = await firstJson(proc);
  const client = api(info.url, { authorization: `Bearer ${info.token}`, "content-type": "application/json" });
  return {
    proc,
    info,
    client,
    sessions,
    async create(preset = "ok") {
      const res = await client.post("/v1/sessions", { preset_id: preset, cwd: root });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return session(client, res.body.session.id);
    },
  };
}

const ownerPid = (dir) => {
  const out = spawnSync("pgrep", ["-f", `${OWNER} ${dir} `], { encoding: "utf8" }).stdout.trim();
  return out ? Number(out.split("\n")[0]) : null;
};

const scenarios = {
  async "SSE resume, racing sends and stop"({ svc }) {
    const s = await svc.create();
    const first = await s.stream();
    assert.equal((await s.send("PACE 25 120")).status, 202);
    await until("first chunks", () => liveText(first.last).includes("C4 "));
    first.close();
    const seen = liveText(first.last);
    const second = await s.stream();
    await until("resumed frame", () => second.last);
    assert.ok(liveText(second.frames[0]).startsWith(seen), "resume must not lose text already shown");
    const done = await s.settled(1);
    assert.equal(done.history[0].reply, Array.from({ length: 25 }, (_, i) => `C${i} `).join(""));

    const revision = done.revision;
    const race = await Promise.all([s.send("PACE 80 100", { revision }), s.send("PACE 80 100", { revision })]);
    assert.deepEqual(race.map((r) => r.status).sort(), [202, 409]);
    const live = await until("live turn", () => second.last.turn?.active && liveText(second.last).includes("C1 ") && second.last);
    assert.equal((await s.act("stop", { turn_id: live.turn.id, revision: live.revision })).status, 202);
    const stopped = await s.settled(2);
    assert.deepEqual([stopped.submission, stopped.blocked], ["stopped", false]);
    assert.match((await s.ask("after stop", 3)).history[2].reply, /after stop/);
    second.close();
  },

  async "permissions reach a client on the host stream only"({ svc }) {
    const host = await svc.client.stream("/v1/events");
    const s = await svc.create();
    await s.send("PERMISSION_APPROVE");
    await until("permission_requested", () =>
      host.frames.some((f) => f.type === "permission_requested" && f.session.id === s.id));
    const asked = await s.offered();
    const answers = await Promise.all([s.answer(asked, "allow-once"), s.answer(asked, "allow-once")]);
    assert.deepEqual(answers.map((r) => r.status).sort(), [202, 409]);
    assert.match((await s.settled(1)).history[0].reply, /APPROVED_TOOL_OK/);
    await s.send("PERMISSION_DENY");
    assert.equal((await s.answer(await s.offered(), "reject-once")).status, 202);
    assert.match((await s.settled(2)).history[1].reply, /DENIED_TOOL_OK/);
    host.close();
  },

  async "an agent error is recorded and the chat goes on"({ svc }) {
    const s = await svc.create();
    const failed = await s.ask("RPC_ERROR", 1);
    assert.match(failed.history[0].reply, /PARTIAL_REPLY[^]*model overloaded, try again/);
    assert.equal(failed.blocked, false);
    assert.match((await s.ask("retry please", 2)).history[1].reply, /retry please/);
  },

  async "an agent that exits between turns is brought back"({ svc }) {
    const s = await svc.create();
    await s.ask("EXIT_AFTER_REPLY", 1);
    await sleep(1_500);
    const next = await s.ask("are you there", 2);
    assert.deepEqual([next.history[0].reply, next.blocked], ["LAST_WORDS", false]);
    assert.match(next.history[1].reply, /are you there/);
  },

  async "a turn cut short by a crash does not lose the chat"({ svc }) {
    const s = await svc.create();
    const died = await s.ask("EXIT_DURING_REPLY", 1);
    assert.match(died.history[0].reply, /^HALF_DONE\s+\[The agent stopped before/);
    assert.equal(died.blocked, false);
    assert.match((await s.ask("new agent", 2)).history[1].reply, /new agent/);

    await s.send("HANG");
    await until("running turn", async () => liveText(await s.state()).includes("HANGING"));
    process.kill(ownerPid(path.join(svc.sessions, s.id)), "SIGKILL");
    const resumed = await s.act("resume");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const next = await s.ask("new owner", 4);
    assert.match(next.history[2].reply, /^\[This turn was interrupted/);
    assert.match(next.history[3].reply, /new owner/);
  },

  async "saved chats stay searchable after their owner exits"({ svc }) {
    const s = await svc.create();
    await s.ask("find the xylophone", 1);
    const state = await s.ask("and then the zither", 2);
    const find = async (words) =>
      (await svc.client.get(`/v1/search?q=${encodeURIComponent(words)}`)).body.results.find((r) => r.session.id === s.id);
    assert.equal((await find("XYLOPHONE")).hits.at(-1).turn, 0);
    process.kill(ownerPid(path.join(svc.sessions, s.id)), "SIGKILL");
    assert.equal((await find("then zither")).hits[0].turn, 1);
    const page = (await svc.client.get(`/v1/sessions/${s.id}/history`)).body;
    assert.deepEqual(page, { from: 0, total: 2, turns: state.history.map(({ prompt, reply }) => ({ prompt, reply })) });
  },

  async "a dead session is resumed with its agent session and history"() {
    let svc = await startService("resume");
    const s = await svc.create();
    const before = await s.ask("before the crash", 1);
    const stream = await s.stream();
    const dir = path.join(svc.sessions, s.id);
    process.kill(ownerPid(dir), "SIGKILL");
    await until("disconnect notice", () => /disconnected/i.test(stream.last?.status ?? ""));
    const answers = await Promise.all([s.act("resume"), s.act("resume")]);
    assert.deepEqual(answers.map((r) => r.status), [200, 200], JSON.stringify(answers.map((r) => r.body.error)));
    assert.equal(answers[0].body.session.acp_session_id, before.session);
    await until("recovered stream", () => stream.last.status === "Ready");
    stream.close();
    assert.match((await s.ask("after the crash", 2)).history[1].reply, /after the crash/);

    // After a restart the service may run in another pane. The chat still belongs to its own.
    process.kill(ownerPid(dir), "SIGKILL");
    svc.proc.kill("SIGTERM");
    await until("service exit", () => exited(svc.proc));
    const pane = spawnSync("rex", ["--autostart=false", "--timeout", "5s", "-S", env.REX_SERVER, "run", "-s", rexSession,
      "--keep-open", "--json", "--", "/bin/sleep", "600"], { env, encoding: "utf8" });
    assert.equal(pane.status, 0, pane.stderr);
    svc = await startService("resume", { REX_BLOCK: JSON.parse(pane.stdout).block_ids[0] });
    const again = session(svc.client, s.id);
    const resumed = await again.act("resume");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.session.location.block_id, env.REX_BLOCK);
    assert.match((await again.ask("from another pane", 3)).history[2].reply, /from another pane/);
  },

  async "a killed owner ends the turn on open streams"({ svc }) {
    const s = await svc.create();
    const stream = await s.stream();
    await s.send("HANG");
    await until("running turn", () => stream.last?.turn?.active && liveText(stream.last).includes("HANGING"));
    process.kill(ownerPid(path.join(svc.sessions, s.id)), "SIGKILL");
    await until("ended turn", () => stream.last.turn?.active === false && stream.last.pending === null, 10_000);
    assert.match(stream.last.status, /disconnected|unconfirmed/i);
    stream.close();
  },

  async "startup failures are explained and leave nothing behind"({ svc }) {
    for (const [preset, reason] of [["refuses", /exited/], ["missing", /exited/]]) {
      const res = await svc.client.post("/v1/sessions", { preset_id: preset, cwd: root });
      assert.equal(res.status, 503);
      assert.match(res.body.error, reason);
      assert.match(res.body.error, /ACP agent request failed/);
    }
    // Longer than the 5 s owner request timeout.
    const slow = await svc.create("slow");
    assert.match((await slow.ask("slow hello", 1)).history[0].reply, /slow hello/);
    const listed = (await svc.client.get("/v1/sessions")).body.sessions;
    assert.ok(listed.every((x) => x.active), `ghost sessions: ${JSON.stringify(listed.map((x) => [x.name, x.status]))}`);
    assert.deepEqual(listed.map((x) => x.id).sort(), fs.readdirSync(svc.sessions).sort());
  },

  async "a failed create can be retried in the same directory"() {
    const dir = path.join(root, "retry");
    const bad = start(OWNER, [dir, "create", python, AGENT, "--fail-new"], env);
    await until("failed create", () => exited(bad));
    assert.notEqual(bad.exitCode, 0);
    start(OWNER, [dir, "create", python, AGENT], env);
    await until("retried create", () => fs.existsSync(path.join(dir, "journal")) && fs.statSync(path.join(dir, "journal")).size > 0);
  },

  async "only a silent agent hits the idle limit"() {
    const svc = await startService("idle", { RAT_TURN_IDLE_SECS: "3" });
    const [busy, asking, silent] = await Promise.all([svc.create(), svc.create(), svc.create()]);
    await Promise.all([
      (async () => assert.match((await busy.ask("PACE 25 200", 1)).history[0].reply, /C24 $/))(),
      (async () => {
        await asking.send("PERMISSION_APPROVE");
        const asked = await asking.offered();
        await sleep(4_500);
        assert.equal((await asking.answer(asked, "allow-once")).status, 202);
        assert.match((await asking.settled(1)).history[0].reply, /APPROVED_TOOL_OK/);
      })(),
      (async () => {
        await silent.send("HANG");
        const ended = await silent.settled(1);
        assert.match(ended.history[0].reply, /^HANGING\s+\[The agent stopped responding/);
        assert.equal(ended.blocked, false);
        assert.match((await silent.ask("still there", 2)).history[1].reply, /still there/);
      })(),
    ]);
  },

  async "a restarted service keeps running turns and large histories"() {
    let svc = await startService("restart");
    const [big, live, asking] = await Promise.all([svc.create(), svc.create(), svc.create()]);
    // Ten turns of 900 KB: more than one 8 MiB owner reply can carry.
    for (let turn = 1; turn <= 10; turn += 1) await big.ask("BIG 900000", turn);
    await live.ask("earlier", 1);
    // More chunks than the owner queues, so a reader that starts late needs the whole reply.
    await live.send("PACE 400 25");
    await asking.send("PERMISSION_APPROVE");
    await asking.offered();
    await until("live turn", async () => liveText(await live.state()).includes("C150 "));
    svc.proc.kill("SIGTERM");
    await until("service exit", () => exited(svc.proc));

    svc = await startService("restart");
    const at = (s) => session(svc.client, s.id);
    const joined = await until("rejoined turn", async () => {
      const s = await at(live).state();
      return s.turn?.active && s;
    });
    assert.deepEqual(joined.history.map((t) => t.prompt), ["earlier"]);
    assert.match(liveText(joined), /^C0 C1 [^]*C150 /);
    assert.equal((await at(big).settled(10)).history.every((t) => t.reply.length === 900_000), true);
    const asked = await at(asking).offered();
    assert.equal((await at(asking).answer(asked, "allow-once")).status, 202);
    assert.match((await at(asking).settled(1)).history[0].reply, /APPROVED_TOOL_OK/);
    assert.match((await at(live).settled(2)).history[1].reply, /^C0 [^]*C399 $/);
  },

  async "the browser paints a reply while it streams"({ browser }) {
    const dir = path.join(root, "ui");
    start(OWNER, [dir, "create", python, AGENT], env);
    await until("owner", () => fs.existsSync(path.join(dir, "journal")) && fs.statSync(path.join(dir, "journal")).size > 0);
    const info = await firstJson(start(CHAT, ["serve", dir, "--owner", OWNER], env));
    const page = await (await browser.newContext()).newPage();
    await page.goto(info.url);
    const input = page.locator("textarea");
    await input.waitFor();
    await input.fill("PACE 8 600");
    await input.press("Enter");
    const counts = new Set();
    await until("finished reply", async () => {
      const text = await page.evaluate(() => document.body.innerText);
      const painted = (text.match(/\bC\d\b/g) ?? []).length;
      if (painted > 0) counts.add(painted);
      return painted === 8;
    });
    assert.ok(counts.size >= 4, `reply must grow on screen; saw only ${[...counts]} of 8 chunks`);

    // A lost owner must not leave the page on a running turn.
    await until("send enabled", async () => (await page.evaluate(() => document.body.innerText)).includes("Turn complete"));
    await input.fill("HANG");
    await input.press("Enter");
    await until("hanging turn", async () => (await page.evaluate(() => document.body.innerText)).includes("HANGING"));
    process.kill(ownerPid(dir), "SIGKILL");
    await until("disconnect notice", async () =>
      /disconnected|unconfirmed/i.test(await page.locator('[role="status"]').first().innerText()), 10_000);
  },
};

async function main() {
  for (const bin of [OWNER, SERVICE, CHAT]) assert.ok(fs.existsSync(bin), `Build ${bin} first (scripts/e2e-real does)`);
  for (const dir of ["h", "t"]) fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, "init.lua"), "");
  fs.writeFileSync(
    path.join(root, "presets.json"),
    JSON.stringify([agent("ok"), agent("slow", "--start-delay", "6"), agent("refuses", "--fail-new"),
      { id: "missing", label: "missing", command: ["/nonexistent/agent"] }]),
  );
  start("rex", ["server", "run", "--listen", env.REX_SERVER, "--state-dir", path.join(root, "rex"), "--restore=false",
    "--config", path.join(root, "init.lua"), "--no-fs"], env);
  await until("rex server", () => fs.existsSync(path.join(root, "rex.sock")));
  const created = await until("rex session", () => {
    const res = spawnSync("rex", ["--autostart=false", "--timeout", "5s", "-S", env.REX_SERVER, "new", "svc-e2e", "--json",
      "--shell=none", "--", "/bin/sleep", "600"], { env, encoding: "utf8" });
    if (res.status !== 0) throw new Error(res.stderr);
    return JSON.parse(res.stdout);
  });
  env.REX_BLOCK = created.initial_windows[0].block_ids[0];
  rexSession = created.session_id;

  const only = process.argv[2];
  const picked = Object.entries(scenarios).filter(([name]) => !only || name.includes(only));
  const browser = picked.some(([name]) => name.includes("browser"))
    ? await loadPlaywright().chromium.launch({ headless: true, executablePath: findChromiumExecutable() })
    : null;
  const svc = await startService("main");
  let failures = 0;
  const run = async ([name, scenario]) => {
    const began = Date.now();
    try {
      await scenario({ svc, browser });
      console.log(`PASS ${name} (${((Date.now() - began) / 1000).toFixed(1)}s)`);
    } catch (err) {
      failures += 1;
      console.error(`FAIL ${name}\n${err.stack}`);
    }
  };
  // The ghost-session check compares the whole list, so it waits its turn.
  const alone = picked.filter(([name]) => name.startsWith("startup failures"));
  const queue = picked.filter((entry) => !alone.includes(entry));
  try {
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (queue.length > 0) await run(queue.shift());
    }));
    const rotated = spawnSync(SERVICE, ["token", "--rotate", "--config", path.join(root, "main.json")], { env, encoding: "utf8" });
    assert.equal(rotated.status, 0, rotated.stderr);
    assert.equal((await svc.client.get("/v1/health")).status, 401, "a rotated token must stop working at once");
    const fresh = api(svc.info.url, { authorization: `Bearer ${JSON.parse(rotated.stdout).token}`, "content-type": "application/json" });
    assert.equal((await fresh.get("/v1/health")).status, 200);
    console.log("PASS token rotation applies to the running service");
    if (alone.length > 0) await run([alone[0][0], async () => alone[0][1]({ svc: await startService("startup") })]);
  } finally {
    await browser?.close();
  }
  return failures;
}

let failures = 1;
try {
  failures = await main();
} catch (err) {
  console.error(err.stack);
} finally {
  // Owners are detached from the service on purpose, so stop them by path.
  spawnSync("pkill", ["-TERM", "-f", `${OWNER} ${root}/`]);
  for (const proc of procs.reverse()) if (!exited(proc)) proc.kill("SIGTERM");
  await sleep(500);
  for (const proc of procs) if (!exited(proc)) proc.kill("SIGKILL");
  if (failures === 0) fs.rmSync(root, { recursive: true, force: true });
  else console.error(`Kept ${root} for inspection.`);
}
console.log(failures === 0 ? "SERVICE_E2E_OK" : `SERVICE_E2E_FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
