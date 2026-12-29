import type { Gap as GapRange } from "@/shared/schema.ts";
import { strings } from "@/src/lib/i18n.ts";
import { useInterfaceLang } from "@/src/state/original.ts";
import styles from "@/src/components/Gap/Gap.module.css";

/** A line in a chapter list saying which chapters are missing from it at this point. */
export function Gap({ gap }: { gap: GapRange }) {
  return <div className={styles.gap}>{strings(useInterfaceLang()).gap(gap.from, gap.to)}</div>;
}
