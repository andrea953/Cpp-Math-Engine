import { useCallback, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { customFetch, getListScenariosQueryKey } from "@workspace/api-client-react";
import { useAppAuth } from "./auth";

const PRACTICE_OWNER_EMAIL = "andrea@moderncents.ca";
const STORAGE_KEY = "cpp:practice-scope-all";
const EVENT = "cpp:practice-scope-change";

function readScope(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function subscribe(cb: () => void) {
  window.addEventListener(EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

export function setPracticeShowAll(showAll: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, showAll ? "true" : "false");
  } catch {
    // Ignore storage errors
  }
  window.dispatchEvent(new Event(EVENT));
}

export function usePracticeScope() {
  const { user, isSignedIn } = useAppAuth();
  const meQ = useQuery({
    queryKey: ["/api/me", user?.id ?? null],
    queryFn: () =>
      customFetch<{ uid: string; email: string; role: "planner" | "practice_owner" }>(
        "/api/me",
      ),
    enabled: isSignedIn && Boolean(user?.id),
    staleTime: 60_000,
  });
  const isPracticeOwner = meQ.data
    ? meQ.data.role === "practice_owner"
    : user?.email?.trim().toLowerCase() === PRACTICE_OWNER_EMAIL;
  const storedShowAll = useSyncExternalStore(subscribe, readScope, () => false);
  const showAllClients = isPracticeOwner && storedShowAll;

  const setShowAllClients = useCallback(
    (next: boolean) => {
      if (!isPracticeOwner) return;
      setPracticeShowAll(next);
    },
    [isPracticeOwner],
  );

  const listQueryOptions = showAllClients
    ? {
        query: {
          queryKey: [...getListScenariosQueryKey(), "all"] as const,
        },
        request: {
          headers: {
            "x-practice-scope": "all",
          },
        },
      }
    : undefined;

  return {
    isPracticeOwner,
    showAllClients,
    setShowAllClients,
    listQueryOptions,
  };
}
