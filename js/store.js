// Everything kept on this device, in IndexedDB.
//   books       { id, title, author, kind, name, size, cover, scan, categories, view, place, snippet, percent, added, opened }
//   files       the original file of each book, by book id
//   contents    { sections, outline, assets, references }, or for a PDF { sections, outline, labels, facts }, by book id
//   pages       the analysed pages of PDFs, by [book id, page], and how far that has come, by [book id, "progress"],
//               each with the number of the rules in layout.js that made it
//   bookmarks   { id, book, place, percent, snippet, chapter, added }
//   categories  { id, name }
//   settings    by name

const NAME = "book-app";
const STORES = ["books", "files", "contents", "pages", "bookmarks", "categories", "settings"];
const OUTDATED = "This window still has an older version of the app. Reload it to go on.";
let opening = null;
let onOutdated = () => {};

// `action` is called when a newer version of the app, in another window, needs the database for itself. Nothing can be
// read or stored here from then on.
export const watchOutdated = (action) => void (onOutdated = action);

function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("books", { keyPath: "id" });
      db.createObjectStore("files");
      db.createObjectStore("contents");
      db.createObjectStore("pages");
      db.createObjectStore("bookmarks", { keyPath: "id" }).createIndex("book", "book");
      db.createObjectStore("categories", { keyPath: "id" });
      db.createObjectStore("settings");
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        opening = Promise.reject(new Error(OUTDATED, { cause: "plain" }));
        opening.catch(() => {});
        onOutdated();
      };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error.name === "VersionError" ? new Error(OUTDATED, { cause: "plain" }) : request.error);
  });
  return opening;
}

// Runs `work` in one transaction. It succeeds only when everything is safely stored; otherwise nothing is.
async function transact(stores, mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    let result;
    transaction.oncomplete = () => resolve(result?.result ?? undefined);
    transaction.onabort = () => reject(isFull(transaction.error) ? new Error("There is not enough free space on this device.", { cause: "plain" }) : transaction.error);
    try {
      result = work(...[stores].flat().map((name) => transaction.objectStore(name)));
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

const isFull = (error) => error?.name === "QuotaExceededError";
const read = (store, work) => transact(store, "readonly", work);
const write = (stores, work) => transact(stores, "readwrite", work);

// ---------- Books ----------

export const allBooks = () => read("books", (books) => books.getAll());
export const getBook = (id) => read("books", (books) => books.get(id));
export const getFile = (id) => read("files", (files) => files.get(id));
export const getContents = (id) => read("contents", (contents) => contents.get(id));

export async function addBook(book, file, contents) {
  await write(["books", "files", "contents"], (books, files, all) => {
    books.add(book);
    files.add(file, book.id);
    all.add(contents, book.id);
  });
  askToKeep();
}

// Asks the browser to keep the books when the device runs out of space. It decides by itself, and can change its mind,
// for example after the app is installed, so it is asked again until it promises.
export async function askToKeep() {
  try {
    if (!(await navigator.storage.persisted()) && (await read("books", (books) => books.count()))) await navigator.storage.persist();
  } catch {
    // The settings say that there is no promise.
  }
}

// Changes some fields of a book. A book removed in the meantime stays removed.
export const updateBook = (id, changes) =>
  write("books", (books) => {
    books.get(id).onsuccess = ({ target }) => target.result && books.put({ ...target.result, ...changes });
  });

// What a PDF's pages say about its type, found again after a change of layout.js.
export const putFacts = (id, facts) =>
  write("contents", (contents) => {
    contents.get(id).onsuccess = ({ target }) => target.result && contents.put({ ...target.result, facts }, id);
  });

export const removeBook = (id) =>
  write(["books", "files", "contents", "pages", "bookmarks"], (books, files, contents, pages, bookmarks) => {
    books.delete(id);
    files.delete(id);
    contents.delete(id);
    pages.delete(IDBKeyRange.bound([id], [id, []])); // everything with a key that starts with this id
    eachOf(bookmarks.index("book").openCursor(id), (cursor) => cursor.delete());
  });

function eachOf(request, action) {
  request.onsuccess = () => {
    if (!request.result) return;
    action(request.result);
    request.result.continue();
  };
}

// ---------- Pages of PDFs ----------

export const getPage = (id, page) => read("pages", (pages) => pages.get([id, page]));
export const getProgress = (id) => getPage(id, "progress");
// Of a book that was removed in the meantime, perhaps in another window, nothing is stored.
export const putPage = (id, page, analysed, progress) =>
  write(["books", "pages"], (books, pages) => {
    books.getKey(id).onsuccess = ({ target }) => {
      if (target.result === undefined) return;
      pages.put(analysed, [id, page]);
      if (progress) pages.put(progress, [id, "progress"]);
    };
  });

// ---------- Bookmarks ----------

export const allBookmarks = () => read("bookmarks", (bookmarks) => bookmarks.getAll());
export const bookmarksOf = (book) => read("bookmarks", (bookmarks) => bookmarks.index("book").getAll(book));
export const addBookmark = (bookmark) => write("bookmarks", (bookmarks) => void bookmarks.add({ id: crypto.randomUUID(), added: Date.now(), ...bookmark }));
export const removeBookmark = (id) => write("bookmarks", (bookmarks) => void bookmarks.delete(id));

// ---------- Categories ----------

export const allCategories = async () => (await read("categories", (categories) => categories.getAll())).sort((a, b) => a.name.localeCompare(b.name));

// Returns the category with this name, made now if there is none.
export async function addCategory(name) {
  const existing = (await allCategories()).find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  const category = { id: crypto.randomUUID(), name };
  await write("categories", (categories) => void categories.add(category));
  return category;
}

export const renameCategory = (id, name) => write("categories", (categories) => void categories.put({ id, name }));

export const removeCategory = (id) =>
  write(["categories", "books"], (categories, books) => {
    categories.delete(id);
    eachOf(books.openCursor(), (cursor) => {
      const book = cursor.value;
      if (book.categories.includes(id)) cursor.update({ ...book, categories: book.categories.filter((c) => c !== id) });
    });
  });

// ---------- Settings and the whole library ----------

export const getSetting = (name) => read("settings", (settings) => settings.get(name));
export const setSetting = (name, value) => write("settings", (settings) => void settings.put(value, name));

// Replaces everything at once. `library`: { books, files, contents, bookmarks, categories, settings }, files and contents by book id.
export async function replaceLibrary(library) {
  await write(STORES, (books, files, contents, pages, bookmarks, categories, settings) => {
    for (const store of [books, files, contents, pages, bookmarks, categories]) store.clear();
    for (const book of library.books) {
      books.add(book);
      files.add(library.files.get(book.id), book.id);
      contents.add(library.contents.get(book.id), book.id);
    }
    library.bookmarks.forEach((bookmark) => bookmarks.add(bookmark));
    library.categories.forEach((category) => categories.add(category));
    Object.entries(library.settings).forEach(([name, value]) => settings.put(value, name));
  });
  askToKeep();
}

// Bytes used, the app itself included, and whether the browser promised to keep them.
export async function storageInfo() {
  const { usage } = (await navigator.storage?.estimate?.()) ?? {};
  return { used: usage, kept: (await navigator.storage?.persisted?.()) ?? false };
}
