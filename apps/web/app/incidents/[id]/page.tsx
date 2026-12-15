import { notFound, redirect } from "next/navigation";
import { incidentTenant, roleIn, listIncidents } from "@incident-room/db";
import { mayWrite } from "@incident-room/shared";
import { IncidentRoom } from "../../../components/IncidentRoom";
import { currentUser, pool, publicSyncUrl } from "../../../lib/server";

export default async function IncidentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/incidents/${id}`)}`);
  const tenant = await incidentTenant(pool(), id);
  const role = tenant ? await roleIn(pool(), tenant, user.id) : null;
  if (!tenant || !role) notFound(); // the same answer for "does not exist" and "not yours"
  const incident = (await listIncidents(pool(), tenant, user.id)).find((i) => i.id === id);
  if (!incident) notFound();
  return <IncidentRoom incidentId={id} title={incident.title} userName={user.displayName} canEdit={mayWrite(role)} syncUrl={publicSyncUrl()} />;
}
