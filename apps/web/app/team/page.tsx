import { redirect } from "next/navigation";
import { auditTrail, listMembers } from "@incident-room/db";
import { currentTenant, currentUser, pool } from "../../lib/server";

const ROLES = ["viewer", "responder", "commander", "admin"];

export default async function Team({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await currentUser();
  if (!user) redirect("/login");
  const q = await searchParams;
  const { current } = await currentTenant(user);
  if (!current) redirect("/");
  const members = await listMembers(pool(), current.tenantId, user.id);
  const isAdmin = current.role === "admin";
  const canSeeAudit = isAdmin || current.role === "commander";
  const trail = canSeeAudit ? (await auditTrail(pool(), current.tenantId, user.id)).slice(-100).reverse() : [];
  const nameOf = (id: string | null) => members.find((m) => m.userId === id)?.displayName ?? (id ? "former member" : "system");
  return (
    <>
      <h1>Team and audit trail</h1>
      {q.error === "last-admin" && <p role="alert" className="notice error">An organisation needs at least one admin.</p>}
      {q.error && q.error !== "last-admin" && <p role="alert" className="notice error">Your role does not allow that.</p>}
      {q.done && <p role="status" className="notice ok">Saved.</p>}
      <section className="card" aria-labelledby="mem">
        <h2 id="mem">Members of {current.name}</h2>
        <table>
          <caption className="sr">Members and roles</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">E-mail</th><th scope="col">Role</th>{isAdmin && <th scope="col">Change</th>}</tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.userId}>
                <td>{m.displayName}</td><td>{m.email}</td><td>{m.role}</td>
                {isAdmin && (
                  <td>
                    <form action="/api/members" method="post">
                      <input type="hidden" name="user" value={m.userId} />
                      <label className="sr" htmlFor={`r-${m.userId}`}>Role of {m.displayName}</label>
                      <select id={`r-${m.userId}`} name="role" defaultValue={m.role}>
                        {ROLES.map((r) => <option key={r}>{r}</option>)}
                        <option value="remove">remove from organisation</option>
                      </select>
                      <button type="submit" className="secondary">Apply</button>
                    </form>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {canSeeAudit ? (
        <section className="card" aria-labelledby="aud">
          <h2 id="aud">Audit trail (latest 100)</h2>
          <table>
            <caption className="sr">Audit trail</caption>
            <thead><tr><th scope="col">When (UTC)</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Target</th></tr></thead>
            <tbody>
              {trail.map((a, i) => (
                <tr key={i}>
                  <td>{a.created_at.toISOString().slice(0, 19).replace("T", " ")}</td>
                  <td>{nameOf(a.actor)}</td><td>{a.action}</td><td>{a.target ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : (
        <p className="muted">The audit trail is visible to commanders and admins.</p>
      )}
    </>
  );
}
