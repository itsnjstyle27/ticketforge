import type { BookingStatus } from "@ticketforge/shared";
import { Badge } from "./ui";

const tone: Record<BookingStatus, "success" | "warning" | "danger" | "neutral" | "info"> = {
  CONFIRMED: "success",
  PENDING_PAYMENT: "warning",
  FAILED: "danger",
  CANCELLED: "neutral",
  REFUNDED: "info",
};

const label: Record<BookingStatus, string> = {
  CONFIRMED: "Confirmed",
  PENDING_PAYMENT: "Awaiting payment",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  REFUNDED: "Refunded",
};

export function BookingStatusBadge({ status }: { status: BookingStatus }) {
  return <Badge tone={tone[status]}>{label[status]}</Badge>;
}
