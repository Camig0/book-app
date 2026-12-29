// The whole library in one file: a line with the format version and the length of the JSON, the JSON,
// then the original files one after the other. Contents are not saved; they are read from the files again.
import { bookId, readBook } from "./import.js";
import { allBookmarks, allBooks, allCategories, getFile, getSetting, replaceLibrary } from "./store.js";

const FORMAT = 1;
const SETTINGS = ["voice", "speed"];
const MAX_JSON = 100e6;

const plain = (message) => new Error(message, { cause: "plain" });

export async function saveBackup() {
  const [books, bookmarks, categories] = await Promise.all([allBooks(), allBookmarks(), allCategories()]);
  const settings = {};
  for (const name of SETTINGS) settings[name] = await getSetting(name);
  const files = await Promise.all(books.map((book) => getFile(book.id)));
  const list = books.map(({ cover, scan, ...book }, i) => ({ ...book, size: files[i].size }));
  const json = new Blob([JSON.stringify({ books: list, bookmarks, categories, settings })]);
  const now = new Date();
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  return {
    name: `book-app-backup-${date}.bookapp`,
    file: new Blob([`BOOKAPP ${FORMAT} ${json.size}\n`, json, ...files], { type: "application/octet-stream" }),
  };
}

// Reads and checks a whole backup without touching the library.
// Returns a library for `restoreBackup`; its lengths can be shown first.
export async function readBackup(file, progress) {
  const header = (await slice(file, 0, 40)).match(/^BOOKAPP (\d{1,6}) (\d{1,12})\n/);
  if (!header) throw plain("This file is not a Book App backup.");
  if (Number(header[1]) !== FORMAT) throw plain("This backup was made by a newer version of the app. Update the app first.");
  const damaged = plain("This backup is damaged or not complete. Nothing was changed.");
  const jsonSize = Number(header[2]);
  let at = header[0].length + jsonSize;
  if (at > file.size || jsonSize > MAX_JSON) throw damaged;
  let data;
  try {
    data = JSON.parse(await slice(file, header[0].length, at));
  } catch {
    throw damaged;
  }

  const listed = list(data?.books);
  const categories = unique(list(data?.categories).filter((c) => isId(c.id) && text(c.name)).map((c) => ({ id: c.id, name: text(c.name) })));
  const library = { books: [], files: new Map(), contents: new Map(), bookmarks: [], categories, settings: readSettings(data?.settings) };
  if (listed.some(({ size }) => !Number.isSafeInteger(size) || size < 1) || at + listed.reduce((sum, b) => sum + b.size, 0) !== file.size) throw damaged;

  for (const saved of listed) {
    progress?.(library.books.length + 1, listed.length);
    let bytes;
    try {
      bytes = new Uint8Array(await file.slice(at, (at += saved.size)).arrayBuffer());
    } catch {
      throw plain("The backup file could not be read. Nothing was changed.");
    }
    const id = await bookId(bytes);
    if (id !== saved.id || library.files.has(id)) throw damaged;
    const name = text(saved.name) || "book";
    library.files.set(id, new Blob([bytes]));
    const { contents, ...found } = await readBook(bytes, library.files.get(id), name);
    library.books.push({
      id,
      name,
      ...found,
      title: text(saved.title) || found.title,
      author: text(saved.author),
      categories: list(saved.categories).filter((c) => categories.some(({ id }) => id === c)),
      ...(["page", "text"].includes(saved.view) && { view: saved.view }),
      place: readPlace(saved.place, contents),
      snippet: text(saved.snippet),
      percent: number(saved.percent, 100),
      added: number(saved.added) || Date.now(),
      opened: number(saved.opened) || null,
    });
    library.contents.set(id, contents);
  }

  library.bookmarks = unique(
    list(data.bookmarks)
      .filter((b) => isId(b.id) && library.contents.has(b.book))
      .map((b) => ({
        id: b.id,
        book: b.book,
        place: readPlace(b.place, library.contents.get(b.book)),
        percent: number(b.percent, 100),
        snippet: text(b.snippet),
        chapter: text(b.chapter),
        added: number(b.added),
      }))
      .filter((b) => b.place),
  );
  return library;
}

export const restoreBackup = replaceLibrary;

// ---------- A backup can come from anywhere, so nothing in it is taken as it is ----------

const slice = (file, from, to) => file.slice(from, to).text();
const list = (value) => (Array.isArray(value) ? value.filter((v) => v !== null && v !== undefined) : []);
const text = (value) => (typeof value === "string" ? value.slice(0, 1000).trim() : "");
const number = (value, max = Infinity) => (Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0);
const isId = (value) => typeof value === "string" && /^[\w-]{1,64}$/.test(value);
const unique = (items) => [...new Map(items.map((item) => [item.id, item])).values()];

function readPlace(place, { sections }) {
  const { section, block, offset } = place ?? {};
  const isPlace = [section, block, offset].every((n) => Number.isSafeInteger(n) && n >= 0) && (section === 0 || section < sections.length);
  const blocks = sections[section]?.blocks; // a PDF has none yet
  return isPlace && block < (blocks ? Math.max(1, blocks.length) : 10000) ? { section, block, offset } : null;
}

function readSettings(saved) {
  const settings = {};
  if (text(saved?.voice)) settings.voice = text(saved.voice);
  if (saved?.speed >= 0.75 && saved.speed <= 2) settings.speed = saved.speed;
  return settings;
}
