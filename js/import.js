// Turns a file into a book: picks the parser, then prepares what it returns for the reader.
import { addBook, getBook } from "./store.js";
import { blockText } from "./sentences.js";
import { isReferences, referencesIn } from "./layout.js";
import { parseEpub } from "./epub.js";
import { parsePdf } from "./pdf.js";
import { parseText } from "./text.js";

const HUGE = 300; // blocks in one section
const COVER = 400; // pixels wide

// Adds one picked file to the library. Returns { book, isNew }.
export async function importFile(file) {
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new Error("This file could not be opened.", { cause: "plain" });
  }
  const id = await bookId(bytes);
  const existing = await getBook(id);
  if (existing) return { book: existing, isNew: false };

  const copy = new Blob([bytes]); // the picked file itself can stop being readable later
  const { contents, ...found } = await readBook(bytes, copy, file.name);
  const book = { id, name: file.name, ...found, categories: [], place: null, percent: 0, added: Date.now(), opened: null };
  await addBook(book, copy, contents);
  return { book, isNew: true };
}

// The same file always gives the same id, so it cannot be added twice.
export async function bookId(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The part of a book that comes from its file alone, so that a backup can be read again in the same way.
// The file is given twice: as bytes, and as the Blob that is stored.
export async function readBook(bytes, file, name) {
  const kind = kindOf(bytes, name);
  const parsed = kind === "pdf" ? await parsePdf(file) : kind === "epub" ? parseEpub(bytes) : parseText(bytes);
  let { sections } = parsed;
  let references; // of a PDF they are found later
  if (kind !== "pdf") {
    sections = sections.filter((section) => section.blocks.length).flatMap((section) => splitHuge(section));
    for (const section of sections) {
      section.title ||= titleOf(section);
      // Progress goes by characters. A picture counts as a short section.
      section.size = section.blocks.reduce((sum, block) => sum + blockText(block).length, 0) || 500;
    }
    references = markReferences(sections);
  }
  if (!sections.length) throw new Error("This book has no text or pictures in it.", { cause: "plain" });

  const clean = (text) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return {
    kind,
    title: clean(parsed.title) || clean(name.replace(/\.\w+$/, "").replace(/_/g, " ")) || "Untitled",
    author: clean(parsed.author),
    size: file.size,
    cover: parsed.cover ? await makeCover(parsed.cover) : null,
    scan: kind === "pdf" && !parsed.facts,
    contents: { sections, outline: parsed.outline ?? null, ...(kind === "pdf" ? { labels: parsed.labels?.some(Boolean) ? parsed.labels : null, facts: parsed.facts } : { assets: parsed.assets ?? {}, references }) },
  };
}

// Marks the reference lists, which are not read aloud. Returns whether there is one.
function markReferences(sections) {
  let open = null;
  let isFound = false;
  for (const { blocks } of sections) {
    const headings = blocks.flatMap((block, at) => (/^h\d$/.test(block.type) ? [{ at, style: block.type, size: -Number(block.type[1]), isReferences: isReferences(blockText(block)) }] : []));
    const list = referencesIn(headings, open, blocks.length);
    blocks.slice(list.from, list.to).forEach((block) => (block.skip ??= "references"));
    isFound ||= list.from < list.to;
    open = list.open;
  }
  return isFound;
}

function kindOf(bytes, name) {
  if (!bytes.length) throw new Error("This file is empty.", { cause: "plain" });
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  const ending = name.split(".").pop().toLowerCase();
  if (start.includes("%PDF-")) return "pdf";
  if (start.startsWith("PK") || ending === "epub") return "epub";
  if (ending === "pdf") throw new Error("This file is not a PDF.", { cause: "plain" });
  return "txt";
}

// Splits at the largest kind of heading that appears more than once, then at smaller ones, then anywhere.
function splitHuge(section, levels = ["h1", "h2", "h3"]) {
  const { title, blocks } = section;
  if (blocks.length <= HUGE) return [section];
  const [level, ...smaller] = levels;
  const parts = [[]];
  for (const block of blocks) {
    const part = parts.at(-1);
    const isFull = level ? block.type === level && part.some((b) => !/^h\d/.test(b.type)) : part.length >= HUGE;
    if (isFull) parts.push([block]);
    else part.push(block);
  }
  return parts.flatMap((part, i) => {
    const piece = { title: i ? "" : title, blocks: part };
    return level ? splitHuge(piece, smaller) : [piece];
  });
}

// For a section the book gives no name: its first headings, else its first words.
function titleOf({ blocks }) {
  const start = blocks.findIndex((block) => blockText(block).trim());
  if (start < 0) return "Picture";
  const isHeading = (block) => /^h\d/.test(block?.type);
  let end = start + 1;
  if (isHeading(blocks[start])) while (isHeading(blocks[end])) end++;
  const text = blocks.slice(start, end).map(blockText).join(" ").replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 60).replace(/\s\S*$/, "")}…` : text;
}

// A small picture from the book's own cover, which is a Blob or a canvas.
async function makeCover(source) {
  try {
    const image = await createImageBitmap(source);
    const scale = Math.min(1, COVER / image.width, (2 * COVER) / image.height);
    const canvas = new OffscreenCanvas(Math.ceil(image.width * scale), Math.ceil(image.height * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  } catch {
    return null; // the screen draws one with the title
  }
}
