export default async function Login({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const q = await searchParams;
  const signupMsg = q.signup === "exists" ? "That e-mail address already has an account." : q.signup === "name" ? "Another person already uses that display name; pick a different one." : q.signup === "short" ? "The password needs at least 10 characters." : q.signup ? "Sign-up failed." : null;
  return (
    <div className="grid two">
      <section className="card" aria-labelledby="in">
        <h1 id="in">Sign in</h1>
        {q.error && <p role="alert" className="notice error">E-mail or password is wrong.</p>}
        <form action="/api/auth/login" method="post">
          <input type="hidden" name="next" value={q.next ?? "/"} />
          <label htmlFor="email">E-mail</label>
          <input id="email" name="email" type="email" autoComplete="username" required />
          <label htmlFor="password">Password</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
          <p><button type="submit">Sign in</button></p>
        </form>
      </section>
      <section className="card" aria-labelledby="up">
        <h2 id="up">Create an account</h2>
        {signupMsg && <p role="alert" className="notice error">{signupMsg}</p>}
        <form action="/api/auth/signup" method="post">
          <label htmlFor="name">Your name</label>
          <input id="name" name="name" autoComplete="name" required />
          <label htmlFor="e2">E-mail</label>
          <input id="e2" name="email" type="email" autoComplete="email" required />
          <label htmlFor="p2">Password (at least 10 characters)</label>
          <input id="p2" name="password" type="password" autoComplete="new-password" minLength={10} required />
          <label htmlFor="org">Organisation (leave empty if you were invited)</label>
          <input id="org" name="organisation" autoComplete="organization" />
          <p><button type="submit">Create account</button></p>
        </form>
      </section>
    </div>
  );
}
