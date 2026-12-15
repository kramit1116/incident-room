import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { MSG_AWARENESS, MSG_SYNC } from "./protocol.js";

/** A headless client: a Y.Doc kept in sync over the socket. Used by tests and by the load and fault benchmarks. */
export class HeadlessClient {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  private ws: WebSocket | null = null;
  synced = false;
  closeCode: number | null = null;

  constructor(private readonly url: string, doc = new Y.Doc()) {
    this.doc = doc;
    this.awareness = new awarenessProtocol.Awareness(this.doc);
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
  }

  connect(): Promise<void> {
    this.closeCode = null;
    this.synced = false;
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    return new Promise((ok, fail) => {
      ws.on("open", () => {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.writeSyncStep1(e, this.doc);
        this.send(encoding.toUint8Array(e));
      });
      ws.on("message", (raw: ArrayBuffer) => {
        const dec = decoding.createDecoder(new Uint8Array(raw));
        const type = decoding.readVarUint(dec);
        if (type === MSG_SYNC) {
          const reply = encoding.createEncoder();
          encoding.writeVarUint(reply, MSG_SYNC);
          const kind = syncProtocol.readSyncMessage(dec, reply, this.doc, this);
          if (encoding.length(reply) > 1) this.send(encoding.toUint8Array(reply));
          if (kind === syncProtocol.messageYjsSyncStep2 && !this.synced) {
            this.synced = true;
            ok();
          }
        } else if (type === MSG_AWARENESS) {
          awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
        }
      });
      ws.on("close", (code) => {
        this.closeCode = code;
        if (!this.synced) fail(new Error(`closed before sync (${code})`));
      });
      ws.on("error", (e) => {
        if (!this.synced) fail(e);
      });
    });
  }

  private send(data: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
  }

  disconnect(): void {
    this.ws?.terminate();
  }

  destroy(): void {
    this.disconnect();
    this.awareness.destroy();
    this.doc.destroy();
  }
}
