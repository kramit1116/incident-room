import type { ReactNode } from "react";
import "./globals.css";
import { currentTenant, currentUser } from "../lib/server";

export const metadata = { title: "Incident Room", description: "A shared live workspace for handling an outage together" };
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  const t = user ? await currentTenant(user) : null;
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">Skip to content</a>
        <header className="bar">
          <strong><a href="/" style={{ color: "inherit", textDecoration: "none" }}>Incident Room</a></strong>
          {t?.current && <span className="muted">{t.current.name} ({t.current.role})</span>}
          {t?.current && <a href="/team">Team</a>}
          <nav aria-label="Account">
            {user ? (
              <>
                <span>{user.displayName}</span>
                <form action="/api/auth/logout" method="post"><button className="secondary" type="submit">Sign out</button></form>
              </>
            ) : null}
          </nav>
        </header>
        <main id="main">{children}</main>
      </body>
    </html>
  );
}
