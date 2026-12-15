import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type pg from "pg";
import { WebSocketServer, type WebSocket } from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
  appendUpdate, createIncident, incidentTenant, latestSnapshot, loadUpdates, openIncidentId, recordDelivery, roleIn, userForSession,
  webhookSecrets, writeSnapshot,
} from "@incident-room/db";
import { addTimelineEntry, mayWrite, readTimeline, type Role } from "@incident-room/shared";
import { NullBus, type Bus, type BusMessage } from "./bus.js";
import { MSG_AWARENESS, MSG_SYNC } from "./protocol.js";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, parseAlert, signatureHash, verifySignature } from "./webhook.js";

export interface SyncServerOptions {
  pool: pg.Pool;
  port?: number;
  host?: string;
  log?: (event: string, detail?: Record<string, unknown>) => void;
  /** Fan-out to the other sync servers; none by default (a single server). */
  bus?: Bus;
  /** Write a snapshot after this many stored updates since the last one. */
  snapshotEvery?: number;
}

interface Conn {
  ws: WebSocket;
  userId: string;
  tenantId: string;
  role: Role;
  awarenessIds: Set<number>;
}

/** One in-memory copy of an incident's document, shared by every connection to this server. */
class Room {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  readonly conns = new Set<Conn>();
  lastSeq = 0;
  baseSeq = 0; // the snapshot this copy was started from
  sinceSnapshot = 0;
  constructor(readonly incidentId: string, readonly tenantId: string) {
    this.awareness.setLocalState(null); // the server itself is not a participant
  }
}

export class SyncServer {
  private readonly http: Server;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  private readonly rooms = new Map<string, Promise<Room>>();
  private readonly log: NonNullable<SyncServerOptions["log"]>;
  private readonly bus: Bus;
  private readonly snapshotEvery: number;
  private readonly snapshotting = new Set<string>();

  constructor(private readonly opts: SyncServerOptions) {
    this.log = opts.log ?? (() => undefined);
    this.bus = opts.bus ?? new NullBus();
    this.snapshotEvery = opts.snapshotEvery ?? 200;
    this.bus.onReconnect(() => void this.catchUpAll());
    this.http = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rooms: this.rooms.size }));
      } else if (req.method === "POST" && req.url?.startsWith("/webhooks/")) {
        void this.onWebhook(req, res);
      } else res.writeHead(404).end();
    });
    this.http.on("upgrade", (req, socket, head) => {
      this.authenticate(req).then(
        (conn) => {
          if (!conn) return this.reject(socket, 403);
          this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, conn.incidentId, conn.tenantId, conn.userId, conn.role));
        },
        () => this.reject(socket, 500),
      );
    });
  }

  get port(): number {
    const a = this.http.address();
    return typeof a === "object" && a ? a.port : 0;
  }

  async listen(): Promise<void> {
    await new Promise<void>((ok) => this.http.listen(this.opts.port ?? 0, this.opts.host ?? "127.0.0.1", ok));
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise<void>((ok) => this.wss.close(() => ok()));
    await new Promise<void>((ok) => this.http.close(() => ok()));
    await this.bus.close();
  }

  /** Test and benchmark hook: how many rooms are in memory. */
  get roomCount(): number {
    return this.rooms.size;
  }

  private reject(socket: Duplex, code: number): void {
    socket.write(`HTTP/1.1 ${code} ${code === 403 ? "Forbidden" : "Error"}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  /** `/ws/<incident id>` with the session token in the `token` query parameter or the `session` cookie. */
  private async authenticate(req: IncomingMessage) {
    const url = new URL(req.url ?? "/", "http://x");
    const m = /^\/ws\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (!m) return null;
    const token = url.searchParams.get("token") ?? /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    if (!token) return null;
    const user = await userForSession(this.opts.pool, token);
    if (!user) return null;
    const incidentId = m[1]!;
    const tenantId = await incidentTenant(this.opts.pool, incidentId);
    if (!tenantId) return null;
    const role = await roleIn(this.opts.pool, tenantId, user.id); // a non-member gets null: same answer as "no such incident"
    return role ? { incidentId, tenantId, userId: user.id, role } : null;
  }

  private room(incidentId: string, tenantId: string, userId: string): Promise<Room> {
    let p = this.rooms.get(incidentId);
    if (!p) {
      p = this.load(incidentId, tenantId, userId);
      this.rooms.set(incidentId, p);
      p.catch(() => this.rooms.delete(incidentId));
    }
    return p;
  }

  private async load(incidentId: string, tenantId: string, userId: string): Promise<Room> {
    const room = new Room(incidentId, tenantId);
    // Subscribe first, then read the log: an update stored between the two is delivered by the bus and, being
    // idempotent, harmless if the read also returns it.
    await this.bus.subscribe(incidentId, (m) => this.onBus(room, m));
    const snap = await latestSnapshot(this.opts.pool, tenantId, userId, incidentId);
    if (snap) {
      Y.applyUpdate(room.doc, snap.data, "load");
      room.baseSeq = room.lastSeq = snap.lastSeq;
    }
    for (const u of await loadUpdates(this.opts.pool, tenantId, userId, incidentId, room.baseSeq)) {
      Y.applyUpdate(room.doc, u.data, "load");
      room.lastSeq = Math.max(room.lastSeq, u.seq);
      room.sinceSnapshot++;
    }
    this.log("room.loaded", { incidentId, seq: room.lastSeq, fromSnapshot: room.baseSeq });
    return room;
  }

  private attach(ws: WebSocket, incidentId: string, tenantId: string, userId: string, role: Role): void {
    ws.binaryType = "arraybuffer";
    const conn: Conn = { ws, userId, tenantId, role, awarenessIds: new Set() };
    const ready = this.room(incidentId, tenantId, userId);
    // Handlers are registered before the room has loaded: the client's first message arrives right after the upgrade,
    // and a message with no listener is lost. The chain also keeps one connection's messages strictly in order.
    let chain: Promise<unknown> = ready.then((room) => this.greet(room, conn));
    ws.on("message", (raw: ArrayBuffer) => {
      const data = new Uint8Array(raw);
      chain = chain.then(async () => this.onMessage(await ready, conn, data)).catch((err: unknown) => {
        this.log("conn.error", { incidentId, error: String(err) });
        ws.close(1011, "internal error");
      });
    });
    ws.on("close", () => {
      void ready.then((room) => {
        room.conns.delete(conn);
        awarenessProtocol.removeAwarenessStates(room.awareness, [...conn.awarenessIds], null);
      }, () => undefined);
    });
    ready.catch((err: unknown) => {
      this.log("room.error", { incidentId, error: String(err) });
      ws.close(1011, "could not load the incident");
    });
  }

  private greet(room: Room, conn: Conn): void {
    room.conns.add(conn);
    // First message: our state vector, so the client sends what we lack; what the client lacks follows from its own step 1.
    this.send(conn.ws, (e) => {
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeSyncStep1(e, room.doc);
    });
    const states = room.awareness.getStates();
    if (states.size > 0) {
      this.send(conn.ws, (e) => {
        encoding.writeVarUint(e, MSG_AWARENESS);
        encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...states.keys()]));
      });
    }
  }

  private async onMessage(room: Room, conn: Conn, data: Uint8Array): Promise<void> {
    const dec = decoding.createDecoder(data);
    const type = decoding.readVarUint(dec);
    if (type === MSG_SYNC) return this.onSync(room, conn, dec);
    if (type === MSG_AWARENESS) {
      const update = decoding.readVarUint8Array(dec);
      const before = new Set(room.awareness.getStates().keys());
      awarenessProtocol.applyAwarenessUpdate(room.awareness, update, conn);
      // remember which client ids belong to this connection so they are removed when it closes
      for (const id of room.awareness.getStates().keys()) if (!before.has(id)) conn.awarenessIds.add(id);
      for (const peer of room.conns) if (peer !== conn) this.sendRaw(peer.ws, data);
      void this.bus.publish(room.incidentId, { kind: "awareness", data: update });
    }
  }

  /** A message from another server: apply and pass on to local clients. It is already stored, so never stored again. */
  private onBus(room: Room, m: BusMessage): void {
    const out = encoding.createEncoder();
    if (m.kind === "update") {
      Y.applyUpdate(room.doc, m.data, "bus");
      encoding.writeVarUint(out, MSG_SYNC);
      syncProtocol.writeUpdate(out, m.data);
    } else {
      awarenessProtocol.applyAwarenessUpdate(room.awareness, m.data, "bus");
      encoding.writeVarUint(out, MSG_AWARENESS);
      encoding.writeVarUint8Array(out, m.data);
    }
    const msg = encoding.toUint8Array(out);
    for (const peer of room.conns) this.sendRaw(peer.ws, msg);
  }

  /** After the bus came back: read what other servers stored meanwhile, apply it and tell the local clients. */
  private async catchUpAll(): Promise<void> {
    for (const pending of this.rooms.values()) {
      const room = await pending.catch(() => null);
      const any = room && [...room.conns][0];
      if (!room || !any) continue;
      const before = Y.encodeStateVector(room.doc);
      for (const u of await loadUpdates(this.opts.pool, room.tenantId, any.userId, room.incidentId, room.baseSeq)) {
        Y.applyUpdate(room.doc, u.data, "catch-up");
        room.lastSeq = Math.max(room.lastSeq, u.seq);
      }
      const diff = Y.encodeStateAsUpdate(room.doc, before);
      if (!isEmptyUpdate(diff)) {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.writeUpdate(e, diff);
        for (const peer of room.conns) this.sendRaw(peer.ws, encoding.toUint8Array(e));
        this.log("room.caught-up", { incidentId: room.incidentId });
      }
    }
  }

  private maybeSnapshot(room: Room, userId: string): void {
    if (room.sinceSnapshot < this.snapshotEvery || this.snapshotting.has(room.incidentId)) return;
    this.snapshotting.add(room.incidentId);
    const merge = (blobs: Uint8Array[]) => Y.mergeUpdates(blobs);
    writeSnapshot(this.opts.pool, room.tenantId, userId, room.incidentId, 1, merge)
      .then((seq) => {
        if (seq !== null) {
          room.sinceSnapshot = 0;
          this.log("snapshot.written", { incidentId: room.incidentId, seq });
        }
      })
      .catch((err: unknown) => this.log("snapshot.error", { error: String(err) }))
      .finally(() => this.snapshotting.delete(room.incidentId));
  }

  private async onSync(room: Room, conn: Conn, dec: decoding.Decoder): Promise<void> {
    const kind = decoding.readVarUint(dec);
    if (kind === syncProtocol.messageYjsSyncStep1) {
      const sv = decoding.readVarUint8Array(dec);
      this.send(conn.ws, (e) => {
        encoding.writeVarUint(e, MSG_SYNC);
        encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
        encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(room.doc, sv));
      });
      return;
    }
    if (kind !== syncProtocol.messageYjsSyncStep2 && kind !== syncProtocol.messageYjsUpdate) return;
    const update = decoding.readVarUint8Array(dec);
    if (isEmptyUpdate(update)) return; // what a client with nothing new answers to our state vector: harmless for any role
    if (!mayWrite(conn.role)) {
      // Rule 4: every write is checked against the sender's role. The refusal is explicit so the client can show it.
      this.log("update.refused", { incidentId: room.incidentId, userId: conn.userId, role: conn.role });
      conn.ws.close(4403, "read-only: your role cannot edit this incident");
      return;
    }
    await this.accept(room, update, conn.userId, "client", conn);
  }

  /**
   * Rule 2: the row exists before anyone else sees the change. `from` is the connection that sent it (it already has the
   * change), or null when the server itself made the change (an alert).
   */
  private async accept(room: Room, update: Uint8Array, userId: string, source: string, from: Conn | null): Promise<void> {
    room.lastSeq = await appendUpdate(this.opts.pool, room.tenantId, userId, room.incidentId, update, source);
    Y.applyUpdate(room.doc, update, from ?? "server");
    const out = encoding.createEncoder();
    encoding.writeVarUint(out, MSG_SYNC);
    syncProtocol.writeUpdate(out, update);
    const msg = encoding.toUint8Array(out);
    for (const peer of room.conns) if (peer !== from) this.sendRaw(peer.ws, msg);
    void this.bus.publish(room.incidentId, { kind: "update", data: update });
    room.sinceSnapshot++;
    this.maybeSnapshot(room, userId);
  }

  /**
   * POST /webhooks/<tenant id>: a signed alert. Checked in this order, cheapest first: size, headers and age, signature
   * (timing-safe, against every secret of the tenant), then replay (a signature is accepted once), then the payload.
   */
  private async onWebhook(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const reply = (code: number, body: Record<string, unknown>): void => {
      res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    try {
      const tenantId = /^\/webhooks\/([0-9a-f-]{36})$/i.exec(req.url ?? "")?.[1];
      if (!tenantId) return reply(404, { error: "not found" });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > 64 * 1024) return reply(413, { error: "body too large" });
        chunks.push(c as Buffer);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const endpoints = await webhookSecrets(this.opts.pool, tenantId);
      const sig = req.headers[SIGNATURE_HEADER] as string | undefined;
      const why = verifySignature(endpoints.map((e) => e.secret), req.headers[TIMESTAMP_HEADER] as string | undefined, sig, body, Math.floor(Date.now() / 1000));
      // the same answer for "no such tenant" and "wrong signature": a probe learns nothing about which tenants exist
      if (why || endpoints.length === 0) {
        this.log("webhook.rejected", { tenantId, reason: why ?? "unknown-tenant" });
        return reply(why === "stale-timestamp" ? 400 : 401, { error: "rejected", reason: why === "stale-timestamp" ? why : "bad-signature" });
      }
      if (!(await recordDelivery(this.opts.pool, tenantId, signatureHash(sig!)))) {
        this.log("webhook.replayed", { tenantId });
        return reply(409, { error: "this delivery was already accepted" });
      }
      const alert = parseAlert(body);
      if (!alert) return reply(400, { error: "invalid payload" });
      const actsAs = endpoints[0]!.actsAs;
      let incidentId = alert.incidentId ?? (await openIncidentId(this.opts.pool, tenantId, actsAs));
      if (alert.incidentId && (await incidentTenant(this.opts.pool, alert.incidentId)) !== tenantId) return reply(404, { error: "no such incident" });
      let created = false;
      if (!incidentId) {
        incidentId = (await createIncident(this.opts.pool, tenantId, actsAs, alert.title, alert.severity)).id;
        created = true;
      }
      const room = await this.room(incidentId, tenantId, actsAs);
      if (readTimeline(room.doc).some((e) => e.alert === alert.id)) return reply(200, { incidentId, duplicate: true }); // same alert sent again
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(room.doc));
      const before = Y.encodeStateVector(copy);
      addTimelineEntry(copy, { time: alert.time ?? new Date().toISOString(), kind: "alert", text: alert.text ? `${alert.title}: ${alert.text}` : alert.title, author: alert.source, alert: alert.id });
      await this.accept(room, Y.encodeStateAsUpdate(copy, before), actsAs, "webhook", null);
      this.log("webhook.accepted", { tenantId, incidentId, alert: alert.id, created });
      return reply(202, { incidentId, created });
    } catch (err) {
      this.log("webhook.error", { error: String(err) });
      return reply(500, { error: "internal error" });
    }
  }

  private send(ws: WebSocket, write: (e: encoding.Encoder) => void): void {
    const e = encoding.createEncoder();
    write(e);
    this.sendRaw(ws, encoding.toUint8Array(e));
  }

  private sendRaw(ws: WebSocket, data: Uint8Array): void {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

/** An update with no structs and an empty delete set encodes as two zero bytes. */
function isEmptyUpdate(u: Uint8Array): boolean {
  return u.length === 2 && u[0] === 0 && u[1] === 0;
}
