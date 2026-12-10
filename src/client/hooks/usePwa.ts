import { useSyncExternalStore } from "react";
import { getPwaState, type PwaState, subscribePwa } from "@/client/lib/pwa";

export function usePwa(): PwaState {
  return useSyncExternalStore(subscribePwa, getPwaState, getPwaState);
}
