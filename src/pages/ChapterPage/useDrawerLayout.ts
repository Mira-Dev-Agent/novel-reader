import { useEffect, useState } from "react";

/** True while the contents list is a drawer (narrow screens) rather than a fixed sidebar. */
export function useDrawerLayout(): boolean {
  const query = "(max-width: 1099.98px)";
  const [drawer, setDrawer] = useState(() => typeof matchMedia === "undefined" || matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const list = matchMedia(query);
    const update = () => {
      setDrawer(list.matches);
    };
    list.addEventListener("change", update);
    return () => {
      list.removeEventListener("change", update);
    };
  }, []);
  return drawer;
}
