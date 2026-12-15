import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";

export interface BusMessage {
  from: string; // id of the publishing server, so it can ignore its own echo
  kind: "update" | "awareness";
  data: Uint8Array;
}

/** Fan-out between sync servers. Edits are already stored before they are published; this only makes them fast. */
export interface Bus {
  readonly id: string;
  publish(incidentId: string, msg: Omit<BusMessage, "from">): Promise<void>;
  subscribe(incidentId: string, onMessage: (m: BusMessage) => void): Promise<void>;
  unsubscribe(incidentId: string): Promise<void>;
  /** Called after the connection to the bus came back: messages may have been missed in between. */
  onReconnect(cb: () => void): void;
  close(): Promise<void>;
}

export class NullBus implements Bus {
  readonly id = randomUUID();
  async publish(): Promise<void> {}
  async subscribe(): Promise<void> {}
  async unsubscribe(): Promise<void> {}
  onReconnect(): void {}
  async close(): Promise<void> {}
}

const channel = (incidentId: string) => `incident:${incidentId}`;

/** Wire format: 36 bytes server id, 1 byte kind, then the payload. */
function pack(from: string, kind: BusMessage["kind"], data: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(from, "ascii"), Buffer.from([kind === "update" ? 0 : 1]), data]);
}
function unpack(buf: Buffer): BusMessage {
  return { from: buf.subarray(0, 36).toString("ascii"), kind: buf[36] === 0 ? "update" : "awareness", data: new Uint8Array(buf.subarray(37)) };
}

export class RedisBus implements Bus {
  readonly id = randomUUID();
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, (m: BusMessage) => void>();
  private reconnectCb: (() => void) | null = null;

  constructor(url: string) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: (n) => Math.min(n * 100, 2000) });
    this.sub = new Redis(url, { retryStrategy: (n) => Math.min(n * 100, 2000) });
    for (const r of [this.pub, this.sub]) r.on("error", () => undefined); // reconnecting is handled by the retry strategy
    this.sub.on("messageBuffer", (ch: Buffer, buf: Buffer) => {
      const id = ch.toString().slice("incident:".length);
      const m = unpack(buf);
      if (m.from !== this.id) this.handlers.get(id)?.(m);
    });
    let wasDown = false;
    this.sub.on("close", () => (wasDown = true));
    this.sub.on("ready", () => {
      if (wasDown) {
        wasDown = false;
        this.reconnectCb?.();
      }
    });
  }

  async publish(incidentId: string, msg: Omit<BusMessage, "from">): Promise<void> {
    try {
      await this.pub.publish(channel(incidentId), pack(this.id, msg.kind, msg.data));
    } catch {
      // Redis is down: the edit is stored, other servers catch up from the log when the bus returns.
    }
  }
  async subscribe(incidentId: string, onMessage: (m: BusMessage) => void): Promise<void> {
    this.handlers.set(incidentId, onMessage);
    await this.sub.subscribe(channel(incidentId));
  }
  async unsubscribe(incidentId: string): Promise<void> {
    this.handlers.delete(incidentId);
    await this.sub.unsubscribe(channel(incidentId));
  }
  onReconnect(cb: () => void): void {
    this.reconnectCb = cb;
  }
  async close(): Promise<void> {
    this.pub.disconnect();
    this.sub.disconnect();
  }
}
