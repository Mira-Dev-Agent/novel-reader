/** The original language of the novel whose pages are showing, and the interface language that follows from it. */
import { createContext, use } from "react";
import { ORIGINALS, type Lang, type Original } from "@/shared/schema.ts";
import { interfaceLang } from "@/src/lib/original.ts";
import { useView } from "@/src/state/store.ts";

/**
 * The original language of the novel whose pages are showing; Japanese outside a novel's pages. Provided by the
 * app root from the address, so every component on the page, the top bar and its menus included, agrees.
 */
export const OriginalContext = createContext<Original>(ORIGINALS[0]);

/** The original language of the novel whose pages are showing. */
export const useOriginal = (): Original => use(OriginalContext);

/** The interface language of the current page: the reading language, adjusted for the novel shown (see `interfaceLang`). */
export function useInterfaceLang(): Lang {
  const original = useOriginal();
  return interfaceLang(useView().settings.lang, original);
}
