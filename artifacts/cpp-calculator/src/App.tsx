import { Switch, Route, Router as WouterRouter, Redirect } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";

import { Layout } from "./components/layout";
import Home from "./pages/home";
import Dashboard from "./pages/dashboard";
import ScenarioEditor from "./pages/scenario-editor";
import Compare from "./pages/compare";
import ClientWorkspace from "./pages/client-workspace";
import { ClientIndexGate } from "./components/client-guard";
import { useGuardedLocation } from "./hooks/use-guarded-location";
import { AppAuthProvider, AuthShow, SignInScreen, SignUpScreen } from "./lib/auth";
import SharedScenarioPage from "./pages/shared";
import NotFound from "@/pages/not-found";

const queryClient = new QueryClient();
const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

function HomeRedirect() {
  return (
    <>
      <AuthShow when="signed-in">
        <Redirect to="/scenarios" />
      </AuthShow>
      <AuthShow when="signed-out">
        <Home />
      </AuthShow>
    </>
  );
}

function GatedDashboard() {
  return (
    <ClientIndexGate>
      <Dashboard />
    </ClientIndexGate>
  );
}

// Remount per scenario id so stale inputs never carry across scenarios.
function KeyedEditor({ params }: { params: { id?: string } }) {
  return <ScenarioEditor key={params.id} params={params} />;
}

function AuthLoadingScreen() {
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-background text-sm text-muted-foreground">
      Loading workspace…
    </div>
  );
}

function ProtectedRoute({ component: Component, ...rest }: any) {
  return (
    <Route {...rest}>
      {(params) => (
        <>
          <AuthShow when="signed-in" loadingFallback={<AuthLoadingScreen />}>
            <Layout>
              <Component params={params} />
            </Layout>
          </AuthShow>
          <AuthShow when="signed-out">
            <Redirect to="/sign-in" />
          </AuthShow>
        </>
      )}
    </Route>
  );
}

function AppRoutes() {
  return (
    <AppAuthProvider>
      <Switch>
        <Route path="/" component={HomeRedirect} />
        <Route path="/sign-in/*?" component={SignInScreen} />
        <Route path="/sign-up/*?" component={SignUpScreen} />
        <Route path="/shared/:token">
          {(params) => <SharedScenarioPage params={params} />}
        </Route>

        <ProtectedRoute path="/scenarios" component={GatedDashboard} />
        <ProtectedRoute path="/clients/:id" component={ClientWorkspace} />
        <ProtectedRoute path="/scenarios/new" component={ScenarioEditor} />
        <ProtectedRoute path="/scenarios/:id" component={KeyedEditor} />
        <ProtectedRoute path="/compare" component={Compare} />

        <Route component={NotFound} />
      </Switch>
    </AppAuthProvider>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={150} skipDelayDuration={300}>
        <WouterRouter base={basePath} hook={useGuardedLocation}>
          <AppRoutes />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
