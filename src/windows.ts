// What Windows needs of its own: T3's command line without a shell, a computer that stays awake, and a scheduled task.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { exec } from "./exec.ts";
import { holderOf, lock } from "./files.ts";
import { copyIn, folderOf, prepareCopy, sameFolder } from "./launchd.ts";

const TASK = "agent-board";

/**
 * What T3's `t3.cmd` runs. Node starts no `.cmd` without a shell, and in a shell the title of a card could
 * run a command.
 */
export function launched(script: string): string[] {
  const [, program, main] = /^"([^"\r\n]+\.exe)" "([^"\r\n]+)" %\*\r?$/m.exec(script) ?? [];
  if (!program || !main) throw new Error("T3's t3.cmd does not look as expected: this version of T3 Code is not supported on Windows");
  return [program, main];
}

let awake: ChildProcess | null = null;

/** Holds the computer awake, not its screen. Ends with this process, whose pipe it reads. */
export function stayAwake(on: boolean): void {
  if (process.platform !== "win32" || on === (awake !== null)) return;
  if (!on) {
    awake!.stdin!.end();
    awake = null;
    return;
  }
  const script = `Add-Type -Namespace AgentBoard -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'; [void][AgentBoard.Power]::SetThreadExecutionState([uint32]2147483649); [void][Console]::In.ReadLine()`;
  const child = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const over = () => void (awake === child && (awake = null));
  child.on("error", over).on("exit", over);
  child.stdin.on("error", () => {});
  // It must not keep this process from its own end.
  child.unref();
  (child.stdin as unknown as { unref(): void }).unref();
  awake = child;
}

const quoted = (word: string) => `'${word.replace(/'/g, "''")}'`;
const powershell = (script: string) => exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`]);

/** What the task runs, in the folder `home`. In a file, because `conhost` changes the quotes of a command. */
export const runScript = (node: string) => ["@echo off", 'set "AGENT_BOARD_HOME=%CD%"', `"${node.replace(/%/g, "%%")}" "%~dp0app\\bin\\agent-board.ts" run >> "%~dp0log" 2>&1`, ""].join("\r\n");

/**
 * A task of the user who is signed in, since T3 Code and the sign-ins of `gh` are theirs. It starts at the login, and
 * every five minutes when it does not run. By default a task has the priority 7, below normal. Windows can then keep it
 * on the slow cores, where a command of T3 Code took minutes while the fast ones were idle. 4 is normal, for the
 * processor, the disk and the memory.
 */
const taskScript = (home: string) =>
  [
    `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument '--headless cmd.exe /d /c state\\run.cmd' -WorkingDirectory ${quoted(home)}`,
    `$login = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"`,
    `$again = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)`,
    `$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Priority 4`,
    `$user = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType Interactive`,
    `[void](Register-ScheduledTask -TaskName ${quoted(TASK)} -Action $action -Trigger $login, $again -Settings $settings -Principal $user -Force)`,
    `Start-ScheduledTask -TaskName ${quoted(TASK)}`,
  ].join("; ");

/** The folder of the board that the task runs, or null. In Base64: PowerShell writes to a pipe in the code page of the system. */
const installedAt = async () =>
  Buffer.from(await powershell(`[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-ScheduledTask | Where-Object TaskName -eq ${quoted(TASK)}).Actions.WorkingDirectory))`), "base64").toString("utf8") || null;

/** The dispatcher saves before it acts, so that ending it at once loses nothing. */
async function stop(home: string): Promise<void> {
  await powershell(`Get-ScheduledTask | Where-Object TaskName -eq ${quoted(TASK)} | Unregister-ScheduledTask -Confirm:$false`);
  const held = path.join(home, "state", "lock");
  const pid = holderOf(held);
  // Throws when the lock is that of a process which still runs.
  const runs = () => {
    try {
      lock(held)();
      return false;
    } catch {
      return true;
    }
  };
  if (pid && runs()) process.kill(pid);
  for (let i = 0; runs(); i++) {
    if (i === 20) throw new Error(`the dispatcher does not stop: process ${pid}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function install(home: string): Promise<string> {
  sameFolder(await installedAt(), home);
  const node = path.join(folderOf("node"), "node.exe");
  for (const program of ["gh", "git"]) folderOf(program);
  const putCopy = prepareCopy(home);
  await stop(home);
  putCopy();
  fs.writeFileSync(path.join(home, "state", "run.cmd"), runScript(node));
  await powershell(taskScript(home));
  const log = path.join(home, "state", "log");
  for (let i = 0; !fs.existsSync(path.join(home, "state", "lock")); i++) {
    if (i === 20) throw new Error(`the dispatcher does not start: ${log} says why. Is this user signed in on the desktop?`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return `The dispatcher runs from ${copyIn(home)}, and starts at each login. Its log is ${log}`;
}

export async function uninstall(home: string): Promise<string> {
  const installed = await installedAt();
  // With a `state`, it may be the second try of one that failed halfway.
  if (!installed && !fs.existsSync(path.join(home, "state"))) throw new Error("no board is installed on this computer");
  sameFolder(installed, home);
  await stop(home);
  return "The dispatcher is stopped and no longer starts at login";
}
