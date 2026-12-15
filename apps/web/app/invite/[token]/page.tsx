import { redirect } from "next/navigation";
import { acceptInvitation } from "@incident-room/db";
import { currentUser, pool } from "../../../lib/server";

export default async function Invite({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/invite/${token}`)}`);
  const joined = await acceptInvitation(pool(), user.id, token);
  if (joined) redirect("/");
  return (
    <section className="card">
      <h1>This invitation cannot be used</h1>
      <p>It may have expired, been used already, or been sent to a different e-mail address than the one you signed in with ({user.email}).</p>
      <p><a href="/">Back to your incidents</a></p>
    </section>
  );
}
