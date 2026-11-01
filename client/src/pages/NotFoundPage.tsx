import { Ticket } from "lucide-react";
import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <div className="mx-auto max-w-md py-20 text-center">
      <div className="relative mx-auto w-fit">
        <p className="font-display text-8xl font-bold tracking-tight text-ink-800 select-none sm:text-9xl">404</p>
        <Ticket className="absolute top-1/2 left-1/2 size-14 -translate-x-1/2 -translate-y-1/2 -rotate-12 text-brand-400" />
      </div>
      <h1 className="mt-6 font-display text-2xl font-semibold">No seat at this address</h1>
      <p className="mt-2 text-sm text-ink-300">This page doesn't exist, or it isn't yours to see.</p>
      <Link to="/" className="mt-6 inline-block rounded-xl bg-ink-800 px-4 py-2 text-sm font-semibold text-ink-100 ring-1 ring-ink-600 hover:bg-ink-700">
        Back to events
      </Link>
    </div>
  );
}
