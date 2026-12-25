import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, lazy, Suspense, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Navigate, Outlet, RouterProvider, createBrowserRouter, useLocation } from "react-router";
import { Layout } from "./components/Layout";
import { Spinner } from "./components/ui";
import { ApiError } from "./lib/api";
import { useAuth } from "./lib/auth";
import { HomePage } from "./pages/HomePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { SchedulePage } from "./pages/SchedulePage";
import "@fontsource-variable/inter";
import "@fontsource-variable/bricolage-grotesque";
import "./index.css";

// Discovery and the seat map ship in the main bundle; everything else loads on demand. The admin
// console is its own chunk (buyers never download it), and so are tickets (the QR library).
const AdminRoutes = lazy(() => import("./pages/admin/AdminRoutes"));
const CheckoutPage = lazy(() => import("./pages/CheckoutPage").then((m) => ({ default: m.CheckoutPage })));
const BookingsPage = lazy(() => import("./pages/BookingsPage").then((m) => ({ default: m.BookingsPage })));
const BookingDetailPage = lazy(() => import("./pages/BookingDetailPage").then((m) => ({ default: m.BookingDetailPage })));
const LoginPage = lazy(() => import("./pages/AuthPages").then((m) => ({ default: m.LoginPage })));
const RegisterPage = lazy(() => import("./pages/AuthPages").then((m) => ({ default: m.RegisterPage })));
const VerifyEmailPage = lazy(() => import("./pages/AuthPages").then((m) => ({ default: m.VerifyEmailPage })));

const page = (element: React.ReactNode) => <Suspense fallback={<Spinner />}>{element}</Suspense>;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      refetchOnWindowFocus: false,
    },
  },
});

// Cached bookings and tickets belong to one person: drop them when the account changes.
useAuth.subscribe((state, previous) => {
  if (previous.user && previous.user.id !== state.user?.id) queryClient.clear();
});

function RequireAuth({ role }: { role?: "ADMIN" }) {
  const { status, user } = useAuth();
  const location = useLocation();
  if (status === "loading") return <Spinner label="Restoring your session" />;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (role && user.role !== role) return <NotFoundPage />;
  return <Outlet />;
}

function Root() {
  const bootstrap = useAuth((s) => s.bootstrap);
  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);
  return <Layout />;
}

const router = createBrowserRouter([
  {
    element: <Root />,
    children: [
      { path: "/", element: <HomePage /> },
      { path: "/shows/:scheduleId", element: <SchedulePage /> },
      { path: "/login", element: page(<LoginPage />) },
      { path: "/register", element: page(<RegisterPage />) },
      { path: "/verify-email", element: page(<VerifyEmailPage />) },
      {
        element: <RequireAuth />,
        children: [
          { path: "/checkout/:holdId", element: page(<CheckoutPage />) },
          { path: "/bookings", element: page(<BookingsPage />) },
          { path: "/bookings/:bookingId", element: page(<BookingDetailPage />) },
        ],
      },
      {
        element: <RequireAuth role="ADMIN" />,
        children: [
          { path: "/admin/*", element: page(<AdminRoutes />) },
        ],
      },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
