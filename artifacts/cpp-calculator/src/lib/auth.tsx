import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User as FirebaseUser,
} from "firebase/auth";
import { setAuthTokenGetter } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { setActiveAnchor, setEditorDirty } from "./client-session";
import { setPracticeShowAll } from "./practice-scope";
import { auth, googleAuthProvider } from "./firebase";
import logoUrl from "@/assets/logo.svg";

// Register synchronously so no React effect/query can ever fire before the token getter exists.
setAuthTokenGetter(async () => {
  await auth.authStateReady();
  if (!auth.currentUser) {
    return null;
  }
  return auth.currentUser.getIdToken();
});

export interface AppUser {
  id: string;
  fullName: string;
  email: string;
  imageUrl?: string;
}

interface AuthContextValue {
  isLoading: boolean;
  isSignedIn: boolean;
  user: AppUser | null;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function mapFirebaseUser(fbUser: FirebaseUser): AppUser {
  return {
    id: fbUser.uid,
    fullName: fbUser.displayName || fbUser.email || "Financial Advisor",
    email: fbUser.email || "",
    imageUrl: fbUser.photoURL ?? undefined,
  };
}

export function AppAuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(() =>
    auth.currentUser ? mapFirebaseUser(auth.currentUser) : null,
  );
  const [isLoading, setIsLoading] = useState<boolean>(() => !auth.currentUser);
  const prevUidRef = useRef<string | null | undefined>(undefined);
  const queryClient = useQueryClient();

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      const nextUid = fbUser?.uid ?? null;
      if (prevUidRef.current !== undefined && prevUidRef.current !== nextUid) {
        queryClient.clear();
        setEditorDirty(false);
        setActiveAnchor(null);
      }
      prevUidRef.current = nextUid;
      setUser(fbUser ? mapFirebaseUser(fbUser) : null);
      setIsLoading(false);
    });

    return () => {
      unsubscribe();
    };
  }, [queryClient]);

  const signInWithGoogle = useCallback(async () => {
    const credential = await signInWithPopup(auth, googleAuthProvider);
    await credential.user.getIdToken();
    setUser(mapFirebaseUser(credential.user));
  }, []);

  const signOut = useCallback(async () => {
    await firebaseSignOut(auth);
    queryClient.clear();
    setEditorDirty(false);
    setActiveAnchor(null);
    setPracticeShowAll(false);
    setUser(null);
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      isLoading,
      isSignedIn: Boolean(user),
      user,
      signInWithGoogle,
      signOut,
    }),
    [isLoading, user, signInWithGoogle, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAppAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAppAuth must be used inside AppAuthProvider");
  }
  return ctx;
}

export function AuthShow({
  when,
  children,
  loadingFallback = null,
}: {
  when: "signed-in" | "signed-out";
  children: ReactNode;
  loadingFallback?: ReactNode;
}) {
  const { isLoading, isSignedIn } = useAppAuth();

  if (isLoading) {
    return <>{loadingFallback}</>;
  }

  if (when === "signed-in" && isSignedIn) return <>{children}</>;
  if (when === "signed-out" && !isSignedIn) return <>{children}</>;
  return null;
}

function GoogleAuthCard({ mode }: { mode: "sign-in" | "sign-up" }) {
  const { isSignedIn, signInWithGoogle } = useAppAuth();
  const [, setLocation] = useLocation();
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (isSignedIn) {
      setLocation("/scenarios", { replace: true });
    }
  }, [isSignedIn, setLocation]);

  async function handleGoogleSignIn() {
    setErrorMessage(null);
    setSubmitting(true);
    try {
      await signInWithGoogle();
      setLocation("/scenarios");
    } catch (err: unknown) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "auth/popup-closed-by-user") {
        setErrorMessage("Sign-in window was closed before finishing. Please try again.");
      } else if (code === "auth/popup-blocked") {
        setErrorMessage("Please allow pop-ups in your browser to sign in with Google.");
      } else {
        setErrorMessage(
          code
            ? `Could not sign in with Google (${code}). Please try again.`
            : "Could not sign in with Google. Please try again.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-gradient-to-br from-[hsl(215_85%_97%)] via-[hsl(248_70%_98%)] to-[hsl(28_90%_97%)] px-4">
      <Card className="w-full max-w-[420px] rounded-2xl border border-border bg-white shadow-lg">
        <CardHeader className="space-y-2 text-center">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl overflow-hidden shadow-sm">
            <img src={logoUrl} alt="Modern Cents CPP Calculator" className="h-11 w-11 object-cover" />
          </div>
          <CardTitle className="text-xl font-semibold tracking-tight">
            {mode === "sign-in" ? "Sign in to Modern Cents" : "Start calculating CPP"}
          </CardTitle>
          <CardDescription>
            Sign in with your Google account to access and save your client CPP scenarios.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {errorMessage && (
            <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {errorMessage}
            </p>
          )}
          <Button
            type="button"
            className="w-full font-medium"
            disabled={submitting}
            onClick={() => void handleGoogleSignIn()}
          >
            {submitting ? "Signing in..." : "Continue with Google"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export function SignInScreen() {
  return <GoogleAuthCard mode="sign-in" />;
}

export function SignUpScreen() {
  return <GoogleAuthCard mode="sign-up" />;
}
