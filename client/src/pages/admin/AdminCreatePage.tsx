import { EVENT_CATEGORIES, type VenueView } from "@ticketforge/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Button, Notice } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { categories } from "../../lib/categories";
import { formatMinor } from "../../lib/format";

type Section = { name: string; rows: number; seatsPerRow: number };
type Tier = { name: string; price: number; colorHex: string };
type Setup = { scheduleId: string; title: string; ticketTypes: Array<{ id: string; name: string; priceMinor: number; colorHex: string }>; sections: Array<{ id: string; name: string; seatCount: number }> };

const localInput = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const palette = ["#7c3aed", "#d97706", "#0891b2", "#be123c", "#059669", "#4f46e5"];

/**
 * Venue -> event -> schedule (a draft), then publish: map each section to a ticket type and the
 * server materialises one inventory row per seat in a single set-based statement.
 */
export function AdminCreatePage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const venues = useQuery({ queryKey: ["admin", "venues"], queryFn: () => api<{ items: VenueView[] }>("/admin/venues") });

  const [venueId, setVenueId] = useState<string>("new");
  const [venue, setVenue] = useState({ name: "", city: "", address: "" });
  const [sections, setSections] = useState<Section[]>([{ name: "Stalls", rows: 10, seatsPerRow: 20 }]);
  const [event, setEvent] = useState({ title: "", category: "music", description: "" });
  const [startsAt, setStartsAt] = useState(() => localInput(new Date(Date.now() + 14 * 86_400_000)));
  const [duration, setDuration] = useState(3);
  const [salesOpenAt, setSalesOpenAt] = useState(() => localInput(new Date()));
  const [tiers, setTiers] = useState<Tier[]>([
    { name: "Premium", price: 2500, colorHex: palette[0]! },
    { name: "Standard", price: 1200, colorHex: palette[1]! },
  ]);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [pricing, setPricing] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What a failed attempt already created, so that trying again does not create it twice.
  const savedEvent = useRef<{ input: typeof event; id: string } | null>(null);

  const createDraft = async () => {
    setBusy(true);
    setError(null);
    try {
      let chosenVenue = venueId;
      if (venueId === "new") {
        const created = await api<{ id: string }>("/admin/venues", { method: "POST", body: { ...venue, sections: sections.map((s) => ({ ...s, accessibleRows: [] })) } });
        chosenVenue = created.id;
        await queryClient.invalidateQueries({ queryKey: ["admin", "venues"] });
        setVenueId(created.id);
      }
      if (savedEvent.current?.input !== event) {
        const created = await api<{ id: string }>("/admin/events", { method: "POST", body: event });
        savedEvent.current = { input: event, id: created.id };
      }
      const start = new Date(startsAt);
      const { scheduleId } = await api<{ scheduleId: string }>("/admin/schedules", {
        method: "POST",
        body: {
          eventId: savedEvent.current.id,
          venueId: chosenVenue,
          startsAt: start.toISOString(),
          endsAt: new Date(start.getTime() + duration * 3_600_000).toISOString(),
          salesOpenAt: new Date(salesOpenAt).toISOString(),
          ticketTypes: tiers.map((t) => ({ name: t.name, priceMinor: Math.round(t.price * 100), colorHex: t.colorHex })),
        },
      });
      const loaded = await api<Setup>(`/admin/schedules/${scheduleId}/setup`);
      setSetup(loaded);
      setPricing(Object.fromEntries(loaded.sections.map((s, i) => [s.id, loaded.ticketTypes[Math.min(i, loaded.ticketTypes.length - 1)]!.id])));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    if (!setup) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/schedules/${setup.scheduleId}/publish`, { method: "POST", body: { sectionPricing: Object.entries(pricing).map(([sectionId, ticketTypeId]) => ({ sectionId, ticketTypeId })) } });
      void queryClient.invalidateQueries({ queryKey: ["admin", "schedules"] });
      navigate(`/admin/schedules/${setup.scheduleId}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (setup) {
    return (
      <div className="mx-auto max-w-2xl space-y-5">
        <h2 className="font-display text-2xl font-semibold tracking-tight">Publish “{setup.title}”</h2>
        <p className="text-sm text-ink-300">Assign a ticket type to every section. Publishing creates one sellable inventory row per seat and opens sales at the time you chose.</p>
        <div className="card divide-y divide-ink-700">
          {setup.sections.map((section) => (
            <label key={section.id} className="flex items-center justify-between gap-4 px-4 py-3">
              <span>
                <span className="font-medium">{section.name}</span>
                <span className="text-sm text-ink-400"> · {section.seatCount} seats</span>
              </span>
              <select className="input w-56" value={pricing[section.id]} onChange={(e) => setPricing((p) => ({ ...p, [section.id]: e.target.value }))}>
                {setup.ticketTypes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} · {formatMinor(t.priceMinor)}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        {error && <Notice tone="danger">{error}</Notice>}
        <Button busy={busy} onClick={() => void publish()}>
          Publish and open sales
        </Button>
      </div>
    );
  }

  const capacity = sections.reduce((s, x) => s + x.rows * x.seatsPerRow, 0);
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h2 className="font-display text-2xl font-semibold tracking-tight">New show</h2>

      <section className="card space-y-4 p-5">
        <h2 className="font-semibold">1 · Venue</h2>
        <select className="input" value={venueId} onChange={(e) => setVenueId(e.target.value)}>
          <option value="new">+ Create a new venue</option>
          {venues.data?.items.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}, {v.city} ({v.capacity} seats)
            </option>
          ))}
        </select>
        {venueId === "new" && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <input className="input" placeholder="Venue name" value={venue.name} onChange={(e) => setVenue({ ...venue, name: e.target.value })} />
              <input className="input" placeholder="City" value={venue.city} onChange={(e) => setVenue({ ...venue, city: e.target.value })} />
              <input className="input" placeholder="Address" value={venue.address} onChange={(e) => setVenue({ ...venue, address: e.target.value })} />
            </div>
            <div className="space-y-2">
              <p className="label">Sections, front to back · {capacity.toLocaleString("en-IN")} seats</p>
              {sections.map((s, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input className="input flex-1" aria-label="Section name" value={s.name} onChange={(e) => setSections(sections.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                  <input className="input w-24" type="number" min={1} max={40} aria-label="Rows" value={s.rows} onChange={(e) => setSections(sections.map((x, j) => (j === i ? { ...x, rows: Number(e.target.value) } : x)))} />
                  <span className="text-ink-400">×</span>
                  <input className="input w-24" type="number" min={1} max={60} aria-label="Seats per row" value={s.seatsPerRow} onChange={(e) => setSections(sections.map((x, j) => (j === i ? { ...x, seatsPerRow: Number(e.target.value) } : x)))} />
                  <button className="rounded-lg p-2 text-ink-400 hover:text-red-300 disabled:opacity-30" disabled={sections.length === 1} onClick={() => setSections(sections.filter((_, j) => j !== i))} aria-label="Remove section">
                    <Trash2 className="size-4" />
                  </button>
                </div>
              ))}
              <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => setSections([...sections, { name: `Section ${sections.length + 1}`, rows: 6, seatsPerRow: 18 }])}>
                <Plus className="size-3.5" /> Add section
              </Button>
            </div>
          </div>
        )}
      </section>

      <section className="card space-y-4 p-5">
        <h2 className="font-semibold">2 · Event</h2>
        <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
          <input className="input" placeholder="Title" value={event.title} onChange={(e) => setEvent({ ...event, title: e.target.value })} />
          <select className="input" value={event.category} onChange={(e) => setEvent({ ...event, category: e.target.value })}>
            {EVENT_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {categories[c]?.label}
              </option>
            ))}
          </select>
        </div>
        <textarea className="input min-h-28" placeholder="Description (shown on the event page)" value={event.description} onChange={(e) => setEvent({ ...event, description: e.target.value })} />
      </section>

      <section className="card space-y-4 p-5">
        <h2 className="font-semibold">3 · Schedule and pricing</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>
            <span className="label">Starts</span>
            <input className="input" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
          </label>
          <label>
            <span className="label">Duration (hours)</span>
            <input className="input" type="number" min={0.5} step={0.5} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
          </label>
          <label>
            <span className="label">Sales open</span>
            <input className="input" type="datetime-local" value={salesOpenAt} onChange={(e) => setSalesOpenAt(e.target.value)} />
          </label>
        </div>
        <div className="space-y-2">
          <p className="label">Ticket types</p>
          {tiers.map((t, i) => (
            <div key={i} className="flex items-center gap-2">
              <input type="color" className="h-10 w-12 cursor-pointer rounded-lg border border-ink-600 bg-ink-800" aria-label="Colour" value={t.colorHex} onChange={(e) => setTiers(tiers.map((x, j) => (j === i ? { ...x, colorHex: e.target.value } : x)))} />
              <input className="input flex-1" aria-label="Ticket type name" value={t.name} onChange={(e) => setTiers(tiers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <span className="text-ink-400">₹</span>
              <input className="input w-32" type="number" min={1} aria-label="Price in rupees" value={t.price} onChange={(e) => setTiers(tiers.map((x, j) => (j === i ? { ...x, price: Number(e.target.value) } : x)))} />
              <button className="rounded-lg p-2 text-ink-400 hover:text-red-300 disabled:opacity-30" disabled={tiers.length === 1} onClick={() => setTiers(tiers.filter((_, j) => j !== i))} aria-label="Remove ticket type">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
          <Button variant="ghost" className="px-2 py-1 text-xs" onClick={() => setTiers([...tiers, { name: `Tier ${tiers.length + 1}`, price: 800, colorHex: palette[tiers.length % palette.length]! }])}>
            <Plus className="size-3.5" /> Add ticket type
          </Button>
        </div>
      </section>

      {error && <Notice tone="danger">{error}</Notice>}
      <Button busy={busy} onClick={() => void createDraft()}>
        Create draft and continue
      </Button>
    </div>
  );
}
