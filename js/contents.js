// The inside of an open book, for the reader's screen and for reading aloud.
// EPUB and text books are ready at once. The pages of a PDF are analysed when they are needed, and otherwise one by one
// in the background. Each page is stored when it is done, so this happens once for each book.
// After a change of the rules in layout.js it happens once more, so blocks can move: `findAgain` finds a saved place in them.
import { finish, isReferences, LAYOUT, layOut, referencesIn, WINDOW } from "./layout.js";
import { learnType, openPdf } from "./pdf.js";
import { blockText, splitSentences } from "./sentences.js";
import { getPage, getProgress, putFacts, putPage } from "./store.js";

const KEPT = 60; // pages in memory

// Returns what is stored of the book, { sections, outline, labels, assets, references }, with:
//   ready(section)             a promise: `sections[section].blocks` can be used after it
//   draw(page, canvas, width)  for PDFs
//   close()
// `onChange(section)` is called when something in a section turns out not to be read aloud after all.
export function openContents(book, stored, file, onChange) {
  if (book.kind !== "pdf") return { ...stored, ready: async () => {}, close() {} };

  const { sections } = stored;
  const isScan = !stored.facts;
  const contents = { ...stored, assets: {}, references: stored.outline?.some(({ title }) => isReferences(title)) ?? false, ready, draw, close };
  const pdf = openPdf(file);
  let isClosed = false;

  const unreadable = new Set();
  const raw = remember(4 * WINDOW + 8, async (n) => {
    try {
      return await (await pdf).read(n);
    } catch (error) {
      if (isClosed) throw error;
      console.warn(`The text of page ${n + 1} cannot be read.`, error); // one bad page does not spoil the book
      unreadable.add(n);
      return { ...sections[n], pieces: [] };
    }
  });
  const facts = isScan || stored.facts.layout === LAYOUT ? Promise.resolve(stored.facts) : learnAgain();
  facts.catch(() => {}); // whoever needs them hears of it

  async function learnAgain() {
    const found = (await learnType((await pdf).read, sections.length)) ?? stored.facts;
    if (!isClosed) await putFacts(book.id, found).catch(() => {});
    return found;
  }

  const laidOut = remember(8, async (n) => {
    if (n < 0 || n >= sections.length) return null;
    const from = Math.max(0, n - WINDOW);
    const to = Math.min(sections.length - 1, n + WINDOW);
    const around = await Promise.all(Array.from({ length: to - from + 1 }, (_, i) => raw(from + i)));
    return layOut(around, n - from, n, await facts);
  });
  const loaded = remember(KEPT, load, (n) => delete sections[n].blocks);

  // The page as it was stored, or analysed now. Asked for twice at a time, it is made once: the reference marks are put on that one.
  const finding = new Map();
  function find(n) {
    if (!finding.has(n)) finding.set(n, analyse(n).finally(() => finding.delete(n)));
    return finding.get(n);
  }

  async function analyse(n) {
    if (isScan) return { blocks: [], columns: [], headings: [] };
    const known = await getPage(book.id, n).catch(() => null);
    if (known?.layout === LAYOUT) return unpack(known);
    const page = finish(await laidOut(n - 1), await laidOut(n), await laidOut(n + 1), await facts);
    await keep(n, page);
    return page;
  }

  // Without room to store it, the page is analysed again next time.
  async function keep(n, page, progress) {
    if (!isClosed && !unreadable.has(n)) await putPage(book.id, n, { ...pack(page), layout: LAYOUT }, progress && { ...progress, layout: LAYOUT }).catch(() => {});
  }

  async function load(n) {
    try {
      const { blocks, columns } = await find(n);
      Object.assign(sections[n], { blocks, columns });
    } catch (error) {
      sections[n].blocks = [];
      if (!isClosed) console.warn(`Page ${n + 1} cannot be read.`, error);
    }
  }

  async function ready(n) {
    await loaded(n);
    if (n + 1 < sections.length) loaded(n + 1); // reading aloud does not have to wait for it
  }

  async function draw(page, canvas, width) {
    await (await pdf).draw(page, canvas, width);
  }

  // Goes through all pages, in order, to have them ready and to find the reference list, which can run over many pages.
  async function walk() {
    const known = await getProgress(book.id);
    let { next, open, references } = known?.layout === LAYOUT ? known : { next: 0, open: null, references: false };
    contents.references ||= references;
    for (; next < sections.length && !isClosed; next++) {
      const start = performance.now();
      const page = await find(next);
      const list = referencesIn(page.headings, open, page.blocks.length);
      const isNew = list.from < list.to && !contents.references;
      open = list.open;
      for (const blocks of [page.blocks, sections[next].blocks ?? []]) blocks.slice(list.from, list.to).forEach((block) => (block.skip ??= "references"));
      contents.references ||= isNew;
      await keep(next, page, { next: next + 1, open, references: contents.references });
      if (list.from < list.to && !isClosed) onChange(next);
      await new Promise((resolve) => setTimeout(resolve, 5 + 2 * (performance.now() - start))); // most of the time stays free
    }
  }
  if (!isScan) walk().catch((error) => isClosed || console.warn("The pages cannot be prepared.", error));

  function close() {
    isClosed = true;
    pdf.then((opened) => opened.close(), () => {});
  }

  return contents;
}

// ---------- Saved places ----------

const SNIPPET = 120; // characters

// The first words at a place, to show and to find it again by.
export function snippetAt({ sections }, { section, block, offset }) {
  const found = sections[section].blocks?.[block];
  if (!found) return "";
  const text = blockText(found).slice(offset).trim();
  return (text.length > SNIPPET ? `${text.slice(0, SNIPPET).replace(/\s+\S*$/, "")} …` : text) || found.label || "Picture";
}

// Where a saved place is now. If its text is not there any more, it is looked for on the same page and on the ones beside it:
// first word for word, then the sentence with the most words in common. Without either it is the start of the page.
export async function findAgain(contents, place, snippet) {
  const { sections } = contents;
  if (!sections[place.section]) return { section: 0, block: 0, offset: 0 };
  if (!snippet) return place;
  await contents.ready(place.section);
  if (snippetAt(contents, place) === snippet) return place;
  const wanted = snippet.replace(/ …$/, "");
  const words = longWords(wanted);
  let best = { score: 0.6 };
  for (const section of [place.section, place.section - 1, place.section + 1]) {
    if (!sections[section]) continue;
    await contents.ready(section);
    for (const [block, found] of (sections[section].blocks ?? []).entries()) {
      const text = blockText(found) || found.label || "";
      const at = text.indexOf(wanted);
      const nearness = section === place.section ? 0.1 / (1 + Math.abs(block - place.block)) : 0;
      for (const { offset, text: sentence } of text ? splitSentences(text) : []) {
        const isInside = at >= offset && at < offset + sentence.length;
        const own = new Set(longWords(text.slice(offset, offset + wanted.length)));
        const score = (at === offset ? 3 : isInside ? 2 : words.length > 1 ? words.filter((word) => own.has(word)).length / words.length : 0) + nearness;
        if (score >= best.score) best = { score, place: { section, block, offset: blockText(found) ? offset : 0 } };
      }
    }
  }
  return best.place ?? { section: place.section, block: 0, offset: 0 };
}

const longWords = (text) => text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];

// Remembers the results of `make` for the last `limit` numbers asked for.
function remember(limit, make, forget) {
  const kept = new Map();
  return (n) => {
    const result = kept.get(n) ?? make(n);
    kept.delete(n);
    kept.set(n, result);
    if (kept.size > limit) {
      const [oldest] = kept.keys();
      kept.delete(oldest);
      forget?.(oldest);
    }
    return result;
  };
}

// Places take most of the room, so they are stored as plain numbers.
const PLACE = ["start", "end", "page", "x", "y", "w", "h"];
const withPlaces = (page, change) => ({ ...page, blocks: page.blocks.map((block) => (block.places ? { ...block, places: change(block.places) } : block)) });
const pack = (page) => withPlaces(page, (places) => Float32Array.from(places.flatMap((place) => PLACE.map((name) => place[name]))));
const unpack = (page) =>
  withPlaces(page, (numbers) => Array.from({ length: numbers.length / PLACE.length }, (_, i) => Object.fromEntries(PLACE.map((name, k) => [name, numbers[i * PLACE.length + k]]))));
