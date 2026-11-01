import { type ReactNode, useId, useMemo } from "react";
import { type Motif, categoryOf } from "../lib/categories";
import { randomFrom } from "../lib/random";

const W = 400;
const H = 250;

/**
 * Poster art generated from the event itself: the category picks a palette and a motif, the seed
 * (the event title) places it. The same event always gets the same poster on every page and device,
 * and nothing is fetched from a third party.
 */
export function Poster({ seed, category, className = "" }: { seed: string; category: string; className?: string }) {
  const id = useId().replace(/:/g, "");
  const { palette, motif } = categoryOf(category);
  const [deep, lit, accent, light] = palette;
  const shapes = useMemo(() => drawMotif(motif, randomFrom(seed), { lit, accent, light }), [motif, seed, lit, accent, light]);
  const glow = useMemo(() => {
    const rand = randomFrom(`${seed}:glow`);
    return { x: 55 + rand() * 35, y: 10 + rand() * 30 };
  }, [seed]);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" className={className} aria-hidden focusable="false">
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor={deep} />
          <stop offset="1" stopColor={lit} />
        </linearGradient>
        <radialGradient id={`${id}-glow`} cx={`${glow.x}%`} cy={`${glow.y}%`} r="65%">
          <stop offset="0" stopColor={light} stopOpacity="0.45" />
          <stop offset="1" stopColor={light} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-vignette`} cx="50%" cy="45%" r="75%">
          <stop offset="0.55" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.55" />
        </radialGradient>
        <linearGradient id={`${id}-beam`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={light} stopOpacity="0.55" />
          <stop offset="1" stopColor={light} stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width={W} height={H} fill={`url(#${id}-bg)`} />
      <rect width={W} height={H} fill={`url(#${id}-glow)`} />
      {shapes(id)}
      <rect width={W} height={H} fill={`url(#${id}-vignette)`} />
    </svg>
  );
}

type Colors = { lit: string; accent: string; light: string };

function drawMotif(motif: Motif, rand: () => number, c: Colors): (id: string) => ReactNode {
  const between = (min: number, max: number) => min + rand() * (max - min);
  switch (motif) {
    case "rings": {
      // A record, or sound spreading from a speaker, plus an equaliser along the bottom.
      const cx = between(240, 330);
      const cy = between(70, 140);
      const rings = Array.from({ length: 9 }, (_, i) => 18 + i * between(15, 19));
      const bars = Array.from({ length: 26 }, () => between(10, 70));
      return () => (
        <>
          {rings.map((r, i) => (
            <circle key={i} cx={cx} cy={cy} r={r} fill="none" stroke={i % 3 === 0 ? c.accent : c.light} strokeOpacity={0.5 - i * 0.04} strokeWidth={i % 3 === 0 ? 3 : 1.25} />
          ))}
          <circle cx={cx} cy={cy} r={10} fill={c.accent} />
          {bars.map((h, i) => (
            <rect key={i} x={8 + i * 15} y={H - h} width={8} height={h} rx={3} fill={c.light} fillOpacity={0.14 + (i % 4) * 0.05} />
          ))}
        </>
      );
    }
    case "spotlight": {
      // A single spotlight cone on an empty stage, and the pool of light it throws.
      const x = between(150, 280);
      const spread = between(70, 110);
      const dots = Array.from({ length: 28 }, () => ({ x: between(0, W), y: between(0, H * 0.7), r: between(0.8, 2.2) }));
      return (id) => (
        <>
          {dots.map((d, i) => (
            <circle key={i} cx={d.x} cy={d.y} r={d.r} fill={c.light} fillOpacity={0.35} />
          ))}
          <path d={`M${x - 14} -10 L${x + 14} -10 L${x + spread} ${H - 40} L${x - spread} ${H - 40} Z`} fill={`url(#${id}-beam)`} />
          <ellipse cx={x} cy={H - 40} rx={spread + 10} ry={18} fill={c.accent} fillOpacity={0.55} />
          <ellipse cx={x} cy={H - 40} rx={spread * 0.55} ry={9} fill={c.light} fillOpacity={0.7} />
          <rect x={0} y={H - 28} width={W} height={28} fill="#000" fillOpacity={0.25} />
        </>
      );
    }
    case "curtain": {
      // Stage curtains: folds drawn as overlapping arches, drawn back to reveal a lit opening.
      const folds = 9;
      const opening = between(110, 170);
      const swag = between(28, 44);
      const fold = (x0: number, width: number, key: string, opacity: number) =>
        Array.from({ length: folds }, (_, i) => {
          const fx = x0 + (i * width) / folds;
          const fw = width / folds;
          return <path key={`${key}${i}`} d={`M${fx} 0 Q${fx + fw / 2} ${H * 0.55} ${fx} ${H} L${fx + fw} ${H} Q${fx + fw / 2} ${H * 0.55} ${fx + fw} 0 Z`} fill={i % 2 ? c.lit : "#000"} fillOpacity={opacity} />;
        });
      const side = (W - opening) / 2;
      return () => (
        <>
          <ellipse cx={W / 2} cy={H + 10} rx={opening * 0.7} ry={60} fill={c.accent} fillOpacity={0.35} />
          {fold(0, side, "l", 0.45)}
          {fold(W - side, side, "r", 0.45)}
          <path d={`M0 0 L${W} 0 L${W} ${swag} Q${W * 0.75} ${swag * 2.1} ${W / 2} ${swag} Q${W * 0.25} ${swag * 2.1} 0 ${swag} Z`} fill="#000" fillOpacity={0.4} />
          <path d={`M0 ${swag} Q${W * 0.25} ${swag * 2.1} ${W / 2} ${swag} Q${W * 0.75} ${swag * 2.1} ${W} ${swag}`} fill="none" stroke={c.accent} strokeWidth={3} strokeOpacity={0.8} />
        </>
      );
    }
    case "pitch": {
      // Pitch markings at an angle, with floodlight streaks.
      const angle = between(-24, -10);
      const stripes = Array.from({ length: 8 }, (_, i) => i);
      return () => (
        <>
          <g transform={`rotate(${angle} ${W / 2} ${H / 2})`}>
            {stripes.map((i) => (
              <rect key={i} x={-120 + i * 90} y={-150} width={45} height={H + 300} fill="#000" fillOpacity={0.12} />
            ))}
            <g fill="none" stroke={c.light} strokeOpacity={0.55} strokeWidth={2.5}>
              <line x1={W / 2} y1={-120} x2={W / 2} y2={H + 120} />
              <circle cx={W / 2} cy={H / 2} r={52} />
              <rect x={-60} y={H / 2 - 70} width={120} height={140} />
              <rect x={W - 60} y={H / 2 - 70} width={120} height={140} />
            </g>
            <circle cx={W / 2} cy={H / 2} r={5} fill={c.accent} />
          </g>
          <path d={`M${W} 0 L${W - 70} 0 L${W * 0.35} ${H} L${W * 0.55} ${H} Z`} fill={c.accent} fillOpacity={0.12} />
        </>
      );
    }
    case "circuit": {
      // A grid with a small network of lit nodes, the shape of a distributed system.
      const nodes = Array.from({ length: 9 }, () => ({ x: Math.round(between(40, W - 30) / 25) * 25, y: Math.round(between(25, H - 25) / 25) * 25 }));
      const edges = nodes.slice(1).map((n, i) => [nodes[Math.floor(rand() * (i + 1))]!, n] as const);
      return () => (
        <>
          <g stroke={c.light} strokeOpacity={0.08}>
            {Array.from({ length: W / 25 + 1 }, (_, i) => (
              <line key={`v${i}`} x1={i * 25} y1={0} x2={i * 25} y2={H} />
            ))}
            {Array.from({ length: H / 25 + 1 }, (_, i) => (
              <line key={`h${i}`} x1={0} y1={i * 25} x2={W} y2={i * 25} />
            ))}
          </g>
          {edges.map(([a, b], i) => (
            <path key={i} d={`M${a.x} ${a.y} L${b.x} ${a.y} L${b.x} ${b.y}`} fill="none" stroke={c.accent} strokeOpacity={0.6} strokeWidth={2} />
          ))}
          {nodes.map((n, i) => (
            <g key={i}>
              <circle cx={n.x} cy={n.y} r={i === 0 ? 11 : 7} fill={c.accent} fillOpacity={0.2} />
              <circle cx={n.x} cy={n.y} r={i === 0 ? 5 : 3.5} fill={i === 0 ? c.light : c.accent} />
            </g>
          ))}
        </>
      );
    }
    case "confetti": {
      // Balloons and confetti.
      const blobs = Array.from({ length: 6 }, () => ({ x: between(20, W - 20), y: between(20, H - 20), r: between(18, 52) }));
      const bits = Array.from({ length: 34 }, () => ({ x: between(0, W), y: between(0, H), w: between(4, 9), rot: between(0, 180), lit: rand() > 0.5 }));
      return () => (
        <>
          {blobs.map((b, i) => (
            <circle key={i} cx={b.x} cy={b.y} r={b.r} fill={i % 2 ? c.accent : c.light} fillOpacity={i % 2 ? 0.35 : 0.16} />
          ))}
          {bits.map((b, i) => (
            <rect key={i} x={b.x} y={b.y} width={b.w} height={b.w * 0.45} rx={1} fill={b.lit ? c.accent : c.light} fillOpacity={0.8} transform={`rotate(${b.rot} ${b.x} ${b.y})`} />
          ))}
          <path d={`M0 ${H - 34} Q${W * 0.25} ${H - 64} ${W / 2} ${H - 34} T${W} ${H - 34}`} fill="none" stroke={c.light} strokeOpacity={0.5} strokeWidth={3} />
        </>
      );
    }
  }
}
