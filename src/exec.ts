import { spawn } from "node:child_process";

/** Runs a program without a shell and gives its standard output; throws with its error output. */
export function exec(command: string, args: string[], o: { input?: string; cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const what = `${command} ${args.slice(0, 2).join(" ")}`;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: o.cwd, env: o.env, windowsHide: true });
    // A program that child started can hold the output open after it is killed, so nothing waits for that.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error(`${what}: no answer in time`));
    }, o.timeoutMs ?? 60_000);
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => (out += s));
    child.stderr.setEncoding("utf8").on("data", (s: string) => (err += s));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${what}: ${err.trim() || out.trim() || (signal ?? `exit ${code}`)}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(o.input ?? "");
  });
}
