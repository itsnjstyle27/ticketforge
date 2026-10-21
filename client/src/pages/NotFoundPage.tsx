import { Ticket } from "lucide-react";
import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-md py-20 text-center">
      <Ticket className="mx-auto size-12 -rotate-12 text-ink-500" />
      <h1 className="mt-4 text-2xl font-bold">Nothing here</h1>
      <p className="mt-2 text-sm text-ink-300">This page doesn't exist, or it isn't yours to see.</p>
      <Link to="/" className="mt-6 inline-block text-sm font-semibold text-brand-300 hover:underline">
        Back to events
      </Link>
    </div>
  );
}
