import { notFound, redirect } from "next/navigation";
import { incidentTenant, roleIn } from "@incident-room/db";
import { Replay } from "../../../../components/Replay";
import { currentUser, pool } from "../../../../lib/server";

export default async function ReplayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await currentUser();
  if (!user) redirect("/login");
  const tenant = await incidentTenant(pool(), id);
  if (!tenant || !(await roleIn(pool(), tenant, user.id))) notFound();
  return <Replay incidentId={id} />;
}
