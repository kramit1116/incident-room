import { redirect } from "next/navigation";
import { listIncidents } from "@incident-room/db";
import { currentTenant, currentUser, pool } from "../lib/server";

export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await currentUser();
  if (!user) redirect("/login");
  const q = await searchParams;
  const { all, current } = await currentTenant(user);
  if (!current) {
    return (
      <section className="card">
        <h1>No organisation yet</h1>
        <p>You are not a member of any organisation. Open an invitation link you were sent, or create an organisation:</p>
        <form action="/api/tenants" method="post">
          <label htmlFor="org">Organisation name</label>
          <input id="org" name="name" required />
          <p><button type="submit">Create</button></p>
        </form>
      </section>
    );
  }
  const incidents = await listIncidents(pool(), current.tenantId, user.id);
  const canCreate = current.role !== "viewer";
  const canInvite = current.role === "admin" || current.role === "commander";
  return (
    <>
      <h1>Incidents</h1>
      {q.error === "forbidden" && <p role="alert" className="notice error">Your role does not allow that.</p>}
      {q.invite && (
        <p role="status" className="notice ok">
          Invitation link (shown once): <code>/invite/{q.invite}</code>
        </p>
      )}
      <div className="grid cols">
        <section className="card" aria-labelledby="list">
          <h2 id="list">{current.name}</h2>
          {incidents.length === 0 ? (
            <p className="muted">No incidents yet. {canCreate ? "Start one on the right." : "Someone with the responder role can start one."}</p>
          ) : (
            <table>
              <caption className="sr">Incidents of {current.name}</caption>
              <thead><tr><th scope="col">Sev</th><th scope="col">Title</th><th scope="col">Status</th><th scope="col">Opened</th></tr></thead>
              <tbody>
                {incidents.map((i) => (
                  <tr key={i.id}>
                    <td><span className={`sev sev${i.severity}`}>{i.severity}</span></td>
                    <td><a href={`/incidents/${i.id}`}>{i.title}</a></td>
                    <td>{i.status}</td>
                    <td>{i.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <div className="grid">
          {canCreate && (
            <section className="card" aria-labelledby="new">
              <h2 id="new">Start an incident</h2>
              <form action="/api/incidents" method="post">
                <label htmlFor="title">Title</label>
                <input id="title" name="title" required maxLength={300} />
                <label htmlFor="sev">Severity (1 is worst)</label>
                <select id="sev" name="severity" defaultValue="3">
                  {[1, 2, 3, 4, 5].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
                <p><button type="submit">Start</button></p>
              </form>
            </section>
          )}
          {canInvite && (
            <section className="card" aria-labelledby="inv">
              <h2 id="inv">Invite someone</h2>
              <form action="/api/invitations" method="post">
                <label htmlFor="ie">E-mail</label>
                <input id="ie" name="email" type="email" required />
                <label htmlFor="ir">Role</label>
                <select id="ir" name="role" defaultValue="responder">
                  {["viewer", "responder", "commander", "admin"].map((r) => <option key={r}>{r}</option>)}
                </select>
                <p><button type="submit">Create invitation</button></p>
              </form>
            </section>
          )}
          {all.length > 1 && (
            <section className="card" aria-labelledby="sw">
              <h2 id="sw">Switch organisation</h2>
              <form action="/api/tenants/switch" method="post">
                <label htmlFor="t">Organisation</label>
                <select id="t" name="tenant" defaultValue={current.tenantId}>
                  {all.map((t) => <option key={t.tenantId} value={t.tenantId}>{t.name}</option>)}
                </select>
                <p><button type="submit">Switch</button></p>
              </form>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
