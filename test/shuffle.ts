import { insecureSeededRng } from '../src/lib/core/ports';

/** A uniform integer in [0, n) from 32-bit draws, rejecting the biased tail. */
function below(rng: ReturnType<typeof insecureSeededRng>, n: number): number {
  const limit = Math.floor(2 ** 32 / n) * n;
  for (;;) {
    const x = new DataView(rng.bytes(4).buffer).getUint32(0);
    if (x < limit) return x % n;
  }
}

/** Fisher–Yates over a seeded PRNG: every order is reachable, and one seed always gives the same order. Tests only. */
export function shuffled<T>(xs: readonly T[], seed: string): T[] {
  const rng = insecureSeededRng(seed);
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = below(rng, i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}
