/**
 * Text helpers that respect what a person sees as one character.
 * String.charAt / slice count UTF-16 units: an emoji or a CJK character outside the
 * Basic Multilingual Plane (𠮷) is two, so cutting there leaves half a character,
 * which Firestore refuses (a 500 on sign-up and on profile save, 2026-12-10).
 */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The first character as a person sees it ("😀", "👨‍👩‍👧", "𠮷"); "" for an empty string. */
export function firstCharacter(text: string): string {
  for (const { segment } of graphemes.segment(text)) return segment;
  return "";
}
