import { afterEach, describe, expect, test } from "bun:test";
import { parseCliArgs } from "../src/cli";
import type { ChatStateSnapshot } from "../src/server";
import {
  parseTerminalCaptureToHistory,
  MIRROR_UNAVAILABLE_STATUS,
  RexTerminalMirrorTransport,
  sanitizeMirrorText,
  startMirrorBridgeServer,
  stripAnsi,
  type MirrorTranscript,
  type MirrorTransport,
} from "../src/tui-mirror";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("Live TUI Mirror (tui-mirror)", () => {
  test("stripAnsi and parseTerminalCaptureToHistory parse prompt turns, trailing prompts, and plain captures", () => {
    const ansi = "\x1b[32m❯ First prompt\x1b[0m\r\nFirst reply line 1\r\nFirst reply line 2\r\n❯ Second prompt\r\n";
    expect(stripAnsi(ansi)).toBe("❯ First prompt\r\nFirst reply line 1\r\nFirst reply line 2\r\n❯ Second prompt\r\n");

    const parsed = parseTerminalCaptureToHistory(ansi);
    expect(parsed.history).toEqual([
      { prompt: "First prompt", reply: "First reply line 1\nFirst reply line 2" },
    ]);
    expect(parsed.trailingUserPrompt).toBe("Second prompt");

    const fallback = parseTerminalCaptureToHistory("Plain terminal output\nwithout prompt markers\n");
    expect(fallback.trailingUserPrompt).toBeNull();
    expect(fallback.history).toEqual([
      { prompt: "(terminal)", reply: "Plain terminal output\nwithout prompt markers" },
    ]);
  });

  test("stripAnsi drops whole DCS/APC/PM/SOS strings, not just their introducer", () => {
    expect(stripAnsi("a\x1bPq#0;2;0;0;0\x1b\\b")).toBe("ab");
    expect(stripAnsi("a\x1b_Gf=100;AAAA\x1b\\b")).toBe("ab");
    expect(stripAnsi("a\x1b^private\x1b\\b")).toBe("ab");
    expect(stripAnsi("a\x1bXstring\x07b")).toBe("ab");
    expect(stripAnsi("a\x1b]0;title\x1b\\b\x1b[31mc\x1b[0m")).toBe("abc");
  });

  test("stripAnsi handles truncated strings, CSI, charset designations, and 2-byte escapes", () => {
    expect(stripAnsi("a\x1b[31")).toBe("a");
    expect(stripAnsi("a\x1b[?25")).toBe("a");
    expect(stripAnsi("a\x1b]0;unterminated")).toBe("a");
    expect(stripAnsi("a\x1bPq#0;2;0;0;0")).toBe("a");
    expect(stripAnsi("a\x1b_Gf=100;AAAA")).toBe("a");
    expect(stripAnsi("a\x1b(Bb\x1b7c\x1b=d\x1bce\x1bfz")).toBe("abcdez");
    expect(stripAnsi("a\x1b")).toBe("a");
    // Only ST or BEL ends a string; other escapes inside its payload are not text.
    expect(stripAnsi("a\x1b]0;t\x1bmock\x07b")).toBe("ab");
  });

  test("parseCliArgs parses mirror subcommand flags", () => {
    const parsed = parseCliArgs([
      "mirror",
      "--session",
      "session:1",
      "--block",
      "block:2",
      "--agent",
      "agy",
      "--cwd",
      "/tmp/repo",
      "--transparent",
      "--theme",
      "nord",
      "--port",
      "4567",
      "--serve-only",
    ]);
    expect(parsed.command).toBe("mirror");
    expect(parsed.rexSession).toBe("session:1");
    expect(parsed.rexBlock).toBe("block:2");
    expect(parsed.agentName).toBe("agy");
    expect(parsed.cwd).toBe("/tmp/repo");
    expect(parsed.transparent).toBe(true);
    expect(parsed.theme).toBe("nord");
    expect(parsed.port).toBe(4567);
    expect(parsed.serveOnly).toBe(true);
  });

  test("startMirrorBridgeServer reads existing rex capture, relays send/stop/focus, and streams updates over SSE", async () => {
    const pasted: string[] = [];
    let enters = 0;
    let interrupts = 0;
    let focuses = 0;

    let transcript: MirrorTranscript = {
      title: "Canal AI",
      agent: "agy",
      rawText: "❯ Hello TUI\nHi from TUI\n",
      busy: false,
    };

    const transport: MirrorTransport = {
      async paste(text) {
        pasted.push(text);
      },
      async pressEnter() {
        enters += 1;
      },
      async sendInterrupt() {
        interrupts += 1;
      },
      async focusTarget() {
        focuses += 1;
      },
      async readTranscript() {
        return transcript;
      },
    };

    const bridge = await startMirrorBridgeServer({
      transport,
      activePollMs: 20,
      idlePollMs: 40,
      enterDelayMs: 5,
    });
    cleanups.push(() => bridge.stop(true));

    const headers = {
      "X-Rat-Token": bridge.token,
      "X-Rat-Panel": "1",
      "Content-Type": "application/json",
    };

    const stateRes = await fetch(`${bridge.origin}/api/state`, { headers });
    expect(stateRes.status).toBe(200);
    const snap = (await stateRes.json()) as ChatStateSnapshot;
    expect(snap.session).toBe("agy: Canal AI");
    expect(snap.history).toEqual([{ prompt: "Hello TUI", reply: "Hi from TUI" }]);

    // Send via mirror bridge -> pastes & presses enter in live TUI
    const sendRes = await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Check status\u001b[31m", revision: snap.revision }),
    });
    expect(sendRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 40));
    expect(pasted).toEqual(["Check status[31m"]);
    expect(enters).toBe(1);

    // Simulate TUI responding in rex capture
    transcript = {
      ...transcript,
      rawText: "❯ Hello TUI\nHi from TUI\n❯ Check status[31m\nAll green!\n",
      busy: false,
    };

    await new Promise((r) => setTimeout(r, 70));
    const afterRes = await fetch(`${bridge.origin}/api/state`, { headers });
    const afterSnap = (await afterRes.json()) as ChatStateSnapshot;
    expect(afterSnap.history.length).toBe(2);
    expect(afterSnap.history[1].reply).toBe("All green!");

    const stopRes = await fetch(`${bridge.origin}/api/stop`, { method: "POST", headers });
    expect(stopRes.status).toBe(202);
    expect(interrupts).toBe(1);

    const focusRes = await fetch(`${bridge.origin}/api/focus`, { method: "POST", headers });
    expect(focusRes.status).toBe(200);
    expect(focuses).toBe(1);
  });

  test("mirror bridge refuses requests without the token or the panel header and types nothing", async () => {
    const typed: string[] = [];
    const transport: MirrorTransport = {
      async paste(text) {
        typed.push(`paste:${text}`);
      },
      async pressEnter() {
        typed.push("enter");
      },
      async sendInterrupt() {
        typed.push("interrupt");
      },
      async focusTarget() {
        typed.push("focus");
      },
      async readTranscript() {
        return { title: "T", agent: "agy", rawText: "❯ hi\nhello\n", busy: false };
      },
    };
    const bridge = await startMirrorBridgeServer({ transport, activePollMs: 20, idlePollMs: 40, enterDelayMs: 1 });
    cleanups.push(() => bridge.stop(true));

    const body = JSON.stringify({ text: "rm -rf ~", revision: 0 });
    const json = { "Content-Type": "application/json" };
    const mutations: Array<[string, string | undefined]> = [
      ["/api/send", body],
      ["/api/stop", undefined],
      ["/api/focus", undefined],
    ];
    const attempts: Array<{ name: string; headers: Record<string, string>; status: number }> = [
      { name: "no credentials", headers: {}, status: 401 },
      { name: "wrong token", headers: { "X-Rat-Token": "nope", "X-Rat-Panel": "1" }, status: 401 },
      { name: "token without panel header", headers: { "X-Rat-Token": bridge.token }, status: 403 },
      { name: "cookie without panel header", headers: { Cookie: `rat_panel=${bridge.token}` }, status: 403 },
      { name: "wrong cookie", headers: { Cookie: "rat_panel=nope", "X-Rat-Panel": "1" }, status: 401 },
    ];

    for (const attempt of attempts) {
      for (const [route, payload] of mutations) {
        const res = await fetch(`${bridge.origin}${route}`, {
          method: "POST",
          headers: { ...json, ...attempt.headers },
          body: payload,
        });
        expect(`${attempt.name} ${route} ${res.status}`).toBe(`${attempt.name} ${route} ${attempt.status}`);
      }
      const state = await fetch(`${bridge.origin}/api/state`, { headers: attempt.headers });
      expect(`${attempt.name} /api/state ${state.status}`).toBe(`${attempt.name} /api/state ${attempt.status}`);
    }

    // A token in the query string is only honoured on the event stream.
    const queryOnSend = await fetch(`${bridge.origin}/api/send?token=${bridge.token}`, {
      method: "POST",
      headers: json,
      body,
    });
    expect(queryOnSend.status).toBe(401);
    const badQueryEvents = await fetch(`${bridge.origin}/api/events?token=nope`);
    expect(badQueryEvents.status).toBe(401);
    const noTokenEvents = await fetch(`${bridge.origin}/api/events`);
    expect(noTokenEvents.status).toBe(401);

    expect(typed).toEqual([]);

    // The same request with both credentials is accepted.
    const ok = await fetch(`${bridge.origin}/api/state`, {
      headers: { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1" },
    });
    expect(ok.status).toBe(200);
  });

  async function mirror(readTranscript: MirrorTransport["readTranscript"]) {
    const nothing = async () => {};
    const bridge = await startMirrorBridgeServer({
      transport: { paste: nothing, pressEnter: nothing, sendInterrupt: nothing, focusTarget: nothing, readTranscript },
      enterDelayMs: 0,
    });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1", "Content-Type": "application/json" };
    return {
      state: async () => (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot,
      send: async (text: string, revision: number) =>
        (await (
          await fetch(`${bridge.origin}/api/send`, { method: "POST", headers, body: JSON.stringify({ text, revision }) })
        ).json()) as ChatStateSnapshot,
    };
  }

  test("says so when the mirrored pane can no longer be read, and recovers", async () => {
    let transcript: MirrorTranscript | null = { title: "T", agent: "agy", rawText: "❯ hi\nhello\n", busy: true };
    const { state } = await mirror(async () => transcript);
    expect((await state()).turn?.active).toBe(true);
    const live = transcript;
    transcript = null;
    const lost = await state();
    expect([lost.status, lost.turn]).toEqual([MIRROR_UNAVAILABLE_STATUS, null]);
    expect(lost.history).toHaveLength(1);
    expect((await state()).revision).toBe(lost.revision);
    transcript = live;
    const back = await state();
    expect([back.status, back.turn?.active]).toEqual(["Working in live TUI…", true]);
  });

  test("a capture that began before a send does not complete it", async () => {
    let rawText = "❯ hi\nhello\n";
    let gate: Promise<void> | null = null;
    let reading = false;
    const { state, send } = await mirror(async () => {
      const captured = rawText;
      reading = true;
      await gate;
      return { title: "T", agent: "agy", rawText: captured, busy: false };
    });
    const { revision } = await state();
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    // The pane changes on its own, for example a clock, just before the send.
    rawText = "❯ hi\nhello\n12:01\n";
    reading = false;
    const polled = state();
    while (!reading) await new Promise((r) => setTimeout(r, 1));
    expect((await send("question", revision)).pending).toBe("question");
    release();
    const after = await polled;
    expect([after.pending, after.submission]).toEqual(["question", null]);
  });

  test("a stop that arrives while a send is still being typed keeps it from being submitted", async () => {
    const typed: string[] = [];
    let pasted = () => {};
    const bridge = await startMirrorBridgeServer({
      transport: {
        paste: (text) =>
          new Promise((resolve) => {
            pasted = () => {
              typed.push(`paste:${text}`);
              resolve();
            };
          }),
        pressEnter: async () => void typed.push("enter"),
        sendInterrupt: async () => void typed.push("interrupt"),
        focusTarget: async () => {},
        readTranscript: async () => ({ title: "T", agent: "agy", rawText: "❯ hi\nhello\n", busy: false }),
      },
      enterDelayMs: 5,
    });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1", "Content-Type": "application/json" };
    const { revision } = (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot;
    await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "delete it all", revision }),
    });
    const stopping = fetch(`${bridge.origin}/api/stop`, { method: "POST", headers });
    // `rex` is slow: the paste only lands after the stop was requested.
    await new Promise((r) => setTimeout(r, 30));
    pasted();
    const stopped = (await (await stopping).json()) as ChatStateSnapshot;
    await new Promise((r) => setTimeout(r, 30));
    // The interrupt follows the paste, so it also clears the text it left behind.
    expect(typed).toEqual(["paste:delete it all", "interrupt"]);
    expect([stopped.pending, stopped.submission, stopped.turn]).toEqual([null, "stopped", null]);
  });

  test("rejects concurrent /api/send while a turn is active or pending and clears turn on /api/stop", async () => {
    let busy = false;
    const pasted: string[] = [];
    const bridge = await startMirrorBridgeServer({
      transport: {
        paste: async (text) => void pasted.push(text),
        pressEnter: async () => {},
        sendInterrupt: async () => {
          busy = false;
        },
        focusTarget: async () => {},
        readTranscript: async () => ({
          title: "T",
          agent: "agy",
          rawText: "❯ hi\nhello\n",
          busy,
        }),
      },
      enterDelayMs: 0,
    });
    cleanups.push(() => bridge.stop(true));
    const headers = { "X-Rat-Token": bridge.token, "X-Rat-Panel": "1", "Content-Type": "application/json" };

    const firstState = (await (await fetch(`${bridge.origin}/api/state`, { headers })).json()) as ChatStateSnapshot;
    const firstSend = await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "first", revision: firstState.revision }),
    });
    expect(firstSend.status).toBe(202);
    const afterFirst = (await firstSend.json()) as ChatStateSnapshot;
    expect(afterFirst.turn?.active).toBe(true);

    // Concurrent send with the updated revision must be rejected with 409 while pending/active.
    const secondSend = await fetch(`${bridge.origin}/api/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "second", revision: afterFirst.revision }),
    });
    expect(secondSend.status).toBe(409);
    expect(pasted).toEqual(["first"]);

    // /api/stop clears turnActive and sets submission to "stopped".
    const stopRes = await fetch(`${bridge.origin}/api/stop`, { method: "POST", headers });
    expect(stopRes.status).toBe(202);
    const stoppedSnap = (await stopRes.json()) as ChatStateSnapshot;
    expect(stoppedSnap.turn).toBeNull();
    expect(stoppedSnap.pending).toBeNull();
    expect(stoppedSnap.submission).toBe("stopped");
  });

  test("parseTerminalCaptureToHistory handles empty captures and alternate prompt markers, and sanitizeMirrorText strips control chars", () => {
    expect(parseTerminalCaptureToHistory("   \r\n\t  ")).toEqual({
      history: [],
      trailingUserPrompt: null,
    });
    const multi = parseTerminalCaptureToHistory("You: ask 1\r\nans 1\r\nUser: ask 2\r\nans 2\r\n› ask 3\r\n");
    expect(multi.history).toEqual([
      { prompt: "ask 1", reply: "ans 1" },
      { prompt: "ask 2", reply: "ans 2" },
    ]);
    expect(multi.trailingUserPrompt).toBe("ask 3");

    expect(sanitizeMirrorText("hi\x00\x07\x7f\x9b\tthere\r\nline 2  \n")).toBe("hi\tthere\nline 2");
  });

  test("in-flight send keeps turn.active true across state syncs before the capture changes", async () => {
    let rawText = "❯ hi\nhello\n";
    const { state, send } = await mirror(async () => ({
      title: "T",
      agent: "agy",
      rawText,
      busy: false,
    }));
    const { revision } = await state();
    const sent = await send("next question", revision);
    expect(sent.pending).toBe("next question");
    expect(sent.turn?.active).toBe(true);

    // A poll while the terminal still shows the pre-send capture must not drop turn.active.
    const polled = await state();
    expect(polled.pending).toBe("next question");
    expect(polled.turn?.active).toBe(true);

    // Once the capture updates with the reply, pending clears and turn settles.
    rawText = "❯ hi\nhello\n❯ next question\nanswer\n";
    const done = await state();
    expect(done.pending).toBeNull();
    expect(done.turn).toBeNull();
    expect(done.submission).toBe("complete");
  });

  test("parseTerminalCaptureToHistory preserves code fences, Markdown blockquotes, boxed prompts, and strips TUI chrome", () => {
    // 1. Prompt-like lines inside fenced code blocks and Markdown blockquotes in strong-prompt transcripts stay in the reply
    const richCapture = [
      "❯ Show me a shell snippet and a quote",
      "Here is a blockquote:",
      "> Never use /tmp for scratch data.",
      "> Use ~/.cache instead.",
      "",
      "```sh",
      "❯ echo 'inside code fence'",
      "> redirected_file.txt",
      "User: not a prompt",
      "```",
      "Done!",
      "────────────────────────────",
      "❯ ",
      "? for shortcuts",
    ].join("\n");

    const parsedRich = parseTerminalCaptureToHistory(richCapture);
    expect(parsedRich.trailingUserPrompt).toBeNull();
    expect(parsedRich.history).toEqual([
      {
        prompt: "Show me a shell snippet and a quote",
        reply: [
          "Here is a blockquote:",
          "> Never use /tmp for scratch data.",
          "> Use ~/.cache instead.",
          "",
          "```sh",
          "❯ echo 'inside code fence'",
          "> redirected_file.txt",
          "User: not a prompt",
          "```",
          "Done!",
        ].join("\n"),
      },
    ]);

    // 2. Boxed multi-line TUI prompts + live spinner/composer footer detect trailingUserPrompt cleanly
    const boxedCapture = [
      "╭────────────────────────────────────╮",
      "│ > Refactor rat_pane.lua into       │",
      "│   focused submodules               │",
      "╰────────────────────────────────────╯",
      "Refactored into paths, agents, discovery, and placement.",
      "╭────────────────────────────────────╮",
      "│ > Run the full Lua test suite      │",
      "╰────────────────────────────────────╯",
      "⠋ Thinking… (esc to interrupt)",
      "╭────────────────────────────────────╮",
      "│ >                                  │",
      "╰────────────────────────────────────╯",
      "shift+tab to cycle modes",
    ].join("\n");

    const parsedBoxed = parseTerminalCaptureToHistory(boxedCapture);
    expect(parsedBoxed.history).toEqual([
      {
        prompt: "Refactor rat_pane.lua into\nfocused submodules",
        reply: "Refactored into paths, agents, discovery, and placement.",
      },
    ]);
    expect(parsedBoxed.trailingUserPrompt).toBe("Run the full Lua test suite");

    // 3. Bare `>` transcripts without strong markers still parse `> ` turns outside code fences
    const bareGtCapture = [
      "> First bare prompt",
      "Reply with code:",
      "~~~",
      "> inside tilde fence",
      "~~~",
      "> Second bare prompt",
    ].join("\n");
    const parsedBare = parseTerminalCaptureToHistory(bareGtCapture);
    expect(parsedBare.history).toEqual([
      {
        prompt: "First bare prompt",
        reply: "Reply with code:\n~~~\n> inside tilde fence\n~~~",
      },
    ]);
    expect(parsedBare.trailingUserPrompt).toBe("Second bare prompt");

    // 4. Empty boxed composer alone does not trigger prompt parsing, and single-line ```inline``` code does not leave a fence open
    const splashOnly = [
      "Welcome to TUI",
      "╭──────────────────────╮",
      "│ >                    │",
      "╰──────────────────────╯",
      "footer info",
    ].join("\n");
    const parsedSplash = parseTerminalCaptureToHistory(splashOnly);
    expect(parsedSplash.trailingUserPrompt).toBeNull();
    expect(parsedSplash.history).toEqual([
      { prompt: "(terminal)", reply: splashOnly },
    ]);

    const inlineTicks = [
      "❯ Run command",
      "```echo hi```",
      "❯ Second prompt",
      "Second reply",
    ].join("\n");
    const parsedInline = parseTerminalCaptureToHistory(inlineTicks);
    expect(parsedInline.trailingUserPrompt).toBeNull();
    expect(parsedInline.history).toEqual([
      { prompt: "Run command", reply: "```echo hi```" },
      { prompt: "Second prompt", reply: "Second reply" },
    ]);
  });

  test("a fence that never closes does not hide later prompts, and table borders survive", () => {
    const truncated = ["❯ First", "output cut off here", "```", "❯ Second", "Second reply", "❯ Third"].join("\n");
    const parsed = parseTerminalCaptureToHistory(truncated);
    expect(parsed.history.map((turn) => turn.prompt)).toEqual(["First", "Second"]);
    expect(parsed.history[1]?.reply).toBe("Second reply");
    expect(parsed.trailingUserPrompt).toBe("Third");

    const table = ["┌─────┬─────┐", "│ a   │ b   │", "└─────┴─────┘"].join("\n");
    expect(parseTerminalCaptureToHistory(`❯ Show a table\n${table}`).history[0]?.reply).toBe(table);
  });

  test("parseCliArgs parses --server/-S and RexTerminalMirrorTransport forwards -S and caches pane title", async () => {
    const parsedLong = parseCliArgs([
      "mirror",
      "--session",
      "sess:remote",
      "--block",
      "block:9",
      "--server",
      "macmini-andrew",
    ]);
    expect(parsedLong.rexServer).toBe("macmini-andrew");

    const parsedShort = parseCliArgs([
      "mirror",
      "--session",
      "sess:remote",
      "--block",
      "block:9",
      "-S",
      "hetzner-dev",
    ]);
    expect(parsedShort.rexServer).toBe("hetzner-dev");

    const invocations: Array<{ args: string[]; stdinData?: string }> = [];
    let titleCalls = 0;
    const transport = new RexTerminalMirrorTransport({
      sessionId: "sess:remote",
      blockId: "block:9",
      server: "hetzner-dev",
      agent: "agy",
      titleTtlMs: 60_000,
      exec: async (_bin, args, stdinData) => {
        invocations.push({ args, stdinData });
        if (args.includes("capture")) {
          return "❯ Remote hello\nRemote world\n";
        }
        if (stdinData?.includes('"method":"title"')) {
          titleCalls += 1;
          return JSON.stringify({ title: "Remote AGY Tab" });
        }
        if (stdinData?.includes('"method":"program_status"')) {
          return JSON.stringify({ statuses: [{ status: "streaming" }] });
        }
        return "{}";
      },
    });

    const first = await transport.readTranscript();
    expect(first).toEqual({
      title: "Remote AGY Tab",
      agent: "agy",
      rawText: "❯ Remote hello\nRemote world\n",
      busy: true,
    });
    expect(titleCalls).toBe(1);
    expect(invocations.every((c) => c.args[0] === "-S" && c.args[1] === "hetzner-dev")).toBe(true);

    // Second rapid poll reuses cached title without spawning a title RPC subprocess
    const second = await transport.readTranscript();
    expect(second?.title).toBe("Remote AGY Tab");
    expect(titleCalls).toBe(1);

    await transport.paste("ping");
    await transport.pressEnter();
    await transport.sendInterrupt();
    await transport.focusTarget();
    expect(invocations.every((c) => c.args[0] === "-S" && c.args[1] === "hetzner-dev")).toBe(true);
  });
});
