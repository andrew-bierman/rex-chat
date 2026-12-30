// Stands in for rat-rex-owner in service-resume.test.ts. Like the real one, it
// needs a saved session, lets one process hold it, and answers on <dir>/sock
// only once its "agent" is ready.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [dir, mode] = process.argv.slice(2);
const file = (name) => path.join(dir, name);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

fs.appendFileSync(file("starts"), `${JSON.stringify({ mode, origin: process.env.RAT_ORIGIN_BLOCK ?? null, pid: process.pid })}\n`);
if (fs.existsSync(file("refuse"))) fail("Previous prompt outcome is unknown");
if (fs.existsSync(file("rival"))) {
  // Another program resumes the session just before this owner claims it.
  fs.rmSync(file("rival"));
  fs.rmSync(file("sock"), { force: true });
  spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: "ignore" }).unref();
  while (!fs.existsSync(file("sock"))) await new Promise((resolve) => setTimeout(resolve, 5));
}
try {
  fs.writeFileSync(file("held"), String(process.pid), { flag: "wx" });
} catch {
  fail("Cannot claim Rat owner");
}
process.on("SIGTERM", () => process.exit(0));

const turns = [{ prompt: "before", reply: "the crash" }];
const replies = {
  discover: () => ({ version: 1, acp_session_id: "acp-1", prompt_capabilities: {} }),
  replay: ({ cursor }) => ({ turns: turns.slice(cursor), cursor: turns.length }),
  events: () => ({ turn: null }),
};
fs.rmSync(file("sock"), { force: true });
const ready = new Promise((resolve) => setTimeout(resolve, 150));
net
  .createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => (text += chunk));
    socket.on("end", async () => {
      await ready;
      const request = JSON.parse(text);
      socket.end(JSON.stringify({ result: replies[request.op](request) }));
    });
  })
  .listen(file("sock"));
