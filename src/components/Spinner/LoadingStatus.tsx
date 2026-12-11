import { useEffect, useState } from "react";
import { Spinner } from "@/src/components/Spinner/Spinner.tsx";

/**
 * A spinner inside its own `role="status"` live region, for a loading line that has no announcing wrapper.
 * Screen readers announce a live region's changes, not the text it already holds when it enters the
 * accessibility tree, so the region is rendered empty and the label is put in a frame later. `active` is
 * false while the region is hidden from assistive technology (inside an `inert` drawer); the label is removed
 * then and filled in again a frame after it turns true, so it is announced when the drawer opens. The ring
 * itself shows straight away.
 */
export function LoadingStatus({
  label,
  size = "inline",
  active = true,
}: {
  label: string;
  size?: "page" | "inline";
  active?: boolean;
}) {
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      setFilled(true);
    });
    return () => {
      cancelAnimationFrame(frame);
      setFilled(false);
    };
  }, [active]);
  return (
    <span role="status">
      <Spinner label={active && filled ? label : ""} size={size} />
    </span>
  );
}
