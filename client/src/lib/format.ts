export { formatMinor } from "@ticketforge/shared";

const TZ = "Asia/Kolkata";

export function formatDate(iso: string, options: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }) {
  return new Intl.DateTimeFormat("en-IN", { ...options, timeZone: TZ }).format(new Date(iso));
}

export function formatTime(iso: string) {
  return new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", timeZone: TZ }).format(new Date(iso));
}

export function formatDateTime(iso: string) {
  return `${formatDate(iso)}, ${formatTime(iso)}`;
}

export function formatDuration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function relativeTime(iso: string, now = Date.now()) {
  const diff = new Date(iso).getTime() - now;
  const abs = Math.abs(diff);
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
    ["second", 1000],
  ];
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, ms] of units) if (abs >= ms || unit === "second") return rtf.format(Math.round(diff / ms), unit);
  return "";
}

export function titleCase(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase().replaceAll("_", " ");
}

/**
 * Seat labels are "<section> <row><number>" (e.g. "Floor A B12"). Split them for ticket layouts;
 * anything that does not match comes back whole as the section.
 */
export function parseSeatLabel(label: string): { section: string; row: string | null; seat: string | null } {
  const match = /^(.*\S)\s+([A-Z]{1,3})(\d+)$/.exec(label.trim());
  if (!match) return { section: label, row: null, seat: null };
  return { section: match[1]!, row: match[2]!, seat: match[3]! };
}
