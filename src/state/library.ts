/**
 * The library's load state, shared with components outside the page that loaded it (the site menu in the
 * top bar): the library once loaded, otherwise "loading" or "error".
 */
import { createContext, useContext } from "react";
import type { Library } from "@/shared/schema.ts";

export type LibraryState = Library | "loading" | "error";

export const LibraryContext = createContext<LibraryState>("loading");

export const useLibrary = (): LibraryState => useContext(LibraryContext);
