import { useMemo } from "react";
import { randomFrom } from "../lib/random";

/** Decorative barcode stripes for ticket art. Not machine-readable: admission uses the signed QR. */
export function Barcode({ seed, className = "" }: { seed: string; className?: string }) {
  const bars = useMemo(() => {
    const rand = randomFrom(`${seed}:barcode`);
    let x = 0;
    const out: Array<{ x: number; w: number }> = [];
    while (x < 120) {
      const w = rand() > 0.7 ? 3 : rand() > 0.4 ? 2 : 1;
      out.push({ x, w });
      x += w + (rand() > 0.5 ? 2 : 1);
    }
    return out;
  }, [seed]);
  return (
    <svg viewBox="0 0 120 32" preserveAspectRatio="none" className={className} aria-hidden focusable="false">
      {bars.map((b, i) => (
        <rect key={i} x={b.x} y={0} width={b.w} height={32} fill="currentColor" />
      ))}
    </svg>
  );
}
