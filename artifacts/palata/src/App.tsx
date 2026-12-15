import { Switch, Route, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider } from "@/lib/authContext";
import Nav from "@/components/Nav";
import Pilot from "@/pages/Pilot";
import Home from "@/pages/Home";
import Login from "@/pages/Login";
import Register from "@/pages/Register";
import CustomerDashboard from "@/pages/CustomerDashboard";
import ExpertDashboard from "@/pages/ExpertDashboard";
import AdminDashboard from "@/pages/AdminDashboard";
import AdminMetrics from "@/pages/AdminMetrics";
import AdminExperts from "@/pages/AdminExperts";
import AdminSettings from "@/pages/AdminSettings";
import AdminActionItems from "@/pages/AdminActionItems";
import AdminEvents from "@/pages/AdminEvents";
import AdminEmailEvents from "@/pages/AdminEmailEvents";
import AdminCertImport from "@/pages/AdminCertImport";
import NewRequest from "@/pages/NewRequest";
import RequestDetail from "@/pages/RequestDetail";
import AuthCallback from "@/pages/AuthCallback";
import ResetPassword from "@/pages/ResetPassword";
import ForgotPassword from "@/pages/ForgotPassword";
import NotFound from "@/pages/not-found";

import "./pse-design.css";
import { useAuth } from "@/lib/useAuth";

const queryClient = new QueryClient();

function CustomerHome() {
  const { state } = useAuth();
  const tab = new URLSearchParams(window.location.search).get("tab");
  if (import.meta.env.VITE_PALATA_PILOT === "1" && !tab) {
    if (state.kind === "loading") return <p className="p-8">Проверяем вход…</p>;
    if (state.kind === "authenticated" && state.user.role === "customer") return <Pilot />;
  }
  return <CustomerDashboard />;
}

function Router() {
  return (
    <div className="min-h-screen bg-background pse-shell">
      <Nav />
      <Switch>
        <Route path="/" component={Home} />
        <Route path="/login" component={Login} />
        <Route path="/register" component={Register} />
        <Route path="/customer" component={CustomerHome} />
        {import.meta.env.VITE_PALATA_PILOT === "1" && <Route path="/pilot" component={Pilot} />}
        <Route path="/customer/new-request" component={import.meta.env.VITE_PALATA_PILOT === "1" ? Pilot : NewRequest} />
        <Route path="/expert" component={ExpertDashboard} />
        <Route path="/admin" component={AdminDashboard} />
        <Route path="/admin/metrics" component={AdminMetrics} />
        <Route path="/admin/experts" component={AdminExperts} />
        <Route path="/admin/settings" component={AdminSettings} />
        <Route path="/admin/action-items" component={AdminActionItems} />
        <Route path="/admin/events" component={AdminEvents} />
        <Route path="/admin/email-events" component={AdminEmailEvents} />
        <Route path="/admin/cert-import" component={AdminCertImport} />
        <Route path="/requests/:id" component={RequestDetail} />
        <Route path="/auth/callback" component={AuthCallback} />
        <Route path="/forgot-password" component={ForgotPassword} />
        <Route path="/reset-password" component={ResetPassword} />
        <Route component={NotFound} />
      </Switch>
    </div>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <AuthProvider>
            <Router />
          </AuthProvider>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
