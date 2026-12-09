import { useEffect } from "react";
import { navigate, routePath, type Route } from "@/src/lib/router.tsx";

/** Replaces the address with the given route; used for aliases and unknown novels. */
export function Redirect({ to }: { to: Route }) {
  const path = routePath(to);
  useEffect(() => {
    navigate(path, true);
  }, [path]);
  return null;
}
