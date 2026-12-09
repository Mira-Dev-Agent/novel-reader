import type { ReactNode } from "react";
import type { Lang } from "../../../shared/schema.ts";
import type { ContentError } from "../../lib/content.ts";
import { strings } from "../../lib/i18n.ts";

/** Loading and error states for a page or part of one. */
export function Status({
  error,
  retry,
  lang,
  children,
}: {
  error?: ContentError;
  retry?: () => void;
  lang: Lang;
  children?: ReactNode;
}) {
  const t = strings(lang);
  if (!error)
    return (
      <div className="status" role="status">
        {t.loading}
      </div>
    );
  return (
    <div className="status" role="alert">
      <p>{error.kind === "newer" ? t.newerFormat : t.loadError}</p>
      {error.kind === "newer" ? (
        <button
          type="button"
          onClick={() => {
            location.reload();
          }}
        >
          {t.retry}
        </button>
      ) : (
        retry && (
          <button type="button" onClick={retry}>
            {t.retry}
          </button>
        )
      )}
      {children}
    </div>
  );
}
