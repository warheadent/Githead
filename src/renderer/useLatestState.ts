import { useCallback, useRef, useState } from "react";

/**
 * State that async callbacks drive. `update` changes `latest` at once, before React renders, so a late reply can check
 * whether the request it answers is still the current one. It returns the new state.
 */
export function useLatestState<T>(initial: T) {
  const [state, setState] = useState(initial);
  const ref = useRef(initial);
  const latest: { readonly current: T } = ref;
  const update = useCallback((change: (current: T) => T): T => {
    const next = change(ref.current);
    ref.current = next;
    setState(() => next);
    return next;
  }, []);
  return { state, latest, update };
}
