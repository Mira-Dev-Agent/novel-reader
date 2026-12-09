import { useState, type CSSProperties } from "react";
import { coverUrl } from "@/src/lib/content.ts";
import { cx } from "@/src/lib/cx.ts";
import styles from "@/src/components/Cover/Cover.module.css";

/**
 * A cover image, or a generated cover (a gradient in the novel's colours with its Japanese title) when the
 * novel has no artwork or the image fails to load.
 *
 * `className` lets the containing layout size or outline the cover; its rule must be written as a descendant
 * of the parent's own class so it outranks the cover's base size regardless of stylesheet order.
 */
export function Cover({
  slug,
  cover,
  colors,
  titleJa,
  alt = "",
  lazy,
  className,
}: {
  slug: string;
  cover: string | undefined;
  colors: readonly [string, string] | undefined;
  titleJa: string;
  alt?: string;
  lazy?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = cover ? coverUrl(slug, cover) : null;
  if (src && failed !== src)
    return (
      <div className={cx(styles.cover, className)}>
        <img
          src={src}
          alt={alt}
          loading={lazy ? "lazy" : undefined}
          onError={() => {
            setFailed(src);
          }}
        />
      </div>
    );
  const style = { "--c1": colors?.[0] ?? "#6b3b6e", "--c2": colors?.[1] ?? "#b5573b" } as CSSProperties;
  return (
    <div className={cx(styles.cover, styles.gen, className)} style={style}>
      <span className={styles.jt} lang="ja">
        {titleJa}
      </span>
    </div>
  );
}
