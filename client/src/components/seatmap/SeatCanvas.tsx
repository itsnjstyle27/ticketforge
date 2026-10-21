import type { SeatMapLayout } from "@ticketforge/shared";
import { Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMinor } from "../../lib/format";
import { PADDING, PITCH, buildIndex, fitScale, hitTest, sectionLabels } from "./geometry";

export const SEAT_COLORS = {
  held: "#3b4352",
  sold: "#232833",
  blocked: "#1a1e27",
  mine: "#fbbf24",
  selected: "#ffffff",
  marked: "#f43f5e",
};

interface Props {
  layout: SeatMapLayout;
  status: string;
  /** Seats the viewer has picked but not yet held. */
  selected: ReadonlySet<string>;
  /** Seats in the viewer's active hold. */
  mine: ReadonlySet<string>;
  /** Admin mode: seats marked for a block/unblock operation. */
  marked?: ReadonlySet<string>;
  /** Whether a seat at this index can be clicked. */
  isClickable: (index: number) => boolean;
  onSeatClick: (index: number) => void;
}

const STATE_LABEL: Record<string, string> = { A: "Available", H: "On hold", S: "Sold", B: "Unavailable" };

/**
 * One <canvas>, not 4,000 DOM nodes. Thousands of elements with their own listeners and
 * status-driven re-renders stutter on a mid-range phone; a canvas repaints the whole map in one pass
 * and hit-testing goes through a spatial index. The accessible list view (SeatList) provides the same
 * selection with a keyboard and a screen reader.
 */
export function SeatCanvas({ layout, status, selected, mine, marked, isClickable, onSeatClick }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  // The hovered seat drives a repaint; the tooltip position does not (it only moves a <div>).
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [tip, setTip] = useState<{ left: number; top: number } | null>(null);
  const index = useMemo(() => buildIndex(layout), [layout]);
  const labels = useMemo(() => sectionLabels(layout), [layout]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const scale = width ? fitScale(layout, width, zoom) : 0;
  const cssWidth = Math.ceil(layout.bounds.width * scale + PADDING * 2);
  const cssHeight = Math.ceil(layout.bounds.height * scale + PADDING * 2);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !scale) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = cssWidth * dpr;
    canvas.height = cssHeight * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    const tx = (x: number) => PADDING + x * scale;
    const ty = (y: number) => PADDING + y * scale;

    // Stage
    const stageW = layout.bounds.width * 0.55;
    const stageX = (layout.bounds.width - stageW) / 2;
    const grad = ctx.createLinearGradient(0, ty(8), 0, ty(40));
    grad.addColorStop(0, "rgba(251,191,36,0.35)");
    grad.addColorStop(1, "rgba(251,191,36,0.05)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(tx(stageX), ty(8), stageW * scale, 30 * scale, 10 * scale);
    ctx.fill();
    ctx.fillStyle = "rgba(252,211,77,0.9)";
    ctx.font = `600 ${Math.max(9, 11 * scale)}px ui-sans-serif, system-ui`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("STAGE", tx(layout.bounds.width / 2), ty(23));

    // Section names
    ctx.fillStyle = "#9aa3b2";
    ctx.font = `600 ${Math.max(9, 12 * scale)}px ui-sans-serif, system-ui`;
    for (const label of labels) {
      const section = layout.sections.find((s) => s.name === label.name);
      ctx.fillText(`${label.name}${section ? ` · ${formatMinor(section.priceMinor)}` : ""}`, tx(label.x), ty(label.y));
    }

    // Seats
    const size = PITCH * 0.74 * scale;
    const radius = Math.min(size * 0.3, 6);
    layout.seats.forEach((seat, i) => {
      const state = status[i] ?? "B";
      const x = tx(seat.x) - size / 2;
      const y = ty(seat.y) - size / 2;
      let fill: string;
      if (mine.has(seat.seatId)) fill = SEAT_COLORS.mine;
      else if (selected.has(seat.seatId)) fill = SEAT_COLORS.selected;
      else if (state === "A") fill = layout.sections[seat.sectionIdx]?.colorHex ?? "#64748b";
      else if (state === "H") fill = SEAT_COLORS.held;
      else if (state === "S") fill = SEAT_COLORS.sold;
      else fill = SEAT_COLORS.blocked;
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.roundRect(x, y, size, size, radius);
      ctx.fill();

      if (selected.has(seat.seatId)) {
        ctx.strokeStyle = layout.sections[seat.sectionIdx]?.colorHex ?? "#fff";
        ctx.lineWidth = Math.max(1.5, 2.5 * scale);
        ctx.stroke();
      }
      if (marked?.has(seat.seatId)) {
        ctx.strokeStyle = SEAT_COLORS.marked;
        ctx.lineWidth = Math.max(1.5, 2.5 * scale);
        ctx.stroke();
      }
      if (state === "B" && !mine.has(seat.seatId)) {
        ctx.strokeStyle = "#3b4352";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + size * 0.25, y + size * 0.25);
        ctx.lineTo(x + size * 0.75, y + size * 0.75);
        ctx.stroke();
      }
      if (seat.accessible && state === "A" && !selected.has(seat.seatId) && size > 10) {
        ctx.fillStyle = "rgba(255,255,255,0.85)";
        ctx.beginPath();
        ctx.arc(x + size / 2, y + size / 2, size * 0.14, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    if (hoverIndex !== null) {
      const seat = layout.seats[hoverIndex]!;
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(tx(seat.x) - size / 2 - 2, ty(seat.y) - size / 2 - 2, size + 4, size + 4, radius + 2);
      ctx.stroke();
    }
  }, [layout, status, selected, mine, marked, labels, scale, cssWidth, cssHeight, hoverIndex]);

  const locate = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - rect.left - PADDING) / scale;
      const y = (event.clientY - rect.top - PADDING) / scale;
      return { i: hitTest(layout, index, x, y), left: event.clientX - rect.left, top: event.clientY - rect.top };
    },
    [layout, index, scale],
  );

  const hovered = hoverIndex !== null ? layout.seats[hoverIndex] : null;
  const hoveredState = hoverIndex !== null ? (status[hoverIndex] ?? "B") : null;

  return (
    <div className="relative">
      <div className="absolute top-2 right-2 z-10 flex flex-col overflow-hidden rounded-lg border border-ink-600 bg-ink-800/90">
        <button className="p-1.5 text-ink-200 hover:bg-ink-700 disabled:opacity-40" onClick={() => setZoom((z) => Math.min(z + 0.5, 4))} disabled={zoom >= 4} aria-label="Zoom in">
          <Plus className="size-4" />
        </button>
        <button className="border-t border-ink-600 p-1.5 text-ink-200 hover:bg-ink-700 disabled:opacity-40" onClick={() => setZoom((z) => Math.max(z - 0.5, 1))} disabled={zoom <= 1} aria-label="Zoom out">
          <Minus className="size-4" />
        </button>
      </div>
      <div ref={wrapRef} className="max-h-[70dvh] overflow-auto overscroll-contain rounded-xl">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={`Seat map with ${layout.seats.length} seats. Use the list view for keyboard and screen reader selection.`}
          style={{ width: cssWidth || "100%", height: cssHeight || 200, touchAction: zoom > 1 ? "pan-x pan-y" : "pan-y" }}
          onPointerMove={(e) => {
            const { i, left, top } = locate(e);
            setHoverIndex(i);
            setTip(i === null ? null : { left, top });
            e.currentTarget.style.cursor = i !== null && isClickable(i) ? "pointer" : "default";
          }}
          onPointerLeave={() => {
            setHoverIndex(null);
            setTip(null);
          }}
          onClick={(e) => {
            const { i } = locate(e);
            if (i !== null && isClickable(i)) onSeatClick(i);
          }}
        />
      </div>
      {hovered && tip && (
        <div
          className="pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-full rounded-lg border border-ink-600 bg-ink-800 px-3 py-2 text-xs shadow-xl"
          style={{ left: Math.min(Math.max(tip.left, 70), cssWidth - 70), top: tip.top - 12 }}
        >
          <p className="font-semibold text-ink-100">
            {hovered.label}
            {hovered.accessible ? " · ♿" : ""}
          </p>
          <p className="text-ink-300">
            {mine.has(hovered.seatId) ? "Held by you" : STATE_LABEL[hoveredState ?? "B"]}
            {hoveredState === "A" && ` · ${formatMinor(layout.sections[hovered.sectionIdx]?.priceMinor ?? 0)}`}
          </p>
        </div>
      )}
    </div>
  );
}
