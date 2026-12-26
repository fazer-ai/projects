// NOTE: fazer-ai/projects#900. Installs Bun's native AbortSignal as the global one and answers what puts
// happy-dom's (preloaded) back: Bun's fetch refuses happy-dom's, so a test that reaches code giving a
// request a deadline (`AbortSignal.timeout`) needs Bun's while it runs.
export function installNativeAbortSignal(): () => void {
  const g = globalThis as { AbortSignal: typeof AbortSignal };
  const saved = g.AbortSignal;
  g.AbortSignal = BunAbortSignal;
  return () => {
    g.AbortSignal = saved;
  };
}
