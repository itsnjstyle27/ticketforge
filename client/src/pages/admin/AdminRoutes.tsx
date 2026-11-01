import { Activity, History, LayoutGrid, Plus, ScanLine, Ticket } from "lucide-react";
import { NavLink, Route, Routes } from "react-router";
import { NotFoundPage } from "../NotFoundPage";
import { AdminAuditPage } from "./AdminAuditPage";
import { AdminBookingsPage } from "./AdminBookingsPage";
import { AdminCreatePage } from "./AdminCreatePage";
import { AdminOverviewPage } from "./AdminOverviewPage";
import { AdminOpsPage } from "./AdminOpsPage";
import { AdminScanPage } from "./AdminScanPage";
import { AdminSchedulePage } from "./AdminSchedulePage";

const tabs = [
  { to: "/admin", label: "Shows", icon: LayoutGrid, end: true },
  { to: "/admin/new", label: "New show", icon: Plus },
  { to: "/admin/bookings", label: "Bookings", icon: Ticket },
  { to: "/admin/scan", label: "Gate scan", icon: ScanLine },
  { to: "/admin/audit", label: "Audit log", icon: History },
  { to: "/admin/ops", label: "Ops", icon: Activity },
];

export default function AdminRoutes() {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="eyebrow">Box office</p>
          <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight">Admin console</h1>
        </div>
        <nav className="-mx-4 flex max-w-[calc(100%+2rem)] gap-1 overflow-x-auto px-4 sm:mx-0 sm:max-w-full sm:rounded-2xl sm:border sm:border-ink-700/80 sm:bg-ink-850/80 sm:p-1" aria-label="Admin">
          {tabs.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-medium transition-colors ${
                  isActive ? "bg-ink-700 text-ink-100 shadow-sm ring-1 ring-ink-600" : "text-ink-400 hover:text-ink-100"
                }`
              }
            >
              <Icon className="size-4" /> {label}
            </NavLink>
          ))}
        </nav>
      </div>
      <Routes>
        <Route index element={<AdminOverviewPage />} />
        <Route path="new" element={<AdminCreatePage />} />
        <Route path="schedules/:scheduleId" element={<AdminSchedulePage />} />
        <Route path="bookings" element={<AdminBookingsPage />} />
        <Route path="scan" element={<AdminScanPage />} />
        <Route path="audit" element={<AdminAuditPage />} />
        <Route path="ops" element={<AdminOpsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </div>
  );
}
