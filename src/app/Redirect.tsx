import { useEffect } from "react";
import { appPath, navigate, routePath, type Route } from "@/src/lib/router.tsx";

/**
 * Replaces the address with the given route; used for aliases and unknown novels. The path goes through `appPath`
 * like a link's, since an alias's destination slug comes from the library.
 */
export function Redirect({ to }: { to: Route }) {
  const path = appPath(routePath(to));
  useEffect(() => {
    navigate(path, true);
  }, [path]);
  return null;
}
