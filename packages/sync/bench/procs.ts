import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface ServerProc {
  child: ChildProcess;
  port: number;
  kill(signal?: NodeJS.Signals): Promise<void>;
  cpuSeconds(): number;
}

/** Start the sync server as its own process, so that its CPU can be measured apart from the load clients. */
export async function startProc(databaseUrl: string, redisUrl: string, port: number): Promise<ServerProc> {
  const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", main], {
    env: { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((ok, fail) => {
    child.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes('"listening"')) ok();
    });
    child.on("exit", (c) => fail(new Error(`server exited early (${c})`)));
    setTimeout(() => fail(new Error("server did not start")), 20_000);
  });
  return {
    child,
    port,
    kill: (signal = "SIGKILL") =>
      new Promise((ok) => {
        child.once("exit", () => ok());
        child.kill(signal);
      }),
    cpuSeconds: () => {
      const f = readFileSync(`/proc/${child.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
      return (Number(f[11]) + Number(f[12])) / 100; // utime + stime in clock ticks (100 per second)
    },
  };
}
