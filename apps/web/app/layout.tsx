import type { ReactNode } from "react";

export const metadata = { title: "Incident Room" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
