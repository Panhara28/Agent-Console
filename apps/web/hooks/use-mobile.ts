import { useSyncExternalStore } from "react";

const QUERY = "(max-width: 767px)";
const subscribe = (notify: () => void) => {
  const mql = window.matchMedia(QUERY);
  mql.addEventListener("change", notify);
  return () => mql.removeEventListener("change", notify);
};

export function useIsMobile() {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}
