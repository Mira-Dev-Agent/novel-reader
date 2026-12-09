import { useState, type CSSProperties } from "react";
import { coverUrl } from "../../lib/content.ts";

/**
 * A cover image, or a generated cover (a gradient in the novel's colours with its Japanese title) when the
 * novel has no artwork or the image fails to load.
 */
export function Cover({
  slug,
  cover,
  colors,
  titleJa,
  alt = "",
  lazy,
}: {
  slug: string;
  cover: string | undefined;
  colors: readonly [string, string] | undefined;
  titleJa: string;
  alt?: string;
  lazy?: boolean;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = cover ? coverUrl(slug, cover) : null;
  if (src && failed !== src)
    return (
      <div className="cover">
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
    <div className="cover gen" style={style}>
      <span className="jt" lang="ja">
        {titleJa}
      </span>
    </div>
  );
}
