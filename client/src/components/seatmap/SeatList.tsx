import type { SeatMapLayout } from "@ticketforge/shared";
import { useMemo } from "react";
import { formatMinor } from "../../lib/format";

interface Props {
  layout: SeatMapLayout;
  status: string;
  selected: ReadonlySet<string>;
  mine: ReadonlySet<string>;
  isClickable: (index: number) => boolean;
  onSeatClick: (index: number) => void;
}

/**
 * The accessible seat map: every seat is a real button with a full spoken label, grouped by section
 * and row, operable by keyboard. A canvas has none of that, and for a ticketing system this is a legal
 * requirement as much as a nicety.
 */
export function SeatList({ layout, status, selected, mine, isClickable, onSeatClick }: Props) {
  const groups = useMemo(() => {
    const bySection = layout.sections.map((section) => ({ section, rows: new Map<string, number[]>() }));
    layout.seats.forEach((seat, i) => {
      const rows = bySection[seat.sectionIdx]!.rows;
      const list = rows.get(seat.row);
      if (list) list.push(i);
      else rows.set(seat.row, [i]);
    });
    return bySection;
  }, [layout]);

  return (
    <div className="max-h-[70dvh] space-y-6 overflow-y-auto pr-1">
      {groups.map(({ section, rows }) => (
        <section key={section.id} aria-label={`${section.name}, ${formatMinor(section.priceMinor)} per seat`}>
          <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <span className="size-3 rounded-sm" style={{ background: section.colorHex }} aria-hidden />
            {section.name} <span className="font-normal text-ink-400">· {formatMinor(section.priceMinor)}</span>
          </h3>
          <div className="space-y-1.5">
            {[...rows].map(([row, seats]) => {
              const free = seats.filter((i) => status[i] === "A").length;
              return (
                <div key={row} role="group" aria-label={`Row ${row}, ${free} available`} className="flex items-center gap-2">
                  <span className="w-7 shrink-0 text-xs font-medium text-ink-400">{row}</span>
                  <div className="flex flex-wrap gap-1">
                    {seats.map((i) => {
                      const seat = layout.seats[i]!;
                      const state = status[i];
                      const isMine = mine.has(seat.seatId);
                      const isSelected = selected.has(seat.seatId);
                      const stateText = isMine ? "held by you" : isSelected ? "selected" : state === "A" ? "available" : state === "S" ? "sold" : state === "H" ? "on hold" : "unavailable";
                      return (
                        <button
                          key={seat.seatId}
                          type="button"
                          disabled={!isClickable(i)}
                          aria-pressed={isSelected}
                          aria-label={`${seat.label}${seat.accessible ? ", wheelchair accessible" : ""}, ${stateText}`}
                          onClick={() => onSeatClick(i)}
                          className={`h-7 min-w-7 rounded-md px-1 text-[11px] font-semibold tabular-nums transition-colors ${
                            isMine
                              ? "bg-brand-400 text-ink-950"
                              : isSelected
                                ? "bg-white text-ink-950 ring-2"
                                : state === "A"
                                  ? "bg-ink-700 text-ink-100 hover:bg-ink-600"
                                  : "cursor-not-allowed bg-ink-850 text-ink-500 line-through"
                          }`}
                          style={isSelected ? { boxShadow: `0 0 0 2px ${section.colorHex}` } : undefined}
                        >
                          {seat.number}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

/** Chair-shaped swatch matching the canvas seats. */
export function SeatSwatch({ color, outline = false }: { color: string; outline?: boolean }) {
  return (
    <svg viewBox="0 0 14 14" className="size-3.5 shrink-0" aria-hidden>
      <rect x="1.4" y="0.5" width="11.2" height="4" rx="1.4" fill={color} stroke={outline ? "#3b4352" : "none"} />
      <rect x="0.5" y="5.5" width="13" height="8" rx="2.2" fill={color} stroke={outline ? "#3b4352" : "none"} />
    </svg>
  );
}

/** Seat states. Section colours (what "available" looks like) are shown by the ticket type picker. */
export function SeatLegend() {
  const item = (color: string, label: string, outline = false) => (
    <span className="inline-flex items-center gap-1.5">
      <SeatSwatch color={color} outline={outline} />
      {label}
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-ink-300">
      {item("#ffffff", "Selected")}
      {item("#fbbf24", "Your hold")}
      {item("#3b4352", "On hold")}
      {item("#232833", "Sold", true)}
      <span className="inline-flex items-center gap-1.5">
        <span className="grid size-3.5 place-items-center rounded-[3px] bg-ink-500">
          <span className="size-1.5 rounded-full bg-white" />
        </span>
        Wheelchair space
      </span>
    </div>
  );
}
