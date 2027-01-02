/** Line icons: an SVG path per name, drawn by `Icon` in the current text colour. */
export const ICONS = {
  home: "M4 11 12 4l8 7M6 10v10h12V10",
  menu: "M4 6h16M4 12h16M4 18h10",
  close: "M6 6l12 12M18 6 6 18",
  book: "M5 4h10a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h10",
  chevron: "M9 6l6 6-6 6",
  list: "M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01",
  type: "M4 19 9 5l5 14M6 14h6M15 19l3-8 3 8M16 17h4",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  download: "M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14",
  toTop: "M5 4h14M12 20V9M7 13l5-5 5 5",
  account: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20a7 7 0 0 1 14 0",
};

export const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d={d} />
  </svg>
);
