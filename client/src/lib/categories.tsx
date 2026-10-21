import { Baby, Cpu, Drama, Mic, Music, Trophy } from "lucide-react";
import type { ReactNode } from "react";

/** Generated artwork per category: no external images to break, no third-party requests. */
export const categories: Record<string, { label: string; gradient: string; icon: (cls: string) => ReactNode }> = {
  music: { label: "Music", gradient: "from-violet-600 via-fuchsia-600 to-rose-500", icon: (c) => <Music className={c} /> },
  comedy: { label: "Comedy", gradient: "from-amber-500 via-orange-500 to-red-500", icon: (c) => <Mic className={c} /> },
  theatre: { label: "Theatre", gradient: "from-rose-700 via-red-600 to-amber-600", icon: (c) => <Drama className={c} /> },
  sports: { label: "Sports", gradient: "from-emerald-600 via-teal-600 to-cyan-600", icon: (c) => <Trophy className={c} /> },
  tech: { label: "Tech", gradient: "from-sky-600 via-indigo-600 to-violet-700", icon: (c) => <Cpu className={c} /> },
  family: { label: "Family", gradient: "from-lime-500 via-emerald-500 to-sky-500", icon: (c) => <Baby className={c} /> },
};

export function categoryOf(key: string) {
  return categories[key] ?? categories.music!;
}
