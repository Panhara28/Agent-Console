import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** False until the page's scripts run, so a form can't be submitted without them. */
export const useHydrated = () =>
  useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
