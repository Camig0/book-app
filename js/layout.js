// Works out how a PDF page is meant to be read: columns, order, paragraphs, and what should not be read aloud.
// Only arithmetic on pieces of text and their positions; nothing here knows pdf.js or the screen.
//
// All positions are in PDF units (points) from the top left corner of the page as it is shown.
// A piece is { text, x, y, w, size, font, isTurned }, y being the line the letters stand on.
// Where the page leaves doubt, text is read aloud: skipping real text is the worse mistake. Only for formulas it is the
// other way round: one with a sign that cannot be trusted is never read, it is replaced by the word "[equation]".
import { blockText, splitSentences } from "./sentences.js";

export const LAYOUT = 2; // the number of these rules. Raise it with every change that can give other blocks: stored pages are then made again
export const WINDOW = 4; // pages on each side that `layOut` looks at, to know headers and footers

const ENDS = /[.!?…:]["'”’)\]]*\d{0,3}(?: ■)?$/; // the end of a sentence, with room for a note number
const SHORTENED = /\b(?:Figs?|Eqs?|Secs?|Refs?|Nos?|pp?|vs|cf|Mr|Mrs|Ms|Dr|Prof|e\.g|i\.e)\.$/;
const LONE_NUMBER = /^[-–—[(\s]*(?:\d{1,4}|[ivxlc]{1,7})[-–—\])\s]*$/i;
const BULLET = /^[•▪◦‣●■]/;
const ITEM = /^(?:[•▪◦‣●■]|(?:\d{1,2}|[a-z]|[ivx]+)[.)]|\((?:\d{1,2}|[a-z]|[ivx]+)\)) /; // the start of an item in a list
const PROBLEM = /^\d+\.\d+[a-z]?(?=\s+[^\p{Ll}\d])/u; // the start of a numbered exercise, or of a caption in a side column
const NUMBERED = /^(?:\d+|[A-Z]|[IVX]+)(?:\.\d+)*\.?\s+["“‘]?\p{Lu}/u; // as in "2.1 Method"
const CAPTION = /^(fig(?:ure|\.)?|table|tab\.)\s*((?:[A-Z]{1,2}\.?)?\d+(?:\.\d+)*|[IVXL]+)\b\s*([.:|–—]?)\s*(\S*)/i;
const REFERENCES = /^(?:(?:\d+|[IVX]+)\.?\s+)?(?:references|bibliography|works cited|literature cited|references and notes)$/i;
const EQUATION_NUMBER = /\((?:\d+|[A-Z])(?:[.–-]\d+)*[a-z]?\)$/;
const OPERATOR = /[=<>≤≥≈≡≠∼≃≲≳±×÷∂∇∞→⇒⇔∈∉⊂⊆∪∩∧∨+−\ufffd]/;
const NOTE_START = /^(?:\d{1,3}(?!\d|[.,]\d)|[*†‡§¶∗])/;
const CONTINUED = /^\(?continued\)?$/i; // at the foot of a box that goes on over the page
const FORMULA = "[equation]"; // what is shown and said for a formula that cannot be trusted

const spread = (boxes) => ({
  x: Math.min(...boxes.map((b) => b.x)),
  right: Math.max(...boxes.map((b) => b.right)),
  top: Math.min(...boxes.map((b) => b.top)),
  bottom: Math.max(...boxes.map((b) => b.bottom)),
});
const isEnded = (text) => ENDS.test(text) && !SHORTENED.test(text);
const wordsIn = (text) => text.match(/\p{L}{2,}/gu)?.length ?? 0;

function mostCommon(weighted) {
  const totals = new Map();
  for (const [value, weight] of weighted) totals.set(value, (totals.get(value) ?? 0) + weight);
  return [...totals].sort((a, b) => b[1] - a[1])[0]?.[0];
}

// ---------- A whole page ----------

// What some pages from all over the book say about its type: { layout, size, sizes, font, spacing, vocabulary, captions, figures, tables }.
export function measure(pages) {
  const lists = pages.map((page) => toSegments(page.pieces));
  const all = lists.flat();
  const size = mostCommon(all.map((s) => [Math.round(s.size * 2) / 2, s.text.length])) ?? 10;
  const font = mostCommon(all.filter((s) => Math.abs(s.size - size) < 0.5).map((s) => [s.font, s.text.length])) ?? "";
  // All sizes that running text comes in. Exercises, for example, are often set smaller than the chapters.
  const inFont = all.filter((s) => s.font === font);
  const share = (n) => inFont.filter((s) => Math.abs(s.size - n) < 0.3).reduce((sum, s) => sum + s.text.length, 0) / Math.max(1, inFont.reduce((sum, s) => sum + s.text.length, 0));
  const sizes = [...new Set([size, ...inFont.map((s) => Math.round(s.size * 2) / 2)])].filter((n) => n === size || share(n) > 0.12);
  const spacing = mostCommon(
    lists.flatMap((list) => {
      const lines = list.filter((s) => s.font === font && wordsIn(s.text) > 2);
      return lines.slice(1).map((s, i) => [Math.round((10 * (s.y - lines[i].y)) / s.size) / 10, 1]);
    }).filter(([gap]) => gap > 0.9 && gap < 3),
  );
  const vocabulary = [...new Set(all.flatMap((s) => s.text.toLowerCase().match(/[\p{L}-]+/gu) ?? []))];
  const facts = { layout: LAYOUT, size, sizes, font, spacing: spacing ?? 1.2, vocabulary };

  const read = () => pages.map((page, i) => ({ page, ...readPage(page, lists[i], onPage(facts, lists[i])) }));
  // Some books give their captions only a number, in a type of its own. It is learned beside the text, where it is plain.
  const numbers = read().flatMap(({ paragraphs }) => paragraphs.filter((p) => p.caption?.isNumber).map((p) => [firstFont(p), 1]));
  if (numbers.length > 2) facts.captions = mostCommon(numbers);

  // Whether the figures and tables of this book stand over their captions or under them.
  const votes = { figure: 0, table: 0 };
  for (const { page, paragraphs } of read()) {
    for (const caption of paragraphs.filter((p) => p.caption)) {
      const { over, under } = around(caption, paragraphs, page, facts);
      votes[caption.caption.kind] += Math.sign(over.inside.length) - Math.sign(under.inside.length);
    }
  }
  return { ...facts, figures: votes.figure < 0 ? "under" : "over", tables: votes.table > 0 ? "over" : "under" };
}

const firstFont = (paragraph) => paragraph.lines[0].pieces[0].font;

const isTextSize = (size, body) => body.sizes.some((n) => Math.abs(size - n) < 0.05 * n);

// The facts as they are on one page.
function onPage(facts, segments) {
  const own = segments.filter((s) => s.font === facts.font).map((s) => [Math.round(s.size * 2) / 2, s.text.length]);
  const letters = own.reduce((sum, [, length]) => sum + length, 0);
  return { ...facts, size: letters > 400 ? mostCommon(own) : facts.size, vocabulary: new Set(facts.vocabulary) };
}

// Lays out page `n` of `pages`, which holds the pages around it: [{ width, height, pieces }].
// Returns { blocks, columns } for `finish`. `number` is the page's place in the book.
export function layOut(pages, n, number, facts) {
  const page = pages[n];
  const lists = pages.map(({ pieces }) => toSegments(pieces));
  const body = onPage(facts, lists[n]);
  const running = findRunning(lists, n, body);
  const { groups, paragraphs } = readPage(page, lists[n].filter((s) => !running.has(s)), body);

  const found = findFigures(paragraphs, page, body);
  const notes = findFootnotes(found, groups, body);
  const margin = (kind) => [...running].filter(([, k]) => k === kind).map(([segment]) => ({ ...toParagraph([toLine([...segment.pieces], groups[0] ?? segment)], body), skip: kind }));
  const text = found.filter((p) => !notes.has(p));
  const ordered = [
    ...margin("header"),
    ...text,
    ...[...notes].map((p) => ({ ...p, skip: "footnote" })),
    ...margin("footer"),
    ...turnedText(page.pieces),
  ];
  const blocks = ordered.map((paragraph) => toBlock(paragraph, number));
  joinColumns(blocks, body);
  const columns = groups.filter((g) => g.segments.filter((s) => wordsIn(s.text) > 2).length > 2).map((g) => [g.x, g.right]);
  return { blocks, columns: unique(columns.length ? columns : [[0, page.width]]) };
}

const unique = (columns) => [...new Map(columns.map((c) => [c.map(Math.round).join(), c])).values()];

function readPage(page, segments, body) {
  const groups = divide(segments, segments.length ? spread(segments) : null, body).sort((a, b) => a.isSide - b.isSide);
  const lines = groups.flatMap((group) => {
    const own = toLines(group);
    markEquations(own, body);
    return own;
  });
  const paragraphs = toParagraphs(lines, body);
  paragraphs.forEach((paragraph) => classify(paragraph, body));
  // A name without a number and without text under it is a label in a figure.
  paragraphs.forEach((p, i) => {
    const next = paragraphs[i + 1];
    const isNamed = p.size > 1.3 * body.size || NUMBERED.test(contentText(p)) || REFERENCES.test(contentText(p));
    if (p.heading && !isNamed && next && (!next.isWordy || next.caption) && !next.heading && !next.equation) delete p.heading;
  });
  return { groups, paragraphs };
}

// ---------- Letters and signs ----------

// Some publishers' fonts give the wrong letters for their signs. These are the ones met so far, checked against the
// printed page. An empty text is an arrow or a hat over a letter.
const SIGNS = [
  [/^Optr2k/, { "=": "=", "+": "+", "-": "−", "*": "×", ":": "×", "#": "·", 0: "∂", 6: "<", 7: ">", L: "≈", P: "ε", U: "ℏ", V: "≪", W: "≫", q: "∞", "¢": "Δ", "£": "Φ", "©": "Σ", "°": "Ψ", "¶": "Λ", "¿": "′", œ: "′", Á: "…", Æ: "Ω", Ú: "≥", "…": "≤", ƒ: "|", "™": "Θ" }],
  [/^PBB2k/, { 1: "(", 2: ")", 3: "[", 4: "]", ">": "/", a: "(", b: ")", c: "[", d: "]", e: "{", A: "(", B: ")", C: "[", D: "]", "`": "|" }],
  [/^Grk2k/, { T: "τ", a: "α", b: "β", c: "ψ", d: "δ", f: "φ", g: "γ", h: "η", k: "κ", l: "λ", m: "μ", p: "π", r: "ρ", s: "σ", t: "τ", u: "θ", v: "ω" }],
  [/^CoreTTI2kBold/, { "≥": "j", "/": "/" }],
  [/^WWPI08/, { S: "→" }],
  [/^(?:WWDOC08|Accent2k)/, { S: "", N: "", n: "" }],
  [/^AdvTT.*\.I/, { "=": "/", ";": "," }],
];
// In the fonts of many journals every sign is a fixed number of places off. Seen by a font that has these and no words.
const SHIFTED = { "¼": "=", þ: "+", ð: "(", Þ: ")", "½": "[", "\x8a": "]", f: "{", g: "}" };
const SIGN_FONT = /^(?:Optr2k|PBB2k|Grk2k|CoreTTI2k|WW(?:DOC|PI)|Accent2k|ISUIP|Rads2K|MathematicalPi|MathPi|MathTechnical|Symbol|Wingdings|Webdings|ZapfDingbats|CMEX|\w*MEX|.*-Ex-|.*Extension)/;
const ACCENT = /^[_^ˆ˜¯´`¨˙]$/;

// The text of a piece, with \ufffd for every sign that is missing or not to be trusted.
function readSigns({ text, font }, isShifted) {
  const table = isShifted ? SHIFTED : SIGNS.find(([name]) => name.test(font))?.[1];
  const isSignFont = isShifted || SIGN_FONT.test(font) || (/^AdvP/.test(font) && (!/[a-z]{2}/.test(text) || /ffiffi/.test(text))); // "ffiffi" is the top of a root
  if (!table && !isSignFont) return text.replace(/[\p{Cc}\p{Co}√∑∏∫∮⎛-⎳]/gu, "\ufffd").replace(/^ı$/, "i");
  const isSure = (sign) => /[\s\p{Script=Greek}•]|(?=\p{Sm})[^\x00-\xff√∑∏∫∮]/u.test(sign) || (!isSignFont && /[\x20-\x7e]/.test(sign));
  return [...text].map((sign) => (table && sign in table ? table[sign] : isSure(sign) ? sign : "\ufffd")).join("");
}

// ---------- Segments: pieces side by side on one line, without a gap that could be one between columns ----------

function toSegments(allPieces) {
  const inFont = new Map();
  for (const { font, text } of allPieces) inFont.set(font, `${inFont.get(font) ?? ""} ${text}`);
  const shifted = new Set([...inFont].filter(([, text]) => /[¼þðÞ]/.test(text) && !/[a-z]{3}/.test(text)).map(([font]) => font));
  const pieces = allPieces.filter((p) => !p.isTurned && p.text.trim()).map((p) => ({ ...p, text: readSigns(p, shifted.has(p.font)), right: p.x + p.w })).filter((p) => p.text.trim());
  const rows = [];
  for (const piece of pieces.toSorted((a, b) => b.size - a.size || a.y - b.y)) {
    // Raised and lowered numbers belong to the letter before them.
    const isRaised = (r) => piece.size < 0.85 * r.size && Math.abs(r.y - piece.y) < 0.6 * r.size && r.pieces.some((p) => Math.abs(piece.x - p.right) < 0.2 * r.size);
    const row = rows.find((r) => Math.abs(r.y - piece.y) < 0.3 * r.size) ?? rows.find(isRaised);
    if (row) row.pieces.push(piece);
    else rows.push({ y: piece.y, size: piece.size, pieces: [piece] });
  }
  rows.sort((a, b) => a.y - b.y);
  const segments = [];
  for (const { pieces: row } of rows) {
    let current = null;
    for (const piece of row.sort((a, b) => a.x - b.x)) {
      if (!current || piece.x - current.right > 0.6 * Math.max(piece.size, current.size)) segments.push((current = { pieces: [], right: piece.right, size: 0 }));
      current.pieces.push(piece);
      current.right = Math.max(current.right, piece.right);
      current.size = Math.max(current.size, piece.size);
    }
  }
  return segments.map(({ pieces: own }) => {
    const { size, font } = mainType(own);
    const y = own.find((p) => p.size === size).y;
    return { pieces: own, x: Math.min(...own.map((p) => p.x)), right: Math.max(...own.map((p) => p.right)), y, size, font, text: textOf(own), top: y - 0.8 * size, bottom: y + 0.25 * size };
  });
}

const mainType = (pieces) => ({
  size: mostCommon(pieces.map((p) => [p.size, p.text.length])),
  font: mostCommon(pieces.map((p) => [p.font, p.text.length])),
});

// After a small raised or lowered sign the gap is measured from its box, so a space looks narrower.
const hasSpace = (piece, previous) => previous && piece.x - previous.right > (previous.size < 0.85 * piece.size && /^[\p{L}\d(]/u.test(piece.text) ? 0.09 : 0.17) * Math.max(piece.size, previous.size);
const textOf = (pieces) => pieces.map((p, i) => (hasSpace(p, pieces[i - 1]) ? ` ${p.text}` : p.text)).join("").replace(/\s+/g, " ").trim();

// ---------- Headers, footers and page numbers ----------

const runningKey = (segment) => segment.text.toLowerCase().replace(/\d+/g, "#").replace(/^[ivxlc]+$/, "#");

const edgesOf = (page) => {
  const sorted = page.toSorted((a, b) => a.y - b.y);
  const [first, last] = [sorted[Math.min(3, sorted.length - 1)]?.y + 6, sorted.at(-4)?.y - 6];
  return new Map([...sorted.filter((s) => s.y > last).map((s) => [s, "footer"]), ...sorted.filter((s) => s.y < first).map((s) => [s, "header"])]);
};

// Lines at the top or bottom that come back at the same height, apart from their numbers, on pages nearby.
// Returns a Map from segment to "header" or "footer".
function findRunning(pages, n, body) {
  const page = pages[n];
  const found = new Map();
  if (page.length < 2) return found;
  const nearby = pages.filter((other) => other !== page);
  const isBeside = (a, b) => Math.abs(a.y - b.y) < 2;
  for (const [segment, kind] of edgesOf(page)) {
    const key = runningKey(segment);
    const seen = nearby.filter((other) => [...edgesOf(other)].some(([s, k]) => k === kind && Math.abs(s.y - segment.y) < 4 && runningKey(s) === key)).length;
    if (seen >= (key.includes("#") || pages.length < 4 ? 1 : 2)) found.set(segment, kind);
  }
  // Text beyond it shows that a line is not in the margin.
  for (const [segment, kind] of [...found]) if (page.some((s) => isTextLine(s) && s.font === body.font && !found.has(s) && (kind === "footer" ? s.y > segment.y + 2 : s.y < segment.y - 2))) found.delete(segment);
  // The heads of tables come back too, but the rest of their row does not. In a row that stands apart it is part of the footer.
  const isApart = (row) => Math.min(...page.filter((s) => !row.includes(s)).map((s) => Math.abs(s.y - row[0].y))) > 1.5 * body.spacing * body.size;
  for (const [segment, kind] of [...found]) {
    const row = page.filter((s) => isBeside(s, segment));
    if (row.every((s) => found.has(s))) continue;
    if (kind === "footer" && isApart(row)) row.forEach((s) => found.set(s, kind));
    else found.delete(segment);
  }
  for (const [edge, kind] of [[Math.min(...page.map((s) => s.y)), "header"], [Math.max(...page.map((s) => s.y)), "footer"]]) {
    // A page number, alone or beside a title in a type of its own that stands apart from the text.
    const row = page.filter((s) => Math.abs(s.y - edge) < 2);
    const isOwn = row.every((s) => s.font !== body.font) && isApart(row);
    if (row.some((s) => LONE_NUMBER.test(s.text)) && (row.length === 1 || isOwn)) row.forEach((s) => found.set(s, kind));
  }
  // What lies beyond a header or footer belongs to it.
  const header = Math.min(...[...found].filter(([, k]) => k === "header").map(([s]) => s.y));
  const footer = Math.max(...[...found].filter(([, k]) => k === "footer").map(([s]) => s.y));
  for (const segment of page) {
    if (segment.y < header - 1 && Number.isFinite(header)) found.set(segment, "header");
    if (segment.y > footer + 1 && Number.isFinite(footer)) found.set(segment, "footer");
  }
  return found;
}

// ---------- Columns ----------

const isTextLine = (segment) => wordsIn(segment.text) > 2 && segment.text.length > 12;

// Divides a part of the page at the empty strip between two columns into what lies over the columns, the columns, and
// what lies under them, and each of these again. Returns groups in reading order: [{ x, right, segments, isSide }].
// A narrow column beside a wide one, and the labels of a figure beside text, are at the side: they are read last.
function divide(segments, range, body, isSide = false) {
  if (!segments.length) return [];
  const gutter = findGutter(segments, range, body);
  if (!gutter) return [{ x: range.x, right: range.right, isSide, segments }];
  const middle = segments.filter((s) => s.y >= gutter.top && s.y <= gutter.bottom);
  const left = middle.filter((s) => s.x < gutter.x);
  const right = middle.filter((s) => s.x >= gutter.x);
  const [a, b] = [gutter.x - range.x, range.right - gutter.right];
  const sideOf = (side, own, other) => isSide || (gutter.labels ? gutter.labels === side : own < 0.7 * other);
  const columns = [divide(left, spread(left), body, sideOf("left", a, b)), divide(right, spread(right), body, sideOf("right", b, a))];
  if (gutter.labels) columns[gutter.labels === "left" ? 0 : 1].forEach((group) => (group.isFigure = true));
  return [
    ...divide(segments.filter((s) => s.y < gutter.top), range, body, isSide),
    ...columns.flat(),
    ...divide(segments.filter((s) => s.y > gutter.bottom), range, body, isSide),
  ];
}

// The empty strip with the most text on both sides: { x, right, top, bottom }. Without one, a strip between text
// set around a figure and the figure's labels, which are then named in `labels`. Or null.
function findGutter(segments, range, body) {
  const text = segments.filter(isTextLine);
  if (text.length < 3) return null;
  const width = 0.75 * body.size;
  const edges = new Set([...text.map((s) => Math.ceil(s.right)), ...text.map((s) => Math.floor(s.x - width))]);
  let best = null;
  for (const x of edges) {
    const right = x + width;
    if (x <= range.x || right >= range.right) continue;
    const across = segments.filter((s) => (s.x < right - 0.5 && s.right > x + 1) || (s.right <= x && isTitleOver(s, x))).sort((a, b) => a.y - b.y);
    let from = -Infinity;
    for (const { y } of [...across, { y: Infinity }]) {
      const inside = segments.filter((s) => s.y > from + 1 && s.y < y - 1);
      from = y;
      const found = inside.length > 3 && judge({ x, right }, inside);
      if (found && (!best || found.score > best.score)) best = found;
    }
  }
  return best;

  // Whether a short title stands over both columns: it has a type of its own, nothing beside it, room above it, and text
  // that starts at the same height on both sides under it, or nothing at all any more. Such a title starts a new box.
  function isTitleOver(title, x) {
    if (title.font === body.font || title.size < body.size || !hasWord(title.text)) return false;
    const others = segments.filter((s) => Math.abs(s.y - title.y) > 2);
    if (segments.some((s) => s.x > x && !others.includes(s)) || others.some((s) => s.y < title.y && s.bottom > title.top - 0.5 * body.size)) return false;
    const next = (side) => Math.min(...others.filter((s) => s.y > title.y && s.x > x === side).map((s) => s.y));
    return next(true) === next(false) || Math.abs(next(true) - next(false)) < 0.4 * body.size;
  }

  function judge(strip, inside) {
    const before = inside.filter((s) => s.x < strip.x);
    const after = inside.filter((s) => s.x >= strip.x);
    const [L, R] = [before.filter(isTextLine), after.filter(isTextLine)];
    const isAligned = (edges, reach) => edges.filter((e) => Math.abs(e - mostCommon(edges.map((v) => [Math.round(v), 1]))) < reach).length;
    const near = R.filter((s) => s.x < strip.right + 4.5 * body.size);
    const isBeside = L.length && near.length && spread(L).top < spread(near).bottom && spread(near).top < spread(L).bottom;
    if (isBeside && L.length > 1 && near.length > 1 && L.length + near.length > 5 && isAligned(near.map((s) => s.x), 2.5 * body.size) > 0.6 * near.length) {
      const { top, bottom } = spread([...L, ...near]);
      // Titles and formulas over and under the text belong to its columns too.
      if (bottom - top > 3.5 * body.spacing * body.size) return { ...spread(inside), ...strip, score: 1000 + Math.min(L.length, near.length) + L.length + near.length };
    }
    // Text set around a figure: at least three lines that end, or begin, at the same place, or a wide space between.
    for (const [labels, lines, others, edge] of [["right", L, after, (s) => s.right], ["left", near, before, (s) => s.x]]) {
      if (lines.length < 3 || !others.length || others.filter(isTextLine).length > 1 || others.every((s) => ITEM.test(`${s.text} `) || /^\([\d.]+\)$/.test(s.text))) continue; // the numbers of a list or of equations
      const isInward = labels === "right" ? strip.right < range.right - 2 * body.size : strip.x > range.x + 2 * body.size;
      const same = lines.filter((s) => Math.abs(edge(s) - (labels === "right" ? strip.x : strip.right)) < 0.3 * body.size);
      const space = labels === "right" ? Math.min(...after.map((s) => s.x)) - Math.max(...before.map((s) => s.right)) : 0;
      if (!isInward || (same.length < 3 && (lines.filter((s) => wordsIn(s.text) > 5).length < 4 || space < 1.5 * body.size))) continue;
      let { top, bottom } = spread(lines);
      // Lines with few words or wide spaces belong to that text too.
      const own = labels === "right" ? before : after;
      for (const s of own.toSorted((a, b) => b.y - a.y)) if (s.y < top && top - s.y < body.spacing * body.size) top = s.top;
      for (const s of own.toSorted((a, b) => a.y - b.y)) if (s.y > bottom && s.top - bottom < 0.5 * body.size) bottom = s.bottom;
      if (others.some((s) => s.y > top && s.y < bottom)) return { ...strip, top, bottom, labels, score: same.length };
    }
    return null;
  }
}

// ---------- Lines ----------

const hasWord = (text) => (text.match(/\p{L}{4,}/gu) ?? []).some((word) => !/^(?:sinh|cosh|tanh)$/.test(word));

// The lines of a group. Many books write the formulas of a page after its text, so the pieces are put together by place.
function toLines(group) {
  const pieces = group.segments.flatMap((s) => s.pieces);
  const bases = findBases(pieces);
  const rows = [];
  for (const piece of pieces.filter((p) => !bases.has(p)).sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1);
    const { y, size } = piece;
    const isText = /[\p{L}\d]/u.test(piece.text); // the height of a line comes from its text, not from signs and dots
    if (!row || y - row.y > 0.2 * Math.max(size, row.size)) rows.push({ pieces: [piece], y, size, isText });
    else {
      row.pieces.push(piece);
      if (isText && (size > 1.05 * row.size || !row.isText)) Object.assign(row, { y, size, isText });
    }
  }
  for (const [piece, base] of bases) rows.find((row) => row.pieces.includes(base)).pieces.push(piece);
  const weight = (row) => row.pieces.reduce((sum, p) => sum + p.text.length, 0);
  // The parts of fractions and what stands under "lim" belong to the line beside them.
  for (const row of rows.toSorted((a, b) => weight(a) - weight(b))) {
    if (hasWord(textOf(row.pieces))) continue;
    const i = rows.indexOf(row);
    const [home] = [rows[i - 1], rows[i + 1]].filter((other) => other && (weight(other) >= weight(row) || isBar(row)) && belongs(row, other)).sort((a, b) => Math.abs(a.y - row.y) - Math.abs(b.y - row.y));
    if (!home) continue;
    home.pieces.push(...row.pieces);
    rows.splice(i, 1);
  }
  return rows.map((row) => toLine(row.pieces, group, bases));
}

// Powers, indices and note numbers: small pieces right behind a letter. Returns a Map from each to that letter's piece.
function findBases(pieces) {
  const bases = new Map();
  for (const piece of pieces.toSorted((a, b) => a.x - b.x)) {
    const isBase = (b) => b !== piece && /[\p{L}\d)\]}|.,;:”’*†\ufffd−+]\s*$/u.test(b.text) && Math.abs(piece.x - b.right) < 0.2 * b.size && Math.abs(piece.y - b.y) < 0.65 * Math.max(b.size, piece.size) && (piece.size < 0.85 * b.size || (bases.has(b) && Math.abs(piece.y - b.y) < 1 && piece.size === b.size));
    const [base] = pieces.filter(isBase).sort((a, b) => Math.abs(a.y - piece.y) - Math.abs(b.y - piece.y));
    if (base) bases.set(piece, bases.get(base) ?? base);
  }
  return bases;
}

const isBar = (row) => row.pieces.every((p) => /^\ufffd+$/.test(p.text.trim())); // such as the top of a root

function belongs(row, line) {
  const distance = Math.abs(row.y - line.y) / line.size;
  const isSmall = row.size < 0.85 * line.size;
  const touching = line.pieces.filter((p) => row.pieces.some((r) => Math.min(p.right, r.right) - Math.max(p.x, r.x) > 0.2 * Math.min(p.w, r.w)));
  if (isBar(row) && touching.length) return line.y > row.y && distance < 1.2;
  if (distance < (isSmall ? 0.72 : 0.5)) return true;
  if (distance > 1.05) return false;
  if (touching.length) return !touching.some((p) => hasWord(p.text)); // the other half of a fraction, or "lim" over it
  const { x, right } = spread(line.pieces);
  return row.pieces.every((r) => r.x > x - line.size && r.right < right + line.size); // in the space left for a fraction
}

// Some files write "20 m s" in one piece and the "/" on top of its space. Puts such a sign in its place.
function insertSigns(pieces) {
  for (const sign of pieces.filter((p) => p.text.trim().length === 1)) {
    const host = pieces.find((p) => p !== sign && p.x + 1 < sign.x && p.right - 1 > sign.right && Math.abs(p.y - sign.y) < 0.2 * p.size);
    if (!host) continue;
    const place = { start: 0, end: host.text.length, x: host.x, w: host.w };
    const spaces = [...host.text.matchAll(/ /g)].map(({ index }) => {
      const isInUnit = /(?:^|[\s(\d])\p{L}{1,4}$/u.test(host.text.slice(0, index)) && /^\p{L}{1,3}(?!\p{L})/u.test(host.text.slice(index + 1));
      return { index, distance: Math.abs(xAt(place, host.text, index) - sign.x) + (isInUnit ? 0 : 0.8 * host.size) };
    });
    const [space] = spaces.sort((a, b) => a.distance - b.distance);
    if (!space || space.distance > 2 * host.size) continue;
    const rest = { ...host, text: host.text.slice(space.index + 1), x: sign.right, w: host.right - sign.right };
    Object.assign(host, { text: host.text.slice(0, space.index), w: sign.x - host.x, right: sign.x });
    pieces.push(rest);
  }
  return pieces;
}

function toLine(pieces, group, bases = new Map()) {
  pieces = insertSigns(pieces).sort((a, b) => a.x - b.x || a.y - b.y);
  const largest = mainType(pieces).size;
  const words = pieces.filter((p) => p.size > 0.85 * largest && /\p{L}{2}/u.test(p.text)); // their type counts, not that of the signs between them
  const { size, font } = mainType(words.length ? words : pieces);
  const y = pieces.find((p) => p.size === size).y;
  const share = (a, b) => (Math.min(a.right, b.right) - Math.max(a.x, b.x)) / Math.max(0.1, Math.min(a.w, b.w));
  pieces = pieces.filter((p) => !(ACCENT.test(p.text.trim()) && pieces.some((other) => other !== p && share(p, other) > 0.3)));
  // Things over one another are a fraction or the like, which cannot be read in one line; but not an index under
  // a power. (Plus over minus gives the limits of a value.)
  const stacked = new Set();
  pieces.forEach((p, i) => {
    for (const other of pieces.slice(i + 1)) {
      if (share(p, other) < 0.4 || Math.abs(p.y - other.y) < 0.25 * size) continue;
      const [upper, lower] = p.y < other.y ? [p, other] : [other, p];
      const isIndex = bases.has(p) && bases.has(other) && !/[+−±-]/.test(upper.text + lower.text) && upper.size < 0.85 * size && lower.size < 0.85 * size && upper.y < y && lower.y > y && lower.y < y + 0.3 * size;
      if (!isIndex) stacked.add(p).add(other);
    }
  });
  pieces = pieces.map((p, i) => ({ ...p, text: stacked.has(p) ? "\ufffd" : p.text, isApart: !bases.has(p) && hasSpace(p, pieces[i - 1]) }));
  const gaps = pieces.filter((p, i) => i && p.x - pieces[i - 1].right > 2.5 * size).length;
  return { group, pieces, gaps, text: textOf(pieces), plain: textOf(pieces.filter((p) => p.size > 0.85 * size)), y, x: pieces[0].x, right: Math.max(...pieces.map((p) => p.right)), top: y - 0.8 * size, bottom: y + 0.25 * size, size, font };
}

// ---------- Displayed equations ----------

// The share of a line's letters that belong to ordinary words.
function wordShare(text) {
  const words = text.match(/(?<!\p{L})\p{L}{3,}(?!\p{L})/gu) ?? [];
  return words.filter((w) => !isMath(w) && !/^(?:for|and)$/.test(w)).join("").length / Math.max(1, text.replace(/\s/g, "").length);
}

// Whether some letters are names of things in a formula, such as "sinθ", "nRT", "xdx" or "nlogn", and not a word.
const isMath = (word) => /^(?:sin|cos|tan|exp|lim|max|min|sup|inf|det|mod|arg|var|tot|net|rad|arc(?:sin|cos|tan)|(?:sin|cos|tan)h|cot|sec|csc|\p{L}?log(?!ic|in|o)\p{L}{0,2}|\p{L}?ln\p{L}{0,2})$/iu.test(word) || /\p{Script=Greek}/u.test(word) || /^[b-df-hj-np-tv-xz]+$/.test(word) || (word.length < 5 && /\p{Ll}\p{Lu}/u.test(word));

// Marks lines that are equations on lines of their own: few words, an operator, and set in from both sides or numbered.
// All parts of one equation get the same mark.
function markEquations(lines, body) {
  const plainWords = (line) => (line.plain.match(/(?<![\p{L}-])(?<!\d )\p{Ll}{2,}(?!\p{L})/gu) ?? []).filter((word) => !isMath(word)).length;
  // Closer together than two lines of text, as the halves of a fraction. There the names of units are not words.
  const isClose = (a, b) => b && Math.abs(a.y - b.y) < 0.85 * body.spacing * Math.max(a.size, b.size);
  const withoutUnits = (text) => text.replace(/(?<=\d )[\p{L}/·]+/gu, (unit) => unit.replace(/\p{L}/gu, "1"));
  const isLoose = lines.map((line, i) => wordShare(isClose(line, lines[i - 1]) || isClose(line, lines[i + 1]) ? withoutUnits(line.plain) : line.plain) < 0.35 && plainWords(line) < 2 && !ITEM.test(line.text) && !PROBLEM.test(line.text));
  const touches = (a, b) => b && a.top < b.bottom && b.top < a.bottom;
  // A number like (3.10) at the right edge, apart from the rest.
  const isNumbered = lines.map(({ text, right, group, pieces, size }) => {
    if (!OPERATOR.test(text) || !EQUATION_NUMBER.test(text) || right < group.right - 2.5 * body.size) return false;
    const last = pieces.findLastIndex((p) => p.text.includes("("));
    return last > 0 && pieces[last].x - pieces[last - 1].right > 0.6 * size;
  });
  // A remark beside an equation, as in "(body in equilibrium)" or "for all x", goes with it.
  const isRemark = lines.map((line, i) => !isLoose[i] && line.x > line.group.x + 1.5 * body.size && (/^\(/.test(line.text) || (line.text.match(/\p{L}{2,}/gu) ?? []).filter((word) => !isMath(word)).length < 5) && [i - 1, i + 1].some((k) => (isLoose[k] || isNumbered[k]) && touches(line, lines[k]) && OPERATOR.test(lines[k].text)));
  const isPart = lines.map((_, i) => isLoose[i] || isRemark[i] || isNumbered[i]);
  const isAtEdge = (line) => line.x - line.group.x < 0.05 * (line.group.right - line.group.x);
  const stands = ({ x, right }, group) => x - group.x > 0.08 * (group.right - group.x) && group.right - right > 0.08 * (group.right - group.x);
  for (let i = 0; i < lines.length; i++) {
    if (!isPart[i]) continue;
    // The last line of a paragraph, with only a formula in it, is not part of the equation under it.
    if (i && !isPart[i - 1] && isAtEdge(lines[i]) && !isEnded(lines[i - 1].text) && lines[i].y - lines[i - 1].y < 1.2 * body.spacing * body.size && !isNumbered[i]) continue;
    let end = i;
    while (end < lines.length && isPart[end] && (end === i || lines[end].top - lines[end - 1].bottom < 1.2 * body.size)) end++;
    const run = lines.slice(i, end);
    const text = run.map((l) => l.text).join(" ");
    const isStacked = run.some((line, k) => k && isLoose[i + k] && isLoose[i + k - 1] && isClose(line, run[k - 1]));
    const isLong = (run.length > 1 ? /[=\ufffd]/ : /\ufffd/).test(text) && wordShare(run.map((l) => l.plain).join(" ")) < 0.2;
    const isMatrix = run.length > 1 && !wordShare(text) && run.at(-1).y - run[0].y < 1.35 * run[0].size * (run.length - 1); // or a row of fractions
    if ((OPERATOR.test(text) || isMatrix) && text.length > 2 && (stands(spread(run), lines[i].group) || isLong || isStacked || isNumbered.slice(i, end).some(Boolean))) run.forEach((line) => (line.equation = run[0]));
    i = end - 1;
  }
}

// ---------- Paragraphs ----------

function toParagraphs(lines, body) {
  const groups = [];
  lines.forEach((line, i) => {
    if (i && !startsParagraph(line, lines[i - 1], groups.at(-1), body)) groups.at(-1).push(line);
    else groups.push([line]);
  });
  return groups.map((group) => toParagraph(group, body));
}

function startsParagraph(line, previous, paragraph, body) {
  if (line.equation || previous.equation) return line.equation !== previous.equation;
  if (CONTINUED.test(line.text) || CONTINUED.test(previous.text)) return true;
  if (line.group.isSide !== previous.group.isSide) return true;
  if (line.gaps || previous.gaps) return true; // rows of a table or a list of contents
  const isOneTitle = line.font === previous.font && line.font !== body.font && line.y - previous.y < 1.5 * line.size && !isEnded(previous.text);
  if ((Math.abs(line.size - previous.size) > 0.12 * previous.size && !isOneTitle) || BULLET.test(line.text)) return true;
  if (isNamedLine(paragraph[0], body) ? line.font !== previous.font : isNamedLine(line, body)) return true;
  const ended = isEnded(previous.text);
  const gap = line.y - previous.y;
  const near = 0.8 * line.size;
  if (body.captions && line.pieces[0].font === body.captions && PROBLEM.test(line.text)) return true;
  const mark = line.text.match(CAPTION)?.[3];
  if (mark && (mark !== "." || gap > 1.1 * body.spacing * line.size || isOwnType(line, body))) return true; // but not "... as shown in | Table 6. The ..."
  if (gap < -near) return ended; // the next column
  if (gap > 1.35 * body.spacing * line.size) return ended || !/^\p{Ll}/u.test(line.text); // space between, perhaps only a picture
  if (line.group !== previous.group) return ended;
  if (ended && PROBLEM.test(line.text) && line.pieces[0].font !== body.font) return true;
  const right = Math.max(line.right, ...paragraph.filter((l) => l.group === line.group).map((l) => l.right));
  const isShort = previous.right < right - 3 * line.size;
  const isCentred = Math.abs(line.x + line.right - previous.x - previous.right) < 0.4 * line.size;
  if (line.x > previous.x + near && !isCentred) return !ITEM.test(paragraph[0].text) && (ended || isShort); // first line set in
  if (paragraph.length > 1 && line.x < previous.x - near && !isCentred && Math.abs(line.x - paragraph[0].x) < near) return true; // later lines set in
  return ended && isShort; // short last line
}

// Whether a line begins in a type that running text does not use.
const isOwnType = (line, body) => line.pieces[0].font !== body.font || line.size < 0.95 * body.size;

// A line such as "4.1 Results", in a type that running text does not use.
const isNamedLine = (line, body) => NUMBERED.test(line.text) && line.text.length < 80 && line.pieces.every((p) => p.font !== body.font);

// { lines, runs, places (without a page), size, font, ...box }
function toParagraph(lines, body) {
  const content = { runs: [], places: [], length: 0 };
  lines.forEach((line, i) => {
    if (i) addLineBreak(content, line.text, body.vocabulary);
    for (const piece of line.pieces) addPiece(content, piece, line);
  });
  const { size, font } = lines.toSorted((a, b) => b.text.length - a.text.length)[0];
  const equation = Boolean(lines[0].equation);
  if (!equation) {
    spoilFormulas(content);
    replaceFormulas(content);
  }
  return { lines, group: lines[0].group, runs: content.runs, places: content.places, equation, size, font, ...spread(equation ? lines.flatMap((l) => l.pieces.map((p) => ({ ...p, top: p.y - 0.8 * p.size, bottom: p.y + 0.25 * p.size }))) : lines) };
}

// Small raised text that makes a whole formula, as in e^(2x+1), cannot be said in passing. The rest are powers and marks.
const RAISED_FORMULA = /^(?!\d+[-–]\d+$|(?:st|nd|rd|th)$).*(?:[\p{L}\d)]\s*[-−–+/=×·]\s*[\p{L}\d(]|\p{L}[\p{L}\d(]|^[-−–+]\s+\d)/u;

// A sign without anything after it: what belongs there stands somewhere else on the page.
const HOLE = /(?<=[\p{L}\p{N}\ufffd)\]|′]\s*)[=≈≤≥<>](?=\s+(?:[=≈≤≥×]|\+\s)|\s*[.,;]?$|\s*[.,;]\s|\s*\(\d+\.\d+[a-z]?\))|\+(?=\s+=)/gu;

const contentText = (content) => content.runs.map((run) => run.text).join("");

function addText(content, text, style = {}) {
  const last = content.runs.at(-1);
  if (last && !last.sup === !style.sup && !last.sub === !style.sub) last.text += text;
  else content.runs.push({ text, ...style });
  content.length += text.length;
}

function addPiece(content, piece, line) {
  let text = piece.text.replace(/\s+/g, " ");
  if (!content.length || /\s$/.test(content.runs.at(-1).text)) text = text.trimStart();
  else if (piece.isApart && !text.startsWith(" ")) addText(content, " ");
  if (!text) return;
  const isSmall = piece.size < 0.85 * line.size;
  if (isSmall) text = text.trimEnd();
  const style = isSmall && piece.y < line.y - 0.12 * line.size ? { sup: true } : isSmall && piece.y > line.y + 0.05 * line.size ? { sub: true } : {};
  const start = content.length;
  addText(content, text, style);
  content.places.push({ start, end: content.length, x: piece.x, y: piece.y - 0.8 * piece.size, w: piece.w, h: 1.05 * piece.size });
}

// Between two lines: a space, or nothing where a word was cut by a hyphen.
// Whether the hyphen belongs to the word is looked up in the rest of the book.
function addLineBreak(content, next, vocabulary) {
  const before = contentText(content).slice(-60);
  const cutLast = () => {
    content.runs.at(-1).text = content.runs.at(-1).text.slice(0, -1);
    content.places.at(-1).end--;
    content.length--;
  };
  if (/\u00ad$/.test(before)) return cutLast();
  if (/[—–]$/.test(before)) return;
  const head = before.match(/[\p{L}\d][\p{L}\d-]*-$/u)?.[0].toLowerCase();
  if (!head) return /\s$/.test(before) ? undefined : addText(content, " ");
  if (/-.*-$|\d-$/.test(head)) return; // as in "on-the-|scene" and "34-|layer"
  const tail = next.match(/^\p{Ll}[\p{L}-]*/u)?.[0].toLowerCase();
  if (tail && !(vocabulary.has(head + tail) && !vocabulary.has(head.slice(0, -1) + tail))) cutLast();
}

// Marks with \ufffd what is there but does not make sense when it is read in one line.
function spoilFormulas(content) {
  const holes = new Set(Array.from(contentText(content).matchAll(HOLE), ({ index, 0: found }) => index + found.length - 1));
  let at = 0;
  for (const run of content.runs) {
    const isFormula = run.sup && RAISED_FORMULA.test(run.text) && !hasWord(run.text);
    run.text = run.text.replace(/[^]/g, (sign) => (holes.has(at++) || isFormula ? "\ufffd" : sign));
  }
}

// Puts "[equation]" in the place of each formula inside a sentence that has a sign in it that cannot be trusted.
function replaceFormulas(content) {
  const text = contentText(content);
  if (!text.includes("\ufffd")) return;
  // Whether a word is part of the formula beside it, which begins or ends with `next`.
  const isPart = ({ text: token, isIndexed }, next) => {
    if (/^\(\w{1,4}\)[.,;:]?$/.test(token)) return false; // "(b)" in a list
    if (isIndexed) return true;
    const core = token.replace(/[()[\]{}]|[.,;:]+$/g, "");
    if (/^[aAI]$/.test(core)) return /^[=+−×·/<>≤≥\ufffd]$/.test(next) || (core === "A" && /\d/.test(next)); // a word, unless a sign follows; or 15 A
    if (/^[—–-]?$/.test(core)) return false;
    return /^(?:\d[\d.,]*[°%′″]?|\p{L}['′]?\d{0,2}|[^\p{L}\d]+|Hz|mol|(?=\p{L}*\d)[\p{L}\d]+)$/u.test(core) || (/^\p{L}{2,}$/u.test(core) && isMath(core)) || (/[=<>≤≥≈±×·−+/|∂→]/.test(core) && !/\p{L}{4,}/u.test(core));
  };
  let at = 0;
  const small = content.runs.map((run) => ({ sub: run.sub, sup: run.sup, start: at, end: (at += run.text.length) }));
  const indexes = small.filter((run) => run.sub);
  const tokens = [...text.matchAll(/\S+/g)].map((m) => {
    const [start, end] = [m.index, m.index + m[0].length];
    return { start, end, text: m[0], isBad: m[0].includes("\ufffd"), isIndexed: indexes.some((run) => run.start < end && run.end > start) };
  });
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].isBad) continue;
    let [from, to] = [i, i];
    while (from > 0 && isPart(tokens[from - 1], tokens[from].text[0]) && !/[.,;:]$/.test(tokens[from - 1].text)) from--;
    while (to + 1 < tokens.length && !/[.,;:]$/.test(tokens[to].text) && (tokens[to + 1].isBad || isPart(tokens[to + 1], tokens[to].text.at(-1)))) to++;
    const all = text.slice(tokens[from].start, tokens[to].end);
    const last = ranges.at(-1);
    // A lone sign before or after a whole sentence is a bullet, or marks the end of a passage.
    if (all === "\ufffd" && (!i || isEnded(tokens[i - 1].text)) && (i ? !tokens[i + 1] : /^\p{L}{2,}/u.test(tokens[1]?.text ?? ""))) ranges.push({ ...tokens[i], text: i ? "■" : "•" });
    else if (last && tokens[from].start <= last.end + 1) last.end = tokens[to].end;
    else ranges.push({ start: tokens[from].start, end: tokens[to].end, text: FORMULA });
    i = to;
  }
  for (const range of ranges.reverse()) {
    const inside = text.slice(range.start, range.end);
    const tail = inside.match(/[.,;:]*$/)[0].length + (/^[^(]*\)[.,;:]*$/.test(inside) && !small.some((run) => run.sup && run.end === range.end) ? 1 : 0); // the full stop of the sentence stays
    if (range.end - tail > range.start) range.end -= tail;
    replaceText(content, range);
  }
}

function replaceText(content, { start, end, text }) {
  const [before] = cut(content, start);
  const [, after] = cut(content, end, end);
  const longer = start + text.length - end;
  const covered = content.places.filter((p) => p.end > start && p.start < end).map((p) => ({ ...p, ...partOf(p, contentText(content), Math.max(p.start, start), Math.min(p.end, end)), start, end: start + text.length }));
  content.runs = [...before.runs, { text }, ...after.runs];
  content.places = [...before.places, ...covered, ...after.places.map((p) => ({ ...p, start: p.start + end + longer, end: p.end + end + longer }))];
  content.length += longer;
}

// ---------- What a paragraph is ----------

function classify(paragraph, body) {
  const { lines, size, font } = paragraph;
  const text = contentText(paragraph);
  const isBodySize = isTextSize(size, body);
  const width = (line) => (line.right - line.x) / (line.group.right - line.group.x);
  const words = text.match(/\p{L}{2,}/gu)?.length ?? 0;
  const isPlain = !paragraph.equation && !lines.some((l) => l.gaps) && wordShare(text) > 0.4;
  paragraph.isBody = isBodySize && words > 0;
  paragraph.isWordy = isPlain && words >= 5;
  // Running text, as against the inside of a figure or a table.
  const isLong = words >= 20 && font === body.font && wordShare(text) > 0.4;
  paragraph.isProse = isBodySize && (isLong || (isPlain && ((words >= 8 && lines.some((l) => width(l) > 0.75)) || (words >= 5 && isEnded(text)))));

  const isShort = lines.length <= 3 && text.length < 160 && !/[.,;]$/.test(text) && words > 0;
  // A passage of its own, such as a box beside the text, which can be set in any type.
  paragraph.isPassage = isPlain && words >= 25 && isEnded(text);
  const isLarge = size > 1.08 * body.size && !isBodySize;
  const { group } = lines[0];
  const isCentred = Math.abs(paragraph.x + paragraph.right - group.x - group.right) < 0.1 * (group.right - group.x);
  const isPlaced = size > 1.3 * body.size || NUMBERED.test(text) || isCentred || paragraph.x - group.x < 2 * body.size; // names inside figures lie anywhere
  if (isPlain && isShort && isPlaced && /^(?:\d|["“‘]?\p{Lu})/u.test(text) && (isLarge || (isBodySize && font !== body.font))) {
    paragraph.heading = size > 1.6 * body.size ? "h1" : isLarge ? "h2" : "h3";
  }

  const [, name, number, mark, next] = text.match(CAPTION) ?? [];
  // "Figure 3: ..." or a type of its own. A sentence can start with "Figure 3 shows", and that is read.
  if (name && (mark || !next || (isOwnType(lines[0], body) && /^[\p{Lu}(]/u.test(next)))) {
    paragraph.caption = { kind: /^t/i.test(name) ? "table" : "figure", label: `${/^t/i.test(name) ? "Table" : "Figure"} ${number}` };
  } else if (PROBLEM.test(text) && (body.captions ? firstFont(paragraph) === body.captions : group.isSide && isOwnType(lines[0], body))) {
    paragraph.caption = { kind: "figure", label: `Figure ${text.match(PROBLEM)[0]}`, isNumber: true }; // some books give only the number
  } else return;
  paragraph.isProse = false;
  delete paragraph.heading;
}

// ---------- Figures and tables ----------

// What lies over and under a caption, up to the nearest running text on either side.
function around(caption, paragraphs, page, body) {
  const { group } = caption.lines[0];
  const range = { x: Math.min(group.x, caption.x), right: Math.max(group.right, caption.right) };
  const isOutside = (p) => p.x < range.x - 0.15 * (range.right - range.x) || p.right > range.right + 0.15 * (range.right - range.x);
  const isLineOfText = (p) => p.isBody && p.font === body.font && p.x - p.group.x < 2 * body.size && wordsIn(contentText(p)) > (p.lines.some((l) => l.gaps) ? 7 : 2); // also a short one
  const isPassage = (p) => p.isPassage && (p.isBody || p.right - p.x > 0.5 * (range.right - range.x)); // not a remark inside a figure
  const isBarrier = (p) => p.isProse || isLineOfText(p) || isPassage(p) || p.heading || p.caption || p.onpage || isOutside(p);
  const near = paragraphs.filter((p) => p !== caption && p.x < range.right - 2 && p.right > range.x + 2);
  const over = near.filter((p) => p.bottom <= caption.top + 3);
  const under = near.filter((p) => p.top >= caption.bottom - 3);
  const top = Math.max(0.05 * page.height, ...over.filter(isBarrier).map((p) => p.bottom));
  const bottom = Math.min(0.95 * page.height, ...under.filter(isBarrier).map((p) => p.top));
  return {
    over: { inside: over.filter((p) => !isBarrier(p) && p.top >= top - 2), box: { ...range, top, bottom: caption.top } },
    under: { inside: withoutTitle(under.filter((p) => !isBarrier(p) && p.bottom <= bottom + 2)), box: { ...range, top: caption.bottom, bottom } },
  };

  // Lines close over the text under a figure belong to that text.
  function withoutTitle(inside) {
    const kept = inside.toSorted((a, b) => a.top - b.top);
    for (let edge = bottom; kept.length && bottom < 0.95 * page.height && edge - kept.at(-1).bottom < 0.5 * kept.at(-1).size; ) edge = kept.pop().top;
    return kept;
  }
}

// A figure beside its caption: everything in smaller type from the height of the caption down to the next running text.
function besideCaption(caption, paragraphs, body) {
  if (!caption.group.isSide) return [];
  const others = paragraphs.filter((p) => p.group !== caption.group && !p.onpage && p.bottom > caption.top);
  const end = Math.min(Infinity, ...others.filter((p) => p.isProse).map((p) => p.top));
  return end < caption.bottom ? [] : others.filter((p) => p.bottom <= end + 2 && p.top > caption.top - 2 * body.size && !p.caption);
}

// Replaces the inside of each figure and table by one "onpage" block next to its caption.
function findFigures(paragraphs, page, body) {
  let result = paragraphs;
  for (const caption of paragraphs.filter((p) => p.caption)) {
    const { kind, label } = caption.caption;
    const beside = besideCaption(caption, result, body);
    if (beside.length) {
      const block = { onpage: { kind, label }, lines: [], group: caption.group, ...spread([...beside, caption]) };
      result = result.filter((p) => !beside.includes(p));
      result.splice(result.indexOf(caption), 0, block);
      continue;
    }
    const sides = around(caption, result, page, body);
    const usual = kind === "figure" ? body.figures : body.tables;
    const other = usual === "over" ? "under" : "over";
    const hasRoom = ({ box }) => box.bottom - box.top > 4 * body.size;
    const side = sides[usual].inside.length || (hasRoom(sides[usual]) && !sides[other].inside.length) ? usual : sides[other].inside.length || hasRoom(sides[other]) ? other : null;
    if (!side) continue; // nothing there
    const { inside, box } = sides[side];
    // Without text inside it is a picture, which can fill all of the room.
    const block = { onpage: { kind, label }, lines: [], group: caption.group, ...(inside.length && kind === "table" ? spread(inside) : box) };
    result = result.filter((p) => !inside.includes(p));
    result.splice(result.indexOf(caption) + (side === "over" ? 0 : 1), 0, block);
  }
  // What is left of the labels in a figure that text is set around.
  for (const label of result.filter((p) => p.group.isFigure && !p.isWordy && !p.caption && !p.onpage)) {
    const figure = result.find((p) => p.onpage && p.group === label.group);
    if (!figure) continue;
    Object.assign(figure, spread([figure, label]));
    result = result.filter((p) => p !== label);
  }
  return result;
}

// ---------- Footnotes ----------

// Small type at the foot of a column that starts with a mark, or is much smaller than the rest. Returns a Set.
function findFootnotes(paragraphs, groups, body) {
  const notes = new Set();
  const isSmall = (p) => !p.caption && !p.equation && !p.heading && p.size < 0.93 * body.size;
  // In a size that running text comes in too, only a raised mark tells a note.
  const isNote = (p) => (p.runs[0]?.sup && NOTE_START.test(contentText(p))) || (!isTextSize(p.size, body) && (NOTE_START.test(contentText(p)) || p.size < 0.83 * body.size));
  const feet = groups.filter((group) => !group.isSide && !groups.some((g) => g !== group && g.x < group.right && g.right > group.x && spread(g.segments).top > spread(group.segments).bottom));
  for (const group of feet) {
    const own = paragraphs.filter((p) => p.lines[0]?.group === group).sort((a, b) => a.top - b.top);
    const foot = [];
    while (own.length && isSmall(own.at(-1))) foot.push(own.pop());
    while (foot.length && !isNote(foot.at(-1))) foot.pop(); // the topmost has to look like a note
    foot.forEach((p) => notes.add(p));
  }
  return notes;
}

// Text set sideways: a stamp in the margin is not read aloud, a whole table is, in the file's own order.
function turnedText(pieces) {
  const turned = pieces.filter((p) => p.isTurned && p.text.trim()).map((p) => ({ ...p, text: readSigns(p), isApart: true }));
  if (!turned.length) return [];
  const content = { runs: [], places: [], length: 0 };
  turned.forEach((piece) => addPiece(content, piece, piece));
  replaceFormulas(content);
  content.places = []; // the boxes would be wrong
  return [{ ...content, lines: [], size: 0, ...(content.length < 100 && { skip: "header" }) }];
}

// ---------- Blocks ----------

function toBlock(paragraph, page) {
  const { x, right, top, bottom } = paragraph;
  const rect = { x, y: top, w: right - x, h: bottom - top };
  if (paragraph.onpage) return { type: "onpage", ...paragraph.onpage, page, rect };
  if (paragraph.equation) {
    const number = contentText(paragraph).match(EQUATION_NUMBER)?.[0];
    return { type: "onpage", kind: "equation", label: number ? `Equation ${number}` : "Equation", page, rect };
  }
  const { runs, places, heading, caption, size, font, isBody, group } = paragraph;
  const skip = paragraph.skip ?? (caption ? "caption" : CONTINUED.test(contentText(paragraph)) ? "footer" : undefined);
  return {
    type: heading ?? "p",
    runs,
    places: places.map((place) => ({ page, ...place })),
    ...(skip && { skip }),
    style: `${font} ${Math.round(size)}`,
    ...(isBody && { isBody }),
    ...(group?.isSide && { isSide: true }),
  };
}

// ---------- Sentences that go on in the next column or on the next page ----------

const isAside = (block) => block.skip || block.isSide || (block.type === "onpage" ? block.kind !== "equation" : block.type === "p" && !block.isBody);
const isOpen = (block) => block?.type === "p" && block.isBody && !isEnded(blockText(block));

// The first sentence of a block, as the end of one that began before: the character where it ends.
function restOfSentence(block) {
  if (block?.type !== "p" || !block.isBody || ITEM.test(blockText(block)) || PROBLEM.test(blockText(block))) return 0;
  const [sentence] = splitSentences(blockText(block));
  return sentence ? sentence.offset + sentence.text.length : 0;
}

function joinColumns(blocks, body) {
  for (let i = 0; i < blocks.length; i++) {
    if (isAside(blocks[i]) || !isOpen(blocks[i])) continue;
    let n = i + 1;
    while (blocks[n] && isAside(blocks[n])) n++;
    const end = restOfSentence(blocks[n]);
    if (!end || !isFurther(blocks[i], blocks[n])) continue;
    const [head, rest] = cut(blocks[n], end);
    append(blocks[i], head, body.vocabulary);
    if (blockText(rest).trim()) Object.assign(blocks[n], rest);
    else blocks.splice(n, 1);
  }
}

// Whether a block starts in another column, or under something that stands between.
function isFurther(block, next) {
  const [last, first] = [block.places.at(-1), next.places[0]];
  return !last || !first || first.y < last.y || first.y > last.y + 3 * last.h || first.x > last.x + last.w;
}

// The blocks of a page as they are kept, from what `layOut` found on it and on the pages before and after it (or null):
// a sentence that runs across two pages belongs to the page where it starts.
export function finish(before, page, after, facts) {
  const { blocks, columns } = structuredClone(page);
  const own = (list) => list.filter((block) => !isAside(block));
  const goesOn = (from, to) => {
    const [last, next] = [own(from.blocks).at(-1), own(to.blocks)[0]];
    if (!isOpen(last) || last === next) return 0;
    const end = restOfSentence(next);
    const isAll = end >= (next ? blockText(next).trimEnd().length : 0);
    return isAll && own(to.blocks).length < 2 ? 0 : end; // a page is not left without text
  };
  const tail = after && goesOn(page, after);
  if (tail) append(own(blocks).at(-1), cut(own(after.blocks)[0], tail)[0], new Set(facts.vocabulary));
  const head = before && goesOn(before, page);
  if (head) {
    const [first] = own(blocks);
    const [, rest] = cut(first, head);
    if (blockText(rest).trim()) Object.assign(first, rest);
    else blocks.splice(blocks.indexOf(first), 1);
  }
  markNumberedReferences(blocks);
  const headings = blocks.flatMap((block, at) => (/^h\d$/.test(block.type) ? [{ at, style: block.style, size: Number(block.style.split(" ").at(-1)), isReferences: REFERENCES.test(blockText(block).trim()) }] : []));
  for (const block of blocks) ["style", "isBody", "isSide"].forEach((name) => delete block[name]);
  return { blocks, columns, headings };
}

// The characters from `start` to `end` of a place, as a smaller place.
function partOf(place, text, start, end) {
  const [x, right] = [xAt(place, text, start), xAt(place, text, end)];
  return { x, w: right - x };
}

// Divides runs and places at a character. The second half starts at its first letter, or at `from`.
function cut({ runs, places }, at, from) {
  const text = runs.map((r) => r.text).join("");
  from ??= at + (text.slice(at).match(/^\s+/)?.[0].length ?? 0);
  const take = (start, end) => {
    let position = 0;
    const kept = [];
    for (const run of runs) {
      const part = run.text.slice(Math.max(0, start - position), Math.max(0, end - position));
      if (part) kept.push({ ...run, text: part });
      position += run.text.length;
    }
    const inside = places
      .filter((p) => p.end > start && p.start < end)
      .map((p) => {
        const [a, b] = [Math.max(p.start, start), Math.min(p.end, end)];
        return { ...p, ...partOf(p, text, a, b), start: a - start, end: b - start };
      });
    return { runs: kept, places: inside };
  };
  return [take(0, at), take(from, text.length)];
}

function append(block, { runs, places }, vocabulary) {
  const content = { runs: block.runs, places: block.places, length: blockText(block).length };
  addLineBreak(content, runs.map((r) => r.text).join(""), vocabulary);
  const shift = content.length;
  runs.forEach(({ text, ...style }) => addText(content, text, style));
  places.forEach((p) => content.places.push({ ...p, start: p.start + shift, end: p.end + shift }));
}

// ---------- The reference list ----------

export const isReferences = (title) => REFERENCES.test(title.trim());

// A list numbered [1], [2], ... is one, whatever stands over it. Long entries can fall into several paragraphs.
function markNumberedReferences(blocks) {
  const numberOf = (block) => Number(blockText(block).match(/^\[(\d+)\]/)?.[1]);
  const texts = blocks.filter((block) => block.runs && !["header", "footer"].includes(block.skip));
  const numbered = texts.filter((block) => numberOf(block));
  if (numbered.length < 4 || numbered.some((block, i) => i && Math.abs(numberOf(block) - numberOf(numbered[i - 1])) > 8)) return;
  const [from, to] = [texts.indexOf(numbered[0]), texts.indexOf(numbered.at(-1))];
  if (to - from > 4 * numbered.length) return;
  blocks.slice(blocks.indexOf(numbered[0]), blocks.indexOf(texts[to]) + 1).forEach((block) => (block.skip ??= "references"));
}

// Follows the reference list through the book: from its heading to the next heading of the same kind, or a larger one.
// `headings` are those of a page or chapter; `open` is the heading of a list that began before it, or null.
// Returns { from, to, open }: which blocks belong to the list, and its heading if it goes on.
export function referencesIn(headings, open, length) {
  let from = open ? 0 : length;
  let to = length;
  for (const heading of headings) {
    if (!open && heading.isReferences) [open, from] = [heading, heading.at + 1];
    else if (open && !heading.isReferences && (heading.style === open.style || heading.size > open.size)) return { from, to: heading.at, open: null };
  }
  return { from, to, open };
}

// ---------- Boxes for highlighting ----------

// Widths of letters in an ordinary book type, in thousandths of its size. Good enough to find a letter in a line of any type.
const WIDTHS = Object.fromEntries(
  Object.entries({ "ijltI.,;:'’!|/ ": 270, "frJs()[]-": 340, "acezt?": 440, "mM": 830, "wW": 830, "ABCDEFGHKLNOPQRSTUVXYZ": 680 }).flatMap(([letters, width]) => [...letters].map((letter) => [letter, width])),
);
const widthOf = (text) => [...text].reduce((sum, letter) => sum + (WIDTHS[letter] ?? 500), 0);

// Where the character at `at` (in the text of the block) starts within a place.
function xAt(place, text, at) {
  if (at <= place.start) return place.x;
  if (at >= place.end) return place.x + place.w;
  return place.x + (place.w * widthOf(text.slice(place.start, at))) / widthOf(text.slice(place.start, place.end));
}

// The boxes that cover some characters of a block: [{ page, x, y, w, h }], one for each line.
export function boxesFor(block, start, end) {
  const text = blockText(block);
  const boxes = [];
  for (const place of block.places ?? []) {
    if (place.end <= start || place.start >= end) continue;
    const x = xAt(place, text, Math.max(start, place.start));
    const box = { page: place.page, x, y: place.y, w: xAt(place, text, Math.min(end, place.end)) - x, h: place.h };
    const last = boxes.at(-1);
    const isSameLine = last && last.page === box.page && Math.abs(last.y + last.h - box.y - box.h) < 0.5 * Math.max(last.h, box.h) && box.x > last.x && box.x < last.x + last.w + 2 * last.h;
    if (!isSameLine) boxes.push(box);
    else {
      const [top, bottom] = [Math.min(last.y, box.y), Math.max(last.y + last.h, box.y + box.h)];
      Object.assign(last, { w: Math.max(last.w, box.x + box.w - last.x), y: top, h: bottom - top });
    }
  }
  return boxes;
}
