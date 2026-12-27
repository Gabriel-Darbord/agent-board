// Keeps the dispatcher running on macOS, from the login and again whenever it ends, and starts the battery guard every 30 seconds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exec } from "./exec.ts";
import { lock } from "./files.ts";
import { load, mac, release, seenAt } from "./guard.ts";

export const LABEL = "local.agent-board";
/** Apart from the dispatcher, so that neither needs the other to run. */
export const GUARD = `${LABEL}.guard`;
const file = (label: string) => path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
const domain = () => `gui/${process.getuid!()}`;

/** The folder of a program as the PATH names it: a version's own folder goes away with its next update. */
export function folderOf(program: string): string {
  const folder = (process.env.PATH ?? "").split(path.delimiter).find((dir) => path.isAbsolute(dir) && fs.existsSync(path.join(dir, process.platform === "win32" ? `${program}.exe` : program)));
  if (!folder) throw new Error(`${program} is not in the PATH`);
  return folder;
}

/** The copy that launchd runs, so that an edit of the checkout never runs by itself. */
export const copyIn = (home: string) => path.join(home, "state", "app");

/** Prepares the copy, and gives what puts it in the place of the old one: a copy that fails leaves the old one running. */
export function prepareCopy(home: string): () => void {
  const next = `${copyIn(home)}.new`;
  fs.rmSync(next, { recursive: true, force: true });
  const code = path.resolve(import.meta.dirname, "..");
  for (const part of ["bin", "src", "package.json"]) fs.cpSync(path.join(code, part), path.join(next, part), { recursive: true });
  return () => {
    fs.rmSync(copyIn(home), { recursive: true, force: true });
    fs.renameSync(next, copyIn(home));
  };
}

const RUN_KEYS = `  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>60</integer>`;
/** A new process for each pass: none stays that could hang or stop. */
const GUARD_KEYS = `  <key>StartInterval</key><integer>30</integer>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>`;

export function plist(home: string, folders: string[], label = LABEL): string {
  const text = (s: string) => `<string>${s.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`;
  const log = text(path.join(home, "state", "log"));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(label)}
  <key>ProgramArguments</key>
  <array>${text(path.join(folders[0]!, "node"))}${text(path.join(copyIn(home), "bin", "agent-board.ts"))}${text(label === GUARD ? "guard" : "run")}</array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key>${text([...new Set([...folders, "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"))}<key>AGENT_BOARD_HOME</key>${text(home)}</dict>
  <key>WorkingDirectory</key>${text(home)}
  <key>RunAtLoad</key><true/>
${label === GUARD ? GUARD_KEYS : RUN_KEYS}
  <key>StandardOutPath</key>${log}
  <key>StandardErrorPath</key>${log}
</dict>
</plist>
`;
}

/** Only one board is installed on a computer. From another folder, its dispatcher would go on, or what its guard paused would stay so. */
export function sameFolder(installed: string | null, home: string): void {
  // A folder that was deleted or moved has no `uninstall` to run any more.
  if (installed && fs.existsSync(installed) && fs.realpathSync.native(installed) !== fs.realpathSync.native(home)) throw new Error(`the board of ${installed} is installed on this computer: run \`agent-board uninstall\` in that folder first`);
}

/** The folder of the board that launchd runs, or null. */
async function installedAt(): Promise<string | null> {
  return fs.existsSync(file(LABEL)) ? await exec("plutil", ["-extract", "EnvironmentVariables.AGENT_BOARD_HOME", "raw", "-o", "-", file(LABEL)]).then((out) => out.trim()) : null;
}

/** Starts both, or starts them again, with a copy of the code of now. */
export async function install(home: string): Promise<string> {
  if (process.platform !== "darwin") throw new Error("only macOS and Windows have an `install`: keep `agent-board run` running another way");
  sameFolder(await installedAt(), home);
  const folders = ["node", "gh", "git"].map(folderOf);
  // The guard pauses containers too, where there are any.
  try {
    folders.push(folderOf("docker"));
  } catch {}
  // The old guard works until the new one is ready to take its place.
  const putCopy = prepareCopy(home);
  fs.mkdirSync(path.dirname(file(LABEL)), { recursive: true });
  await stop(LABEL);
  // Throws when one runs in a terminal: the two would not run together.
  const held = path.join(home, "state", "lock");
  lock(held)();
  await stop(GUARD);
  const started = Date.now();
  putCopy();
  for (const label of [GUARD, LABEL]) {
    fs.writeFileSync(file(label), plist(home, folders, label));
    await exec("launchctl", ["bootstrap", domain(), file(label)]);
  }
  const log = path.join(home, "state", "log");
  const until = async (done: () => boolean, what: string) => {
    for (let i = 0; !done(); i++) {
      if (i === 20) throw new Error(`the ${what} does not start: ${log} says why`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  await until(() => (seenAt(home) ?? 0) >= started, "battery guard");
  await until(() => fs.existsSync(held), "dispatcher");
  return `The dispatcher and the battery guard run, and start at each login. Their log is ${log}`;
}

export async function uninstall(home: string): Promise<string> {
  const installed = await installedAt();
  // With a `state`, it may be the second try of one that failed halfway.
  if (!installed && !fs.existsSync(path.join(home, "state"))) throw new Error("no board is installed on this computer");
  sameFolder(installed, home);
  for (const label of [LABEL, GUARD]) {
    await stop(label);
    fs.rmSync(file(label), { force: true });
  }
  for (let i = 0; i < 4; i++) await release(mac, home);
  const left = load(home).containers;
  if (left.length) throw new Error(`both are stopped, but Docker did not let these containers go on: docker unpause ${left.join(" ")}`);
  return "The dispatcher and the battery guard are stopped and no longer start at login";
}

async function stop(label: string): Promise<void> {
  const loaded = () => exec("launchctl", ["print", `${domain()}/${label}`]).then(() => true, () => false);
  if (!(await loaded())) return;
  await exec("launchctl", ["bootout", `${domain()}/${label}`]).catch(() => {});
  // The dispatcher ends its look first, which can take the start of a thread.
  for (let i = 0; i < 70 && (await loaded()); i++) await new Promise((resolve) => setTimeout(resolve, 1000));
  if (await loaded()) throw new Error(`${label} does not stop`);
}
