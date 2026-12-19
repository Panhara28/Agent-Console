import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api";

/**
 * A refused request can mean that the session ended, the role changed, or a password change is
 * now required. Asking who is signed in again lets the AuthGate act on it.
 */
export function createQueryClient(): QueryClient {
  const recheck = (error: unknown) => {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      void client.invalidateQueries({ queryKey: ["me"] });
    }
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      // Not for "me" itself, which would then ask for itself without end.
      onError: (error, query) => {
        if (query.queryKey[0] !== "me") recheck(error);
      },
    }),
    mutationCache: new MutationCache({ onError: recheck }),
  });
  return client;
}
