import net from "node:net";

export interface Faults {
  /** Added delay in ms for every chunk, each direction. */
  latencyMs: number;
  /** Extra random delay, 0 to this many ms. */
  jitterMs: number;
  /** While true, data is held back (a network partition: connections stay open, nothing moves). */
  partitioned: boolean;
}

/** A TCP proxy that can delay, hold back or cut connections. A small stand-in for Toxiproxy that runs without Docker. */
export class FaultProxy {
  readonly faults: Faults = { latencyMs: 0, jitterMs: 0, partitioned: false };
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private held: (() => void)[] = [];
  resets = 0;

  constructor(private readonly target: { host: string; port: number }, private readonly random: () => number = Math.random) {
    this.server = net.createServer((client) => this.onClient(client));
  }

  get port(): number {
    return (this.server.address() as net.AddressInfo).port;
  }

  setTarget(port: number): void {
    this.target.port = port;
  }

  listen(): Promise<void> {
    return new Promise((ok) => this.server.listen(0, "127.0.0.1", ok));
  }

  private onClient(client: net.Socket): void {
    const up = net.connect(this.target.port, this.target.host);
    this.sockets.add(client);
    this.sockets.add(up);
    const pipe = (from: net.Socket, to: net.Socket) => {
      from.on("data", (chunk) => {
        const send = () => {
          if (!to.destroyed) to.write(chunk);
        };
        const delay = this.faults.latencyMs + this.random() * this.faults.jitterMs;
        const go = () => (this.faults.partitioned ? this.held.push(send) : send());
        if (delay > 0) setTimeout(go, delay);
        else go();
      });
      from.on("close", () => to.destroy());
      from.on("error", () => to.destroy());
    };
    pipe(client, up);
    pipe(up, client);
    for (const s of [client, up]) s.on("close", () => this.sockets.delete(s));
    up.on("error", () => client.destroy());
  }

  /** End the partition and deliver what was held back, in order. */
  heal(): void {
    this.faults.partitioned = false;
    const held = this.held;
    this.held = [];
    for (const f of held) f();
  }

  /** Cut every open connection at once, as a router reset or a killed process would. */
  resetAll(): void {
    this.resets += this.sockets.size ? 1 : 0;
    this.held = [];
    for (const s of [...this.sockets]) s.destroy();
  }

  async close(): Promise<void> {
    this.resetAll();
    await new Promise<void>((ok) => this.server.close(() => ok()));
  }
}
