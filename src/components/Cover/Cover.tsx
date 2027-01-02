import { useRef, useState, type CSSProperties } from "react";
import type { Original } from "@/shared/schema.ts";
import { coverUrl } from "@/src/lib/content.ts";
import { isSlug, safeColor } from "@/src/lib/safe.ts";
import { cx } from "@/src/lib/cx.ts";
import { ImageViewer } from "@/src/components/ImageViewer/ImageViewer.tsx";
import styles from "@/src/components/Cover/Cover.module.css";

/**
 * A cover image, or a generated cover (a gradient in the novel's colours with its original title) when the
 * novel has no artwork or the image fails to load.
 *
 * With `viewLabel`, a cover with artwork is a button that opens the artwork in the full-screen image viewer;
 * `viewLabel` is the button's accessible name and `alt` (or the novel's title) names the image in the viewer.
 * Generated covers have no artwork to view and stay plain.
 *
 * `className` lets the containing layout size or outline the cover; its rule must be written as a descendant
 * of the parent's own class so it outranks the cover's base size regardless of stylesheet order.
 */
export function Cover({
  slug,
  cover,
  colors,
  titleJa,
  original = "ja",
  alt = "",
  lazy,
  className,
  viewLabel,
}: {
  slug: string;
  cover: string | undefined;
  colors: readonly [string, string] | undefined;
  titleJa: string;
  /** Language of `titleJa`, the original title. */
  original?: Original | undefined;
  alt?: string;
  lazy?: boolean;
  className?: string;
  viewLabel?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);
  const viewButton = useRef<HTMLButtonElement>(null);
  // A cover key or slug that can't form a bucket key gets the generated cover instead of a request.
  const src = isSlug(cover) && isSlug(slug) ? coverUrl(slug, cover) : null;
  if (src && failed !== src) {
    const img = (
      <img
        src={src}
        alt={viewLabel ? "" : alt}
        loading={lazy ? "lazy" : undefined}
        onError={() => {
          setFailed(src);
        }}
      />
    );
    if (!viewLabel) return <div className={cx(styles.cover, className)}>{img}</div>;
    return (
      <div className={cx(styles.cover, className)}>
        <button
          ref={viewButton}
          type="button"
          className={styles.view}
          aria-label={viewLabel}
          onClick={() => {
            setViewing(true);
          }}
        >
          {img}
        </button>
        {viewing && (
          <ImageViewer
            src={src}
            alt={alt || titleJa}
            onClose={() => {
              setViewing(false);
              // Focus returns to the cover even where a click doesn't focus the button it pressed (Safari).
              viewButton.current?.focus({ preventScroll: true });
            }}
          />
        )}
      </div>
    );
  }
  // Only #rrggbb colours reach the CSS variables.
  const pair: readonly unknown[] = Array.isArray(colors) ? colors : [];
  const style = {
    "--c1": safeColor(pair[0]) ?? "#6b3b6e",
    "--c2": safeColor(pair[1]) ?? "#b5573b",
  } as CSSProperties;
  return (
    <div className={cx(styles.cover, styles.gen, className)} style={style}>
      <span className={styles.jt} lang={original}>
        {titleJa}
      </span>
    </div>
  );
}
