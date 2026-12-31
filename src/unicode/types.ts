/**
 * A single entry in the Unicode character database backing the picker.
 */
export interface UnicodeSymbol {
  /** The literal character to insert. */
  char: string;
  /** Human-readable name, e.g. "Rightwards arrow". */
  name: string;
  /** Friendly category label used for grouping in the picker. */
  category: string;
  /** Decimal code point value, e.g. 8594 for U+2192. */
  codepoint: number;
  /** Present (1) when the insert/copy form should append U+FE0F (the emoji
   *  variation selector): the entry is an emoji that DEFAULTS to text
   *  presentation (UCD: Emoji=Yes ∧ Emoji_Presentation=No — ❤ ☁ ☑ …), so
   *  VS16 is what asks for the color rendering. Derived from
   *  emoji/emoji-data.txt at generation time. */
  fe0f?: 1;
}

/**
 * Persisted picker state (favorites and recents store raw characters,
 * resolved against the symbol table at runtime).
 */
export interface UnicodePickerPersisted {
  favorites: string[];
  recents: string[];
}

export interface UnicodeSymbolData {
  symbols: UnicodeSymbol[];
  categories: string[];
}
