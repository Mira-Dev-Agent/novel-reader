/**
 * The loaded library, shared with components outside the page that loaded it (the site menu in the top
 * bar). It is null until the library has loaded, and on the load and error screens.
 */
import { createContext, useContext } from "react";
import type { Library } from "@/shared/schema.ts";

export const LibraryContext = createContext<Library | null>(null);

export const useLibrary = (): Library | null => useContext(LibraryContext);
