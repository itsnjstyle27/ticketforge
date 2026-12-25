import { z } from "zod";

/**
 * Request schemas: the single source of validation. The API parses every body and query with
 * these; the client uses the same objects for its forms, so the two can never disagree.
 *
 * Ids travel as decimal strings. They are BIGINT in PostgreSQL and JSON has no 64-bit integer.
 */
const MAX_BIGINT = 9_223_372_036_854_775_807n;
export const idSchema = z.string().refine((id) => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= MAX_BIGINT, "Invalid id");

const trimmed = (min: number, max: number) => z.string().trim().min(min).max(max);

// ---- Identity ---------------------------------------------------------------------------------

export const PASSWORD_MIN_LENGTH = 12;

export const registerSchema = z.object({
  email: z.email().max(255),
  // Length beats complexity rules for real entropy; complexity rules breed "P@ssw0rd1!".
  password: z.string().min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`).max(128),
  fullName: trimmed(2, 120),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.email().max(255),
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

// ---- Discovery --------------------------------------------------------------------------------

export const EVENT_CATEGORIES = ["music", "comedy", "theatre", "sports", "tech", "family"] as const;

export const listEventsQuerySchema = z.object({
  q: trimmed(1, 100).optional(),
  city: trimmed(1, 100).optional(),
  category: z.enum(EVENT_CATEGORIES).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  /** Opaque keyset cursor (start time + id), stable under concurrent inserts, O(log n) at any depth. */
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});
export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;

// ---- Holds and bookings -----------------------------------------------------------------------

/** The hard cap; the server's MAX_SEATS_PER_HOLD (default 8) is the effective limit. */
export const SEATS_PER_HOLD_CAP = 20;

export const createHoldSchema = z.object({
  scheduleId: idSchema,
  seatIds: z.array(idSchema).min(1).max(SEATS_PER_HOLD_CAP),
});
export type CreateHoldInput = z.infer<typeof createHoldSchema>;

export const bestAvailableSchema = z.object({
  scheduleId: idSchema,
  quantity: z.number().int().min(1).max(SEATS_PER_HOLD_CAP),
  ticketTypeId: idSchema.optional(),
});
export type BestAvailableInput = z.infer<typeof bestAvailableSchema>;

/** Note what is absent: no amount, no price. The server computes money from its own rows. */
export const createBookingSchema = z.object({ holdId: idSchema });

export const verifyPaymentSchema = z.object({
  razorpay_order_id: z.string().min(4).max(120),
  razorpay_payment_id: z.string().min(4).max(120),
  razorpay_signature: z.string().min(16).max(256),
});
export type VerifyPaymentInput = z.infer<typeof verifyPaymentSchema>;

export const mockPaySchema = z.object({ outcome: z.enum(["success", "failure"]) });

// ---- Admin ------------------------------------------------------------------------------------

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a #RRGGBB colour");
const isoDateTime = z.iso.datetime({ offset: true });

export const createVenueSchema = z.object({
  name: trimmed(2, 200),
  city: trimmed(2, 100),
  address: trimmed(2, 500),
  sections: z
    .array(
      z.object({
        // Seat labels ("Floor A B12") add up to five characters to the name and are stored in 40.
        name: trimmed(1, 35),
        rows: z.number().int().min(1).max(40),
        seatsPerRow: z.number().int().min(1).max(60),
        /** Rows (1-based from the front) whose seats are wheelchair accessible. */
        accessibleRows: z.array(z.number().int().min(1).max(40)).max(40).default([]),
      }),
    )
    .min(1)
    .max(12),
});
export type CreateVenueInput = z.infer<typeof createVenueSchema>;

export const createEventSchema = z.object({
  title: trimmed(2, 250),
  description: trimmed(10, 5000),
  category: z.enum(EVENT_CATEGORIES),
  bannerUrl: z.url({ protocol: /^https$/ }).max(500).optional(),
});
export type CreateEventInput = z.infer<typeof createEventSchema>;

export const createScheduleSchema = z
  .object({
    eventId: idSchema,
    venueId: idSchema,
    startsAt: isoDateTime,
    endsAt: isoDateTime,
    salesOpenAt: isoDateTime,
    ticketTypes: z
      .array(z.object({ name: trimmed(1, 80), priceMinor: z.number().int().min(100, "Minimum price is ₹1").max(10_000_000), colorHex: hexColor }))
      .min(1)
      .max(10),
  })
  .refine((s) => new Date(s.endsAt) > new Date(s.startsAt), { message: "The show must end after it starts", path: ["endsAt"] })
  .refine((s) => new Date(s.salesOpenAt) < new Date(s.startsAt), { message: "Sales must open before the show starts", path: ["salesOpenAt"] });
export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;

export const publishScheduleSchema = z.object({
  sectionPricing: z.array(z.object({ sectionId: idSchema, ticketTypeId: idSchema })).min(1).max(12),
});
export type PublishScheduleInput = z.infer<typeof publishScheduleSchema>;

export const seatOperationSchema = z.object({
  seatIds: z.array(idSchema).min(1).max(500),
  reason: trimmed(3, 255),
});
export type SeatOperationInput = z.infer<typeof seatOperationSchema>;

export const adminCancelSchema = z.object({ reason: trimmed(3, 255) });

export const scanTicketSchema = z.object({ payload: z.string().trim().min(10).max(500) });

export const cursorQuerySchema = z.object({
  cursor: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
