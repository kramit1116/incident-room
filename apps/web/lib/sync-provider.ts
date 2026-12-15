"use client";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";

export type Status = "connecting" | "online" | "offline" | "refused";
const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

/**
 * The browser side of the sync protocol. The document is also written to IndexedDB, so a reload while offline still shows
 * everything the user typed; on every (re)connection the state vectors are exchanged and what each side lacks flows both ways.
 * Reconnection backs off with jitter so that a restarted server is not hit by every client in the same instant.
 */
export class SyncProvider {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  status: Status = "connecting";
  /** Set when the server closed the socket with a reason we should show (e.g. the role cannot edit). */
  reason = "";
  private ws: WebSocket | null = null;
  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private readonly listeners = new Set<() => void>();
  private readonly persistence: IndexeddbPersistence;

  constructor(private readonly url: string, readonly incidentId: string) {
    this.persistence = new IndexeddbPersistence(`incident-${incidentId}`, this.doc);
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === this) return;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeUpdate(e, update);
      this.send(encoding.toUint8Array(e));
    });
    this.awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin === this) return;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]));
      this.send(encoding.toUint8Array(e));
    });
    window.addEventListener("online", this.reconnectNow);
    window.addEventListener("offline", this.onOffline);
    void this.persistence.whenSynced.then(() => this.connect());
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private set(status: Status, reason = ""): void {
    this.status = status;
    this.reason = reason;
    for (const l of this.listeners) l();
  }

  private connect(): void {
    if (this.destroyed) return;
    this.set("connecting");
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeSyncStep1(e, this.doc);
      this.send(encoding.toUint8Array(e));
      if (this.awareness.getLocalState() !== null) {
        const a = encoding.createEncoder();
        encoding.writeVarUint(a, MSG_AWARENESS);
        encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
        this.send(encoding.toUint8Array(a));
      }
    };
    ws.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MSG_SYNC);
        const kind = syncProtocol.readSyncMessage(dec, reply, this.doc, this);
        if (encoding.length(reply) > 1) this.send(encoding.toUint8Array(reply));
        if (kind === syncProtocol.messageYjsSyncStep2) {
          this.attempts = 0;
          this.set("online");
        }
      } else if (type === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      awarenessProtocol.removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID), this);
      if (ev.code === 4403) return this.set("refused", ev.reason || "your role cannot edit this incident");
      if (ev.code === 1006 && this.attempts === 0 && this.status === "connecting") this.attempts = 1; // refused at upgrade: not signed in, or not a member
      this.set("offline");
      this.schedule();
    };
    ws.onerror = () => undefined;
  }

  private schedule(): void {
    if (this.destroyed || this.status === "refused") return;
    const base = Math.min(15_000, 500 * 2 ** Math.min(this.attempts, 5));
    this.attempts++;
    this.timer = setTimeout(() => this.connect(), base / 2 + Math.random() * (base / 2));
  }

  private readonly reconnectNow = (): void => {
    if (this.status === "offline" && !this.destroyed) {
      if (this.timer) clearTimeout(this.timer);
      this.attempts = 0;
      this.connect();
    }
  };
  private readonly onOffline = (): void => this.ws?.close();

  private send(data: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.timer) clearTimeout(this.timer);
    window.removeEventListener("online", this.reconnectNow);
    window.removeEventListener("offline", this.onOffline);
    this.awareness.setLocalState(null);
    this.ws?.close();
    void this.persistence.destroy();
    this.doc.destroy();
  }
}
