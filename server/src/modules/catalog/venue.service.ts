import type { CreateVenueInput, VenueView } from "@ticketforge/shared";
import { transaction, db } from "../../infra/db.js";
import { audit } from "../admin/audit.js";

/** Layout geometry, in abstract units the canvas scales to fit. */
export const SEAT_PITCH = 26;
const ROW_PITCH = 28;
const SECTION_GAP = 60;
const AISLE = 30;
const STAGE_DEPTH = 70;

/** Row labels A..Z, then AA, AB, ... (row 1 is nearest the stage). */
export function rowLabel(index: number): string {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

interface SeatSpec {
  rowLabel: string;
  seatNumber: number;
  label: string;
  posX: number;
  posY: number;
  isAccessible: boolean;
}

/**
 * Generate seat coordinates for stacked sections facing a stage at the top. Wide rows get a centre
 * aisle. Pure, so it is unit-tested; the same coordinates drive the canvas hit-testing.
 */
export function generateSectionSeats(sections: CreateVenueInput["sections"]): SeatSpec[][] {
  const widthOf = (s: CreateVenueInput["sections"][number]) => s.seatsPerRow * SEAT_PITCH + (s.seatsPerRow >= 14 ? AISLE : 0);
  const maxWidth = Math.max(...sections.map(widthOf));
  let y = STAGE_DEPTH;
  return sections.map((section) => {
    const offsetX = (maxWidth - widthOf(section)) / 2;
    const aisleAfter = section.seatsPerRow >= 14 ? Math.ceil(section.seatsPerRow / 2) : Infinity;
    const accessible = new Set(section.accessibleRows);
    const seats: SeatSpec[] = [];
    for (let r = 0; r < section.rows; r++) {
      const row = rowLabel(r);
      for (let n = 1; n <= section.seatsPerRow; n++) {
        seats.push({
          rowLabel: row,
          seatNumber: n,
          label: `${section.name} ${row}${n}`,
          posX: Math.round(offsetX + (n - 0.5) * SEAT_PITCH + (n > aisleAfter ? AISLE : 0)),
          posY: Math.round(y + (r + 0.5) * ROW_PITCH),
          isAccessible: accessible.has(r + 1),
        });
      }
    }
    y += section.rows * ROW_PITCH + SECTION_GAP;
    return seats;
  });
}

export async function createVenue(input: CreateVenueInput, actor: { id: bigint; ip?: string }) {
  const layout = generateSectionSeats(input.sections);
  const capacity = layout.reduce((sum, seats) => sum + seats.length, 0);
  return transaction(
    async (tx) => {
      const venue = await tx.venue.create({ data: { name: input.name, city: input.city, address: input.address, capacity } });
      for (const [i, spec] of input.sections.entries()) {
        const section = await tx.section.create({ data: { venueId: venue.id, name: spec.name, displayOrder: i + 1 } });
        await tx.seat.createMany({ data: layout[i]!.map((s) => ({ ...s, sectionId: section.id })) });
      }
      await audit(tx, { actorId: actor.id, action: "VENUE_CREATE", entityType: "venue", entityId: venue.id.toString(), after: { name: venue.name, capacity }, ipAddress: actor.ip });
      return { id: venue.id.toString(), capacity };
    },
    { timeoutMs: 30_000 },
  );
}

export async function listVenues(): Promise<VenueView[]> {
  const venues = await db.venue.findMany({
    orderBy: [{ city: "asc" }, { name: "asc" }],
    include: { sections: { orderBy: { displayOrder: "asc" }, include: { _count: { select: { seats: true } } } } },
  });
  return venues.map((v) => ({
    id: v.id.toString(),
    name: v.name,
    city: v.city,
    address: v.address,
    capacity: v.capacity,
    sections: v.sections.map((s) => ({ id: s.id.toString(), name: s.name, seatCount: s._count.seats })),
  }));
}
