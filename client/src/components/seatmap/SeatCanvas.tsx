import type { SeatMapLayout } from "@ticketforge/shared";
import { Accessibility, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMinor } from "../../lib/format";
import { PADDING, PITCH, buildIndex, fitScale, hitTest, rowLabels, sectionLabels } from "./geometry";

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
  /** Section to spotlight (others are dimmed), e.g. while hovering its price. */
  focusSection?: number | null;
  /** Whether a seat at this index can be clicked. */
  isClickable: (index: number) => boolean;
  onSeatClick: (index: number) => void;
}

const STATE_LABEL: Record<string, string> = { A: "Available", H: "On hold", S: "Sold", B: "Unavailable" };
const DISPLAY_FONT = `"Bricolage Grotesque Variable", ui-sans-serif, system-ui`;
const UI_FONT = `"Inter Variable", ui-sans-serif, system-ui`;

/**
 * One <canvas>, not 4,000 DOM nodes. Thousands of elements with their own listeners and
 * status-driven re-renders stutter on a mid-range phone; a canvas repaints the whole map in one pass
 * and hit-testing goes through a spatial index. The accessible list view (SeatList) provides the same
 * selection with a keyboard and a screen reader.
 */
export function SeatCanvas({ layout, status, selected, mine, marked, focusSection = null, isClickable, onSeatClick }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  // Canvas text does not re-render when a web font arrives, so repaint once fonts are ready.
  const [fontsReady, setFontsReady] = useState(false);
  // The hovered seat drives a repaint; the tooltip position does not (it only moves a <div>).
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [tip, setTip] = useState<{ left: number; top: number } | null>(null);
  const index = useMemo(() => buildIndex(layout), [layout]);
  const labels = useMemo(() => sectionLabels(layout), [layout]);
  const rows = useMemo(() => rowLabels(layout), [layout]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => live && setFontsReady(true));
    return () => {
      live = false;
    };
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
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // Stage: a lit apron that curves toward the audience.
    const cx = tx(layout.bounds.width / 2);
    const half = layout.bounds.width * 0.3 * scale;
    const top = ty(4);
    const depth = 30 * scale;
    const apron = new Path2D();
    apron.moveTo(cx - half, top);
    apron.lineTo(cx + half, top);
    apron.quadraticCurveTo(cx, top + depth * 2, cx - half, top);
    const light = ctx.createLinearGradient(0, top, 0, top + depth);
    light.addColorStop(0, "rgba(251,191,36,0.4)");
    light.addColorStop(1, "rgba(251,191,36,0.06)");
    ctx.fillStyle = light;
    ctx.fill(apron);
    ctx.save();
    ctx.shadowColor = "rgba(251,191,36,0.8)";
    ctx.shadowBlur = 14;
    ctx.strokeStyle = "rgba(252,211,77,0.9)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx + half, top);
    ctx.quadraticCurveTo(cx, top + depth * 2, cx - half, top);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = "rgba(253,230,138,0.95)";
    ctx.font = `700 ${Math.max(9, 11 * scale)}px ${UI_FONT}`;
    ctx.letterSpacing = `${Math.max(2, 4 * scale)}px`;
    ctx.fillText("STAGE", cx, top + depth * 0.5);
    ctx.letterSpacing = "0px";

    // Section names with their price.
    ctx.font = `600 ${Math.max(10, 13 * scale)}px ${DISPLAY_FONT}`;
    for (const [i, label] of labels.entries()) {
      const section = layout.sections[i];
      ctx.globalAlpha = focusSection === null || focusSection === i ? 1 : 0.3;
      ctx.fillStyle = "#c7ccd6";
      ctx.fillText(`${label.name}${section ? `  ${formatMinor(section.priceMinor)}` : ""}`, tx(label.x), ty(label.y));
    }
    ctx.globalAlpha = 1;

    // Row letters at both ends of each row.
    if (scale > 0.45) {
      ctx.fillStyle = "#6b7487";
      ctx.font = `600 ${Math.max(8, 10 * scale)}px ${UI_FONT}`;
      for (const row of rows) {
        ctx.fillText(row.text, tx(row.left), ty(row.y));
        ctx.fillText(row.text, tx(row.right), ty(row.y));
      }
    }

    // Seats, drawn as a chair: a short backrest above a cushion.
    const size = PITCH * 0.76 * scale;
    const radius = Math.min(size * 0.28, 5);
    const chair = (x: number, y: number) => {
      ctx.roundRect(x + size * 0.1, y, size * 0.8, size * 0.3, radius * 0.7);
      ctx.roundRect(x, y + size * 0.36, size, size * 0.64, radius);
    };
    layout.seats.forEach((seat, i) => {
      const state = status[i] ?? "B";
      const x = tx(seat.x) - size / 2;
      const y = ty(seat.y) - size / 2;
      const isMine = mine.has(seat.seatId);
      const isSelected = selected.has(seat.seatId);
      const sectionColor = layout.sections[seat.sectionIdx]?.colorHex ?? "#64748b";
      let fill: string;
      if (isMine) fill = SEAT_COLORS.mine;
      else if (isSelected) fill = SEAT_COLORS.selected;
      else if (state === "A") fill = sectionColor;
      else if (state === "H") fill = SEAT_COLORS.held;
      else if (state === "S") fill = SEAT_COLORS.sold;
      else fill = SEAT_COLORS.blocked;
      ctx.globalAlpha = focusSection === null || focusSection === seat.sectionIdx || isMine || isSelected ? 1 : 0.18;
      ctx.fillStyle = fill;
      ctx.beginPath();
      chair(x, y);
      ctx.fill();

      if (isSelected || marked?.has(seat.seatId)) {
        ctx.strokeStyle = marked?.has(seat.seatId) ? SEAT_COLORS.marked : sectionColor;
        ctx.lineWidth = Math.max(1.5, 2.5 * scale);
        ctx.beginPath();
        ctx.roundRect(x - 2, y - 2, size + 4, size + 4, radius + 2);
        ctx.stroke();
      }
      if (state === "B" && !isMine) {
        ctx.strokeStyle = "#3b4352";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x + size * 0.25, y + size * 0.45);
        ctx.lineTo(x + size * 0.75, y + size * 0.9);
        ctx.stroke();
      }
      if (seat.accessible && state === "A" && !isSelected && size > 10) {
        ctx.fillStyle = "rgba(255,255,255,0.9)";
        ctx.beginPath();
        ctx.arc(x + size / 2, y + size * 0.68, size * 0.13, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    ctx.globalAlpha = 1;

    if (hoverIndex !== null) {
      const seat = layout.seats[hoverIndex]!;
      ctx.save();
      ctx.shadowColor = "rgba(255,255,255,0.6)";
      ctx.shadowBlur = 10;
      ctx.strokeStyle = "rgba(255,255,255,0.95)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(tx(seat.x) - size / 2 - 3, ty(seat.y) - size / 2 - 3, size + 6, size + 6, radius + 3);
      ctx.stroke();
      ctx.restore();
    }
  }, [layout, status, selected, mine, marked, focusSection, labels, rows, scale, cssWidth, cssHeight, hoverIndex, fontsReady]);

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
  const hoveredSection = hovered ? layout.sections[hovered.sectionIdx] : undefined;

  return (
    <div className="relative rounded-xl bg-[radial-gradient(ellipse_at_top,rgba(251,191,36,0.06),transparent_60%)]">
      <div className="absolute top-2 right-2 z-10 flex flex-col overflow-hidden rounded-xl border border-ink-600 bg-ink-850/90 shadow-lg shadow-black/30 backdrop-blur">
        <button className="p-2 text-ink-200 hover:bg-ink-700 disabled:opacity-40" onClick={() => setZoom((z) => Math.min(z + 0.5, 4))} disabled={zoom >= 4} aria-label="Zoom in">
          <Plus className="size-4" />
        </button>
        <button className="border-t border-ink-600 p-2 text-ink-200 hover:bg-ink-700 disabled:opacity-40" onClick={() => setZoom((z) => Math.max(z - 0.5, 1))} disabled={zoom <= 1} aria-label="Zoom out">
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
          className="pointer-events-none absolute z-20 min-w-36 -translate-x-1/2 -translate-y-full rounded-xl border border-ink-600 bg-ink-850/95 px-3 py-2 text-xs shadow-2xl shadow-black/50 backdrop-blur"
          style={{ left: Math.min(Math.max(tip.left, 80), cssWidth - 80), top: tip.top - 14 }}
        >
          <p className="flex items-center gap-1.5 font-semibold text-ink-100">
            <span className="size-2.5 rounded-sm" style={{ background: hoveredSection?.colorHex }} />
            {hoveredSection?.name}, row {hovered.row}, seat {hovered.number}
          </p>
          <p className="mt-0.5 flex items-center justify-between gap-3 text-ink-300">
            <span>{mine.has(hovered.seatId) ? "Held by you" : STATE_LABEL[hoveredState ?? "B"]}</span>
            {hoveredState === "A" && <span className="font-semibold text-ink-100 tabular-nums">{formatMinor(hoveredSection?.priceMinor ?? 0)}</span>}
          </p>
          {hovered.accessible && (
            <p className="mt-1 flex items-center gap-1 text-sky-300">
              <Accessibility className="size-3" /> Wheelchair accessible
            </p>
          )}
        </div>
      )}
    </div>
  );
}
