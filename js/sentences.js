// Splitting text into sentences, and working with places in a book.
// A place is { section, block, offset }; offset is the character in the block's text where a sentence starts.

const MIN = 40; // no cut-off piece of a long sentence is shorter than this
const MAX = 1000; // phones refuse very long utterances
const TITLES = "\\b(?:Mr|Mrs|Ms|Dr|St|Prof|Rev|Capt|Col|e\\.g|i\\.e|cf|vs)";
// Not real ends: "Mr.", "Fig.", the initials in "J. K. Rowling" and, before a number, "No." and "et al."
const NO_END = [
  new RegExp(`${TITLES}\\.\\s*$`),
  /\b(?:Figs?|Eqs?|Eqns?|Secs?|Refs?)\.\s*[(\[]?\s*$/,
  /(?:^|\p{Lu}\p{L}*\.?\s)\p{Lu}\.\s*$/u,
  /^[IVXL]+\.\s*$/, // the number of a heading
];
const BEFORE_NUMBER = /\b(?:Chs?|Tab|Nos?|Vols?|pp?|al)\.\s*$/i;
const WORD = /\p{L}{2}/u;
const LOWER_CASE_START = /^(?!\([a-z]{1,3}\) )["'“‘(\[]*\p{Ll}/u; // but "(a) What is" starts a sentence
// Where a long sentence may be cut, best first: end of sentence, ; or :, comma, space.
const CUTS = [new RegExp(`(?<!${TITLES})[.!?…]["'”’)\\]]* (?!["'“‘(\\[]*\\p{Ll})`, "gu"), /[;:]["'”’)\]]* /g, /,["'”’)\]]* /g, / /g];
const QUESTION_PART = /(?<=\. )(?=\([a-z]{1,3}\) \p{Lu})/u; // "(b) Find" after a full stop
const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });

export const hasWords = (text) => /[\p{L}\p{N}]/u.test(text);

export const blockText = (block) => (block.runs ?? []).map((run) => run.text).join("");

// The sentences of one block: [{ offset, text }].
export function splitSentences(text) {
  const sentences = [];
  const pieces = Array.from(segmenter.segment(text.replace(/\s/g, " ")), (s) => s.segment.split(QUESTION_PART)).flat(); // same length, so offsets still fit
  let sentence = "";
  let offset = 0;
  pieces.forEach((piece, i) => {
    sentence += piece;
    // It also goes on after a number alone, as in "3.1. Results", and before a small letter, as in: “Bother!” and
    const next = pieces[i + 1];
    const isEnd = !next || (WORD.test(sentence) && !NO_END.some((ending) => ending.test(sentence)) && !LOWER_CASE_START.test(next) && !(BEFORE_NUMBER.test(sentence) && /^[(\[]?\d/.test(next)));
    if (!isEnd) return;
    for (const part of splitLong(sentence)) sentences.push({ offset: offset + part.offset, text: part.text });
    offset += sentence.length;
    sentence = "";
  });
  return sentences;
}

// Cuts a text into pieces of at most `max` characters: [{ offset, text }].
export function splitLong(text, max = MAX) {
  const parts = [];
  let offset = 0;
  const add = (piece) => {
    const trimmed = piece.trim();
    if (trimmed) parts.push({ offset: offset + piece.indexOf(trimmed), text: trimmed });
    offset += piece.length;
  };
  let rest = text.trimEnd();
  while (rest.length > max) {
    const end = Math.min(max, rest.length - MIN);
    const beginning = rest.slice(0, end + 10);
    let cut = 0;
    for (const pattern of CUTS) {
      for (const match of beginning.matchAll(pattern)) {
        const at = match.index + match[0].length;
        if (at >= MIN && at <= end) cut = at;
      }
      if (cut) break;
    }
    if (!cut) cut = /[\uDC00-\uDFFF]/.test(rest[end]) ? end - 1 : end; // no space at all; never cut an emoji in half
    add(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  add(rest);
  return parts;
}

// How much of the book comes before a place: by characters, or by pages in a PDF. 100 is only for the end, which the caller knows.
export function percentAt(sections, { section, block, offset }) {
  if (sections[section].width) return Math.min(99, Math.floor((100 * section) / sections.length));
  let before = offset;
  sections.slice(0, section).forEach((s) => (before += s.size));
  sections[section].blocks.slice(0, block).forEach((b) => (before += blockText(b).length));
  const total = sections.reduce((sum, s) => sum + s.size, 0);
  return Math.min(99, Math.floor((100 * before) / total));
}
