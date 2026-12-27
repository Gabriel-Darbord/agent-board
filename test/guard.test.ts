import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { exec } from "../src/exec.ts";
import { chargeIn, guard, load, mac, processIn, release, toStop, watches, type Paused, type Process, type System } from "../src/guard.ts";

const T3 = "/Applications/T3 Code.app/Contents/MacOS/T3 Code";
const VM = "/Applications/OrbStack.app/Contents/MacOS/OrbStack Helper";
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-board-guard-")));

/** A computer: T3 (10) with a tunnel (11), two agents (20, 30), their commands, a server on its own (50), the virtual machine (60). */
function computer() {
  const row = (pid: number, ppid: number, command: string, use: number) => ({ pid, ppid, command, use, start: "then", time: 0, stopped: false, mine: true });
  const list = [
    row(10, 1, T3, 90), row(11, 10, "/Users/me/.t3/tools/cloudflared", 90),
    row(20, 10, "claude", 5), row(21, 20, "/bin/zsh", 0), row(22, 21, "/opt/homebrew/bin/python3", 5), row(23, 22, "/x/Pharo", 95), row(24, 20, "node", 1),
    row(30, 10, "/x/bin/codex", 5), row(31, 30, "/bin/zsh", 0), row(32, 31, "/usr/bin/git", 10),
    row(50, 1, "/opt/homebrew/bin/ollama", 0), row(51, 50, "/x/runner", 300),
    row(60, 1, VM, 0), row(70, 1, "/opt/homebrew/bin/node", 80), row(71, 70, "/x/t3", 80),
    row(80, 1, "/System/Library/x", 200), { ...row(1, 0, "/sbin/launchd", 50), mine: false },
  ];
  const state = { charge: 50 as number | null, containers: new Map<string, number>(), frozen: new Set<string>(), dockerFails: false, signals: [] as string[] };
  const get = (pid: number) => list.find((p) => p.pid === pid)!;
  const system: System = {
    charge: async () => state.charge,
    processes: async () => list.map(({ use: _, ...p }) => ({ ...p })),
    containers: async () => {
      if (state.dockerFails) throw new Error("no answer in time");
      return new Map([...state.containers].filter(([id]) => !state.frozen.has(id)));
    },
    signal(pid, signal) {
      state.signals.push(`${signal} ${pid}`);
      get(pid).stopped = signal === "SIGSTOP";
    },
    async docker(action, id) {
      if (state.dockerFails) throw new Error("no answer in time");
      if (action === "pause") state.frozen.add(id);
      else state.frozen.delete(id);
    },
    async wait(ms) {
      for (const p of list) if (!p.stopped) p.time += (p.use / 100) * (ms / 1000);
    },
  };
  const home = temp();
  const stopped = () => list.filter((p) => p.stopped).map((p) => p.pid);
  return { list, row, state, get, system, home, stopped, pass: (charge: number | null) => ((state.charge = charge), guard(system, home, [70])) };
}

test("a low battery pauses what works hard, and lets agents and the way in go on", async () => {
  const c = computer();
  assert.equal(await c.pass(20), null);
  assert.deepEqual(c.stopped(), []);
  assert.match((await c.pass(19))!, /battery at 19%: paused 5 processes \(zsh, python3, Pharo, ollama, runner\), until 30%/);
  assert.deepEqual(c.stopped(), [21, 22, 23, 50, 51]);
  assert.equal(await c.pass(19), null, "nothing more to pause");
  c.list.push(c.row(25, 20, "/bin/bash", 60));
  assert.match((await c.pass(25))!, /bash/, "until the battery is well again, new work is paused too");
  assert.equal(await c.pass(29), null);
  assert.match((await c.pass(30))!, /goes on/);
  assert.deepEqual(c.stopped(), []);
  assert.deepEqual(load(c.home), { processes: [], containers: [] });
  assert.equal(await c.pass(30), null);
  assert.equal(await c.pass(25), null, "25% is no reason to start pausing");
});

test("a very low battery pauses every agent with all it started", async () => {
  const c = computer();
  await c.pass(9);
  assert.deepEqual(c.stopped(), [20, 21, 22, 23, 24, 30, 31, 32, 50, 51]);
  await c.pass(null);
  assert.deepEqual(c.stopped(), []);
});

test("containers are paused, and their virtual machine when that is not possible or not enough", async () => {
  const c = computer();
  c.get(60).use = 500;
  c.state.containers = new Map([["busy", 110], ["idle", 1]]);
  assert.match((await c.pass(15))!, /and 1 containers/);
  assert.deepEqual([...c.state.frozen], ["busy"]);
  assert.equal(c.get(60).stopped, false);
  await c.pass(15);
  assert.equal(c.get(60).stopped, true, "a build is no container");
  c.state.signals.length = 0;
  c.state.dockerFails = true;
  await c.pass(31);
  assert.equal(c.state.signals[0], "SIGCONT 60");
  assert.deepEqual(load(c.home), { processes: [], containers: ["busy"] }, "tried again");
  c.state.dockerFails = false;
  assert.match((await c.pass(31))!, /goes on/);
  assert.equal(c.state.frozen.size, 0);
  const d = computer();
  d.get(60).use = 500;
  d.state.dockerFails = true;
  await d.pass(15);
  assert.equal(d.get(60).stopped, true);
});

test("what is paused is known before it is, and a number that came back is another process", async () => {
  const c = computer();
  c.system.signal = () => {
    throw new Error("cut here");
  };
  await assert.rejects(c.pass(15));
  assert.equal(load(c.home).processes.length, 5);
  c.get(23).start = "later";
  const signals: number[] = [];
  c.system.signal = (pid) => void signals.push(pid);
  await release(c.system, c.home);
  assert.deepEqual(signals.sort(), [21, 22, 50, 51]);
});

test("a guard that cannot read the battery is no guard", async () => {
  const c = computer();
  assert.equal(watches(c.home), false);
  await c.pass(50);
  assert.equal(watches(c.home), true);
  assert.equal(watches(c.home, Date.now() + 6 * 60_000), false);
  const d = computer();
  d.system.charge = async () => chargeIn("");
  await assert.rejects(d.pass(50), /cannot be read/);
  assert.equal(watches(d.home), false);
});

test("reads the battery and the processes", () => {
  assert.equal(chargeIn("Now drawing from 'AC Power'\n -InternalBattery-0 (id=36175971)\t8%; charging; 10:47 remaining present: true\n"), 8);
  assert.equal(chargeIn("Now drawing from 'AC Power'\n"), null);
  assert.throws(() => chargeIn("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t(no charge)\n"));
  assert.deepEqual(processIn(" 3155     1   502 Rs   5484:10.65 Fri Nov 13 00:42:27 2026     /Applications/A B.app/OrbStack Helper", 502), {
    pid: 3155, ppid: 1, start: "Fri Nov 13 00:42:27 2026", stopped: false, mine: true, command: "/Applications/A B.app/OrbStack Helper", time: 5484 * 60 + 10.65,
  });
  assert.equal(processIn("1 1 1 T 1-02:03:04.50 Fri Nov 13 00:42:27 2026 x", 2)!.time, 93784.5);
});

test("a real process is found, paused and let go", { skip: process.platform !== "darwin" }, async () => {
  // Named like an agent, with a command that works hard.
  const folder = temp();
  fs.symlinkSync("/bin/bash", path.join(folder, "claude"));
  const agent = spawn(path.join(folder, "claude"), ["-c", "/bin/bash -c 'while :; do :; done' & wait"], { stdio: "ignore", detached: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const only = async (): Promise<Process[]> => {
      const all = await mac.processes();
      return all.filter((p) => p.pid === agent.pid || p.ppid === agent.pid);
    };
    const system: System = { ...mac, charge: async () => 15, processes: only };
    const states = async () => (await exec("ps", ["-o", "state=", "-g", String(agent.pid)])).trim().split(/\s+/).map((s) => s[0]).sort().join("");
    assert.match((await guard(system, folder, []))!, /paused 1 processes/);
    assert.equal((await only()).filter((p) => p.stopped).length, 1, await states());
    await guard({ ...system, charge: async () => 40 }, folder, []);
    assert.equal((await only()).filter((p) => p.stopped).length, 0);
  } finally {
    process.kill(-agent.pid!, "SIGKILL");
  }
});

test("this program's own processes are never paused", () => {
  const p = (pid: number, ppid: number, command: string): Process => ({ pid, ppid, command, start: "", time: 0, stopped: false, mine: true });
  const paused: Paused = { processes: [], containers: [] };
  assert.deepEqual(toStop([p(2, 1, "node"), p(3, 2, "gh")], new Map([[3, 100]]), true, paused, [2]), []);
  assert.equal(toStop([p(2, 1, "node"), p(3, 2, "gh")], new Map([[3, 100]]), true, paused, []).length, 2);
});

test("finds the work of whoever started it, and spares the way in", () => {
  const p = (pid: number, ppid: number, command: string, mine = true): Process => ({ pid, ppid, command, start: "", time: 0, stopped: false, mine });
  const launchd = p(1, 0, "/sbin/launchd", false);
  const at = (list: Process[], hot: number[], everything = false) => toStop([launchd, ...list], new Map(hot.map((pid) => [pid, 100])), everything, { processes: [], containers: [] }, []).map((q) => q.pid);
  const harness = [p(2, 1, "/bin/bash"), p(3, 2, "/x/Pharo"), p(4, 2, "claude"), p(5, 4, "/bin/zsh")];
  assert.deepEqual(at(harness, [3]), [2, 3], "a script that runs an agent beside its own work");
  assert.deepEqual(at(harness, [5]), [5]);
  assert.deepEqual(at(harness, [], true), [2, 4, 5]);
  const screen = [p(2, 1, "SCREEN"), p(3, 2, "/usr/bin/login", false), p(4, 3, "/bin/zsh"), p(5, 4, "/x/Pharo")];
  assert.deepEqual(at(screen, [5]), [4, 5], "the shell of a command stops before it");
  assert.deepEqual(at(screen, [4]), [4, 5], "a shell that works itself");
  const ssh = [p(2, 1, "/usr/libexec/sshd-session"), p(3, 2, "zsh"), p(4, 3, "npm test"), p(5, 4, "node"), p(6, 2, "/x/Pharo")];
  assert.deepEqual(at(ssh, [5, 6]), [3, 4, 5, 6]);
  const t3 = [p(2, 1, T3), p(3, 2, T3), p(4, 3, "/opt/homebrew/bin/gh"), p(5, 3, "/bin/zsh"), p(6, 5, "node")];
  assert.deepEqual(at(t3, [2, 3, 4, 6], true), [5, 6], "a terminal of T3 Code");
  assert.deepEqual(at([p(2, 1, "/Users/me/Library/Caches/ms-playwright/chrome")], [2]), [2]);
  assert.deepEqual(at([p(2, 1, "/Applications/Game.app/Contents/MacOS/Game")], [2]), []);
  assert.deepEqual(at([p(2, 1, "/Applications/Game.app/Contents/MacOS/Game")], [2], true), [2]);
  assert.deepEqual(at([p(2, 1, "/Applications/Tailscale.app/Contents/MacOS/Tailscale"), p(3, 1, VM)], [2, 3], true), []);
});
