import { Baby, Cpu, Drama, Mic, Music, Trophy } from "lucide-react";
import type { ReactNode } from "react";

export type Motif = "rings" | "spotlight" | "curtain" | "pitch" | "circuit" | "confetti";

export interface Category {
  label: string;
  icon: (cls: string) => ReactNode;
  /** Poster palette: deep background, lit background, accent, highlight. */
  palette: readonly [string, string, string, string];
  motif: Motif;
}

/** Generated artwork per category: no external images to break, no third-party requests. */
export const categories: Record<string, Category> = {
  music: { label: "Music", icon: (c) => <Music className={c} />, palette: ["#1e1250", "#6d28d9", "#f472b6", "#fbcfe8"], motif: "rings" },
  comedy: { label: "Comedy", icon: (c) => <Mic className={c} />, palette: ["#3b1206", "#ea580c", "#fde047", "#fff7ed"], motif: "spotlight" },
  theatre: { label: "Theatre", icon: (c) => <Drama className={c} />, palette: ["#2a070c", "#b91c1c", "#fbbf24", "#fde68a"], motif: "curtain" },
  sports: { label: "Sports", icon: (c) => <Trophy className={c} />, palette: ["#022c22", "#059669", "#bef264", "#ecfdf5"], motif: "pitch" },
  tech: { label: "Tech", icon: (c) => <Cpu className={c} />, palette: ["#081236", "#2563eb", "#22d3ee", "#e0f2fe"], motif: "circuit" },
  family: { label: "Family", icon: (c) => <Baby className={c} />, palette: ["#3d0a3f", "#db2777", "#fde047", "#fdf2f8"], motif: "confetti" },
};

export function categoryOf(key: string): Category {
  return categories[key] ?? categories.music!;
}
