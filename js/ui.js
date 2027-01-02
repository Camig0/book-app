// The screens. This file, index.html and app.css are the only ones that know what the app looks like.
import * as store from "./store.js";
import * as speech from "./speech.js";
import { cleanUp } from "./cleanup.js";
import { blockText, percentAt, splitSentences } from "./sentences.js";
import { createPageView, trackScroll } from "./pages.js";
import { findAgain, openContents, snippetAt } from "./contents.js";
import { importFile } from "./import.js";
import { readBackup, restoreBackup, saveBackup } from "./backup.js";
import { canInstall, install, isInstalled, keepOffline, watchInstall } from "./install.js";

const $ = (id) => document.getElementById(id);

// ---------- Small helpers ----------

function make(tag, properties = {}, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

const count = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const megabytes = (bytes) => (bytes < 1e6 ? "less than 1 MB" : `${Math.round(bytes / 1e6)} MB`);

function dateText(time) {
  const date = new Date(time);
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return date.toLocaleString("en-US", { month: "short", day: "numeric", year, hour: "numeric", minute: "2-digit" });
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 4000);
}

// What to tell the reader about an error. One with cause "plain" is already in plain words.
function explain(error) {
  if (error?.cause === "plain") return error.message;
  console.error(error);
  return "Something went wrong. Nothing was changed.";
}

// Makes a handler that shows its errors.
const safely = (action) => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    toast(explain(error));
  }
};

function ask(question, yes) {
  $("ask-text").textContent = question;
  $("ask-yes").textContent = yes;
  $("ask-dialog").returnValue = "";
  $("ask-dialog").showModal();
  $("ask-yes").onclick = () => $("ask-dialog").close("yes");
  return new Promise((resolve) => {
    $("ask-dialog").addEventListener("close", () => resolve($("ask-dialog").returnValue === "yes"), { once: true });
  });
}

for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", ({ target }) => {
    if (target === dialog || target.closest("button.close")) dialog.close();
  });
}

// ---------- Moving between screens ----------

function go(address) {
  history.pushState({ inApp: true }, "", address);
  move();
}

function goBack() {
  if (history.state?.inApp) return history.back();
  history.replaceState(null, "", "#/");
  move();
}

const move = safely(showScreen);

let visits = 0; // goes up at every move; a screen that is still being prepared by then is not shown

async function showScreen() {
  const visit = ++visits;
  const [, screen, id] = location.hash.split("/");
  document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
  await closeReader();
  if (screen === "book" && (await openReader(id, visit))) return;
  if (visit !== visits) return;
  if (screen === "settings") await showSettings();
  else await showLibrary();
}

function reveal(screen, title) {
  $("not-started")?.remove();
  for (const main of document.querySelectorAll("main.screen")) main.hidden = main.id !== screen;
  document.title = title;
}

addEventListener("popstate", move);
document.querySelectorAll(".go-back").forEach((button) => (button.onclick = goBack));

// ---------- Library ----------

let filter = "all"; // "all", "none" or a category's id
let coverUrls = [];
let libraryScroll = 0;

async function showLibrary() {
  await drawLibrary();
  reveal("library", "Book App");
  scrollTo(0, libraryScroll);
}

async function drawLibrary() {
  const [books, categories] = await Promise.all([store.allBooks(), store.allCategories()]);
  if (!["all", "none"].includes(filter) && !categories.some((c) => c.id === filter)) filter = "all";
  const isShown = (book, by) => by === "all" || (by === "none" ? !book.categories.length : book.categories.includes(by));

  const choices = [["all", "All"], ...categories.map((c) => [c.id, c.name]), ["none", "Uncategorised"]];
  $("filter").hidden = !categories.length;
  $("filter").replaceChildren(
    ...choices.map(([id, name]) => {
      const button = make("button", { onclick: () => ((filter = id), drawLibrary()) }, `${name} (${books.filter((b) => isShown(b, id)).length})`);
      button.setAttribute("aria-pressed", filter === id);
      return button;
    }),
  );

  const shown = books.filter((book) => isShown(book, filter)).sort((a, b) => (b.opened ?? b.added) - (a.opened ?? a.added));
  coverUrls.forEach((url) => URL.revokeObjectURL(url));
  coverUrls = [];
  $("books").replaceChildren(...shown.map((book) => bookItem(book, categories)));
  $("no-books").hidden = shown.length > 0;
  $("no-books").textContent = books.length
    ? "No books here yet. To put a book in a category, open its menu."
    : "No books yet. Press Add books and pick EPUB, PDF or plain text files from this device. They are copied into the app and stay on this device.";
}

function bookItem(book, categories) {
  const names = categories.filter((c) => book.categories.includes(c.id)).map((c) => c.name);
  const details = [{ epub: "EPUB", pdf: "PDF", txt: "Text" }[book.kind], book.scan && "scan", `${book.percent}%`, ...names].filter(Boolean).join(" · ");
  const more = make("button", { className: "icon", onclick: () => editBook(book.id) }, icon("i-more"));
  more.setAttribute("aria-label", `Menu for ${book.title}`);
  return make(
    "li",
    {},
    make(
      "button",
      { className: "book", onclick: () => ((libraryScroll = scrollY), go(`#/book/${book.id}`)) },
      coverOf(book),
      make(
        "span",
        { className: "about" },
        make("strong", {}, book.title),
        book.author && make("span", {}, book.author),
        make("small", {}, details),
        make("small", {}, book.opened ? `Opened ${dateText(book.opened)}` : `Added ${dateText(book.added)}`),
      ),
    ),
    more,
  );
}

function coverOf(book) {
  if (!book.cover) {
    const cover = make("span", { className: "cover" }, book.title);
    cover.ariaHidden = "true";
    return cover;
  }
  const url = URL.createObjectURL(book.cover);
  coverUrls.push(url);
  return make("img", { className: "cover", src: url, alt: "" });
}

function icon(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.append(document.createElementNS(svg.namespaceURI, "use"));
  svg.firstChild.setAttribute("href", `#${id}`);
  return svg;
}

$("open-settings").onclick = () => go("#/settings");
$("add").onclick = () => $("picker").click();
$("picker").onchange = async () => {
  const files = [...$("picker").files];
  $("picker").value = "";
  await addBooks(files);
};
$("hide-added").onclick = () => ($("adding").hidden = true);

async function addBooks(files) {
  if (!files.length) return;
  $("adding").hidden = false;
  $("added").replaceChildren();
  $("add").disabled = true;
  $("hide-added").hidden = true;
  for (const [i, file] of files.entries()) {
    $("adding-now").textContent = `Adding ${files.length > 1 ? `${i + 1} of ${files.length}: ` : ""}${file.name} …`;
    await new Promise((done) => setTimeout(done, 30)); // lets the line above appear first
    let result;
    try {
      const { book, isNew } = await importFile(file);
      result = !isNew ? `“${book.title}” is already in your library.` : book.scan ? `Added “${book.title}”. It is a scan, so it can be read here but not read aloud.` : `Added “${book.title}”.`;
    } catch (error) {
      result = `${file.name}: ${error?.cause === "plain" ? error.message : "This file could not be read. It may be damaged."}`;
      if (error?.cause !== "plain") console.error(error);
    }
    $("added").append(make("li", {}, result));
    if (!$("library").hidden) await drawLibrary();
  }
  $("adding-now").textContent = "";
  $("add").disabled = false;
  $("hide-added").hidden = false;
}

// ---------- A book's own menu ----------

const editBook = safely(async (id) => {
  const book = await store.getBook(id);
  const form = $("book-form");
  form.title.value = book.title;
  form.author.value = book.author;
  $("book-new-category").value = "";
  const drawCategories = async (ticked) =>
    $("book-categories").replaceChildren(
      ...(await store.allCategories()).map((c) => make("label", { className: "tick" }, make("input", { type: "checkbox", value: c.id, checked: ticked.includes(c.id) }), c.name)),
    );
  const ticked = () => [...$("book-categories").querySelectorAll(":checked")].map((box) => box.value);
  await drawCategories(book.categories);

  $("book-add-category").onclick = safely(async () => {
    const name = $("book-new-category").value.trim();
    if (!name) return $("book-new-category").focus();
    const category = await store.addCategory(name);
    await drawCategories([...ticked(), category.id]);
    $("book-new-category").value = "";
  });
  form.onsubmit = safely(async (event) => {
    event.preventDefault();
    await store.updateBook(id, { title: form.title.value.trim() || book.title, author: form.author.value.trim(), categories: ticked() });
    $("book-dialog").close();
    await drawLibrary();
  });
  $("remove-book").onclick = safely(async () => {
    if (!(await ask(`Remove “${book.title}”? Its bookmarks and your place in it are removed too.`, "Remove"))) return;
    await store.removeBook(id);
    $("book-dialog").close();
    await drawLibrary();
  });
  $("book-dialog").showModal();
});

$("book-new-category").onkeydown = (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault(); // Enter here makes the category; it does not save the form
  $("book-add-category").click();
};

// ---------- Settings ----------

async function showSettings() {
  await drawCategories();
  $("backup-status").textContent = "";
  drawInstall();
  reveal("settings", "Settings - Book App");
  scrollTo(0, 0);
  await drawStorage();
}

async function drawCategories() {
  const [categories, books] = await Promise.all([store.allCategories(), store.allBooks()]);
  $("categories").replaceChildren(
    ...categories.map(({ id, name }) => {
      const input = make("input", { value: name, maxLength: 60, ariaLabel: `Name of category ${name}` });
      const rename = safely(async () => {
        const newName = input.value.trim();
        if (!newName || newName === name) return void (input.value = name);
        if (categories.some((c) => c.id !== id && c.name.toLowerCase() === newName.toLowerCase())) {
          input.value = name;
          return toast(`There is already a category “${newName}”.`);
        }
        await store.renameCategory(id, newName);
        toast(`Renamed to “${newName}”.`);
        await drawCategories();
      });
      const remove = safely(async () => {
        const used = books.filter((book) => book.categories.includes(id)).length;
        if (!(await ask(`Delete the category “${name}”? ${used === 0 ? "No books are in it." : used === 1 ? "The book in it stays in your library." : `The ${used} books in it stay in your library.`}`, "Delete"))) return;
        await store.removeCategory(id);
        await drawCategories();
      });
      const form = make("form", { className: "row", onsubmit: (event) => (event.preventDefault(), rename()) }, input, make("button", {}, "Rename"), make("button", { type: "button", className: "danger", onclick: remove }, "Delete"));
      return make("li", {}, form);
    }),
  );
}

$("new-category").onsubmit = safely(async (event) => {
  event.preventDefault();
  const input = event.target.elements.name;
  const name = input.value.trim();
  if (!name) return;
  await store.addCategory(name);
  input.value = "";
  await drawCategories();
});

async function drawStorage() {
  const { used, kept } = await store.storageInfo();
  $("storage").textContent =
    `${used === undefined ? "" : `Used on this device: ${megabytes(used)}, the app included. `}` +
    (kept ? "The browser has promised to keep your books." : "The browser may delete your books if this device runs out of space. Installing the app makes that less likely. Keep a backup.");
}

$("save-backup").onclick = safely(async () => {
  $("backup-status").textContent = "Making the backup…";
  const { name, file } = await saveBackup();
  const url = URL.createObjectURL(file);
  make("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 600000); // a large file takes a while to save
  $("backup-status").textContent = `Saved as ${name} (${megabytes(file.size)}), with your downloads.`;
});

$("load-backup").onclick = () => $("backup-picker").click();
$("backup-picker").onchange = async () => {
  const [file] = $("backup-picker").files;
  $("backup-picker").value = "";
  const say = (text) => ($("backup-status").textContent = text);
  if (!file) return;
  try {
    say("Checking the backup…");
    const library = await readBackup(file, (n, all) => say(`Checking the backup, book ${n} of ${all}…`));
    const numbers = (books, bookmarks, categories) => `${count(books.length, "book")}, ${count(bookmarks.length, "bookmark")} and ${count(categories.length, "category", "categories")}`;
    const now = [await store.allBooks(), await store.allBookmarks(), await store.allCategories()];
    const inBackup = numbers(library.books, library.bookmarks, library.categories);
    if (now.some((list) => list.length) && !(await ask(`Replace your library? On this device now: ${numbers(...now)}. In the backup: ${inBackup}. What is on this device now will be gone.`, "Replace"))) {
      return say("Nothing was changed.");
    }
    await restoreBackup(library);
    await loadSettings();
    await drawCategories();
    await drawStorage();
    say(`Loaded ${inBackup}.`);
  } catch (error) {
    say(explain(error));
  }
};

// ---------- Installing and updating ----------

function drawInstall() {
  const offer = canInstall() && !isInstalled();
  $("install").hidden = !offer;
  $("install-here").hidden = !offer;
  $("install-status").textContent = isInstalled()
    ? "Installed on this device."
    : offer
      ? "Install the app to open it like any other, also without a connection."
      : "To install the app, open Chrome’s menu and choose “Install app” or “Add to Home screen”.";
}

for (const id of ["install", "install-here"]) $(id).onclick = safely(async () => (await install(), drawInstall()));
watchInstall((isOffered) => {
  drawInstall();
  if (!isOffered) store.askToKeep(); // a browser gives an installed app what it refused before
});
keepOffline((switchNow) => {
  $("update").hidden = false;
  $("update-now").onclick = async () => {
    await closeReader();
    switchNow();
  };
}).catch(() => {}); // without it the app works, but only with a connection

store.watchOutdated(() => {
  speech.pause();
  $("update").hidden = false;
  $("update").querySelector("span").textContent = "The app was updated in another window. Reload it here to go on.";
  $("update-now").textContent = "Reload";
  $("update-now").onclick = () => location.reload();
});

// ---------- Reader ----------

const START = { section: 0, block: 0, offset: 0 };
const REST = 10000; // ms that following rests after a scroll by hand

let reader = null; // the open book: { book, contents, view, place, percent, last, restUntil }

async function openReader(id, visit) {
  const [book, stored, file] = await Promise.all([store.getBook(id), store.getContents(id), store.getFile(id)]);
  if (!book) return false;
  await store.updateBook(id, { opened: Date.now() }).catch(() => {}); // a full disk is no reason not to read
  if (visit !== visits) return true;
  const contents = openContents(book, stored, file, speech.forget);
  const slow = setTimeout(() => toast("Preparing the book…"), 700); // after an update of the app its pages are analysed again
  const place = await findAgain(contents, book.place ?? START, book.snippet);
  clearTimeout(slow);
  if (visit !== visits) return contents.close(), true;
  reader = { book, contents, place, percent: book.percent, last: null, restUntil: 0 };
  $("reader-title").textContent = book.title;
  $("speech-message").textContent = "";
  $("scan-note").hidden = !book.scan;
  $("switch-view").hidden = book.kind !== "pdf" || book.scan;
  $("go-to-page").elements.page.inputMode = contents.labels?.some((label) => /\D/.test(label)) ? "text" : "numeric";
  for (const name of ["play", "previous-sentence", "next-sentence"]) $(name).disabled = book.scan;
  speech.openBook(contents, { onSentence, onState: drawPlay, onMessage: (text) => ($("speech-message").textContent = text), onEnd });
  drawPlay(false);
  reveal("reader", `${book.title} - Book App`);

  textView.open(contents);
  if (book.kind === "pdf") reader.pages = createPageView($("pages"), { contents, onHand, onError: (error) => toast(explain(error)) });
  await showView(book.kind === "pdf" && (book.view !== "text" || book.scan) ? "page" : "text", place);
  if (visit === visits) drawWhere();
  return true;
}

async function closeReader() {
  if (!reader) return;
  const closing = reader;
  await savePlaceNow();
  if (reader !== closing) return; // two moves at the same moment: the other one closed it
  speech.closeBook();
  reader.pages?.close();
  reader.contents.close();
  textView.close();
  reader = null;
}

const viewNow = () => (reader.view === "page" ? reader.pages : textView);

async function showView(view, place) {
  reader.view = view;
  $("text").hidden = view !== "text";
  $("pages").hidden = view !== "page";
  $("page-tools").hidden = view !== "page";
  $("switch-view").textContent = view === "page" ? "Text" : "Page";
  $("switch-view").ariaLabel = view === "page" ? "Show as text" : "Show the original page";
  viewNow().scroller.focus({ preventScroll: true });
  await viewNow().show(place);
  if (reader?.last) viewNow().highlight(reader.last, false);
}

$("switch-view").onclick = safely(async () => {
  const view = reader.view === "page" ? "text" : "page";
  const place = await here();
  if (!place) return;
  await showView(view, place);
  await store.updateBook(reader.book.id, { view });
});

// ---------- The place in the book ----------

let saveTimer = null;

function setPlace({ section, block, offset }, isEnd = false) {
  reader.place = { section, block, offset };
  reader.percent = isEnd ? 100 : percentAt(reader.contents.sections, reader.place);
  drawWhere();
}

async function savePlaceNow() {
  clearTimeout(saveTimer);
  if (saveTimer) readPlaceByEye();
  if (!reader) return;
  const { book, contents, place, percent } = reader;
  await store.updateBook(book.id, { place, percent, snippet: snippetAt(contents, place) }).catch((error) => toast(explain(error)));
}

function readPlaceByEye() {
  saveTimer = null;
  if (reader && !speech.isPlaying()) setPlace(viewNow().firstVisible(), viewNow().atEnd());
}

// The reader scrolled by hand, in either view.
function onHand() {
  if (!reader) return;
  reader.restUntil = Date.now() + REST;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await viewNow().ready();
    readPlaceByEye();
    savePlaceNow();
  }, 300);
  if (reader.view === "page") drawPageNumber();
}

document.addEventListener("visibilitychange", () => document.hidden && savePlaceNow());
addEventListener("pagehide", () => savePlaceNow());

// Where Play and Add bookmark start: the last sentence read if it is in sight, else the first one in sight.
// Null if the book was closed in the meantime.
async function here() {
  if (speech.isPlaying()) return reader.last ?? reader.place;
  await viewNow().ready();
  if (!reader) return null;
  return reader.last && viewNow().isVisible(reader.last) ? reader.last : saveTimer ? viewNow().firstVisible() : reader.place;
}

const goTo = safely(async (place) => {
  reader.last = null;
  reader.restUntil = 0;
  viewNow().highlight(null);
  if (speech.isPlaying()) return speech.play(place);
  await viewNow().show(place);
  setPlace(place, viewNow().atEnd());
  await savePlaceNow();
});

const goToSection = (section) => {
  if (section >= 0 && section < reader.contents.sections.length) goTo({ section, block: 0, offset: 0 });
};

// A page of a PDF by the number that is printed on it, if the file tells it.
function pageName(section) {
  const label = reader.contents.labels?.[section];
  return label ? `Page ${label}` : `PDF page ${section + 1}`;
}

// The entry of a contents list that a section belongs to: the first that starts in it, or the last before it.
const entryAt = (entries, section) => entries?.find((entry) => entry.section === section) ?? entries?.findLast((entry) => entry.section < section);

function chapterAt(section) {
  const { outline, sections } = reader.contents;
  if (reader.book.kind !== "pdf") return sections[section].title;
  return [pageName(section), entryAt(outline, section)?.title].filter(Boolean).join(" · ");
}

function drawWhere() {
  $("reader-where").textContent = `${reader.percent}% · ${chapterAt(reader.place.section)}`;
  $("previous-section").disabled = reader.place.section === 0;
  $("next-section").disabled = reader.place.section === reader.contents.sections.length - 1;
  if (reader.view === "page") drawPageNumber();
}

$("previous-section").onclick = () => goToSection(textView.section - 1);
$("next-section").onclick = () => goToSection(textView.section + 1);

// ---------- Text view ----------

const textView = {
  scroller: $("text"),
  section: -1,
  blocks: [], // of the section shown
  elements: [], // one for each block
  urls: new Map(), // pictures by asset

  open(contents) {
    this.contents = contents;
    this.section = -1;
  },

  close() {
    this.highlight(null);
    this.urls.forEach((url) => URL.revokeObjectURL(url));
    this.urls.clear();
    $("article").replaceChildren();
    this.section = -1;
  },

  ready() {
    return this.contents.ready(Math.max(0, this.section));
  },

  // Scrolls to a place, at the top of the screen.
  async show(place) {
    await this.contents.ready(place.section);
    this.draw(place.section);
    await Promise.all([...$("article").querySelectorAll("img")].map((img) => img.decode().catch(() => {})));
    if (this.section !== place.section) return;
    const top = place.block || place.offset ? this.boxOf(place).top - $("text").getBoundingClientRect().top + $("text").scrollTop - 12 : 0;
    scrollText(0, top, "instant");
  },

  draw(section) {
    if (section === this.section) return;
    this.section = section;
    this.blocks = this.contents.sections[section].blocks ?? [];
    this.elements = this.blocks.map((block) => blockElement(block, this));
    const nodes = [];
    for (const [i, element] of this.elements.entries()) {
      if (this.blocks[i].type !== "li") nodes.push(element);
      else if (this.blocks[i - 1]?.type === "li") nodes.at(-1).append(element);
      else nodes.push(make("ul", {}, element));
    }
    if (!nodes.length) nodes.push(make("p", { className: "aside" }, "There is no text on this page. Press Page to see it."));
    $("article").replaceChildren(...nodes);
  },

  // The characters of a sentence, or of the first letter at a place, as they lie on the screen.
  range({ block, offset, text = " " }) {
    const range = document.createRange();
    const walker = document.createTreeWalker(this.elements[block], NodeFilter.SHOW_TEXT);
    let at = 0;
    let started = false;
    while (walker.nextNode()) {
      const { length } = walker.currentNode;
      if (!started && offset < at + length) {
        range.setStart(walker.currentNode, offset - at);
        started = true;
      }
      if (started && offset + text.length <= at + length) {
        range.setEnd(walker.currentNode, offset + text.length - at);
        return range;
      }
      at += length;
    }
    range.selectNode(this.elements[block]);
    return range;
  },

  boxOf(place) {
    const block = this.blocks[place.block];
    const element = this.elements[place.block] ?? $("article");
    return block && blockText(block) ? this.range(place).getBoundingClientRect() : element.getBoundingClientRect();
  },

  highlight(sentence, follow) {
    const isShown = sentence && (follow || sentence.section === this.section);
    if (isShown) this.draw(sentence.section);
    const element = isShown && this.elements[sentence.block];
    $("article").querySelector(".current")?.classList.remove("current");
    if (window.Highlight && element && sentence.text) CSS.highlights.set("sentence", new Highlight(this.range(sentence)));
    else {
      window.Highlight && CSS.highlights.delete("sentence");
      if (element) element.classList.add("current");
    }
    if (!isShown || !follow) return;
    const { top, height } = $("text").getBoundingClientRect();
    const box = this.boxOf(sentence);
    const start = box.top - top;
    if (start >= 0 && (box.bottom - top < height * 0.8 || start < height * 0.35)) return;
    scrollText(0, $("text").scrollTop + start - height * 0.2, "smooth");
  },

  isVisible(sentence) {
    if (sentence.section !== this.section) return false;
    const { top, bottom } = $("text").getBoundingClientRect();
    const box = this.boxOf(sentence);
    return box.bottom > top && box.top < bottom;
  },

  // The first sentence that starts in sight, or the one that fills the screen.
  firstVisible() {
    const { top, bottom } = $("text").getBoundingClientRect();
    let fallback = null;
    for (const [block, element] of this.elements.entries()) {
      const box = element.getBoundingClientRect();
      if (box.bottom <= top) continue;
      if (box.top >= bottom) break;
      const text = blockText(this.blocks[block]);
      for (const { offset } of text ? splitSentences(text) : [START]) {
        const place = { section: this.section, block, offset };
        const start = this.boxOf(place).top;
        if (start >= bottom) break;
        if (start >= top - 2 && !this.blocks[block].skip) return place;
        fallback ??= place;
        if (start < top) fallback = place;
      }
    }
    return fallback ?? { ...START, section: Math.max(0, this.section) };
  },

  atEnd() {
    const { scrollTop, clientHeight, scrollHeight } = $("text");
    return this.section === this.contents.sections.length - 1 && scrollTop + clientHeight >= scrollHeight - 4;
  },
};

const scrollText = trackScroll($("text"), onHand);

function blockElement(block, view) {
  const fill = (tag, runs) => make(tag, {}, ...runs.map(runNode));
  let element;
  if (block.type === "hr") element = make("hr");
  else if (block.type === "img") element = pictureElement(block, view);
  else if (block.type === "math") element = make("div", { className: "wide", tabIndex: 0 }, mathElement(block.math));
  else if (block.type === "onpage") {
    element = make("button", { className: "onpage", onclick: () => showOnPage(block) }, `${block.label}: see it on the page`);
  } else if (block.type === "table") {
    const cell = ({ runs, header, colSpan, rowSpan }) => Object.assign(fill(header ? "th" : "td", runs), { colSpan: colSpan ?? 1, rowSpan: rowSpan ?? 1 });
    element = make("div", { className: "wide", tabIndex: 0 }, make("table", {}, ...block.rows.map((row) => make("tr", {}, ...row.map(cell)))));
  } else element = fill(block.type === "quote" ? "blockquote" : block.type, block.runs);
  if (block.type === "li" && /^\d+\. /.test(blockText(block))) element.classList.add("numbered"); // it has its own number
  if (block.skip) element.classList.add("aside");
  return element;
}

function runNode({ text, b, i, sup, sub, math }) {
  let node = math ? mathElement(math) : document.createTextNode(text);
  for (const [isOn, tag] of [[sup, "sup"], [sub, "sub"], [i, "em"], [b, "strong"]]) if (isOn) node = make(tag, {}, node);
  return node;
}

function mathElement({ name, attributes = {}, children }) {
  const element = document.createElementNS("http://www.w3.org/1998/Math/MathML", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children.map((child) => (typeof child === "string" ? child : mathElement(child))));
  return element;
}

function pictureElement({ asset, alt }, view) {
  if (!view.urls.has(asset)) view.urls.set(asset, URL.createObjectURL(view.contents.assets[asset]));
  const src = view.urls.get(asset);
  const button = make("button", { className: "picture-button", onclick: () => enlarge(src, alt) }, make("img", { src, alt }));
  button.ariaLabel = alt ? `${alt}. Enlarge` : "Enlarge picture";
  return button;
}

function enlarge(src, alt) {
  Object.assign($("picture"), { src, alt });
  $("picture-dialog").showModal();
}

const showOnPage = safely(async ({ page, rect }) => {
  await showView("page", { section: page, block: 0, offset: 0 });
  reader.pages.showSpot(page, rect);
  onHand();
});

// ---------- Page view: its buttons ----------

function drawPageNumber() {
  const input = $("go-to-page").elements.page;
  const page = reader.pages.pageNow();
  if (document.activeElement !== input) input.value = reader.contents.labels?.[page] || page + 1;
  $("fit").textContent = reader.pages.fitNow() === "column" ? "Width" : "Column";
  $("fit").ariaLabel = reader.pages.fitNow() === "column" ? "Fit page width" : "Fit column";
}

$("previous-page").onclick = () => goToSection(reader.pages.pageNow() - 1);
$("next-page").onclick = () => goToSection(reader.pages.pageNow() + 1);
$("go-to-page").onsubmit = (event) => {
  event.preventDefault();
  const input = event.target.elements.page;
  const { labels, sections } = reader.contents;
  const wanted = input.value.trim();
  const page = labels ? labels.findIndex((label) => label.toLowerCase() === wanted.toLowerCase()) : /^\d+$/.test(wanted) ? Number(wanted) - 1 : -1;
  input.blur();
  if (sections[page]) goToSection(page);
  else toast(labels ? `This book has no page “${wanted}”.` : `Type a page from 1 to ${sections.length}.`);
  drawPageNumber();
};
$("zoom-in").onclick = () => (reader.pages.zoom(1.25), drawPageNumber());
$("zoom-out").onclick = () => (reader.pages.zoom(0.8), drawPageNumber());
$("fit").onclick = safely(async () => {
  await reader.pages.ready();
  reader?.pages.fit(reader.pages.fitNow() === "column" ? "width" : "column", reader.last && reader.pages.isVisible(reader.last) ? reader.last : null);
  drawPageNumber();
});

// ---------- Reading aloud ----------

function onSentence(sentence) {
  reader.last = sentence;
  setPlace(sentence);
  savePlaceNow();
  viewNow().highlight(sentence, Date.now() > reader.restUntil);
}

function onEnd() {
  setPlace(reader.last, true);
  savePlaceNow();
  $("speech-message").textContent = "That was the end of the book.";
}

function drawPlay(isPlaying) {
  if (isPlaying) $("speech-message").textContent = "";
  $("play").querySelector("use").setAttribute("href", isPlaying ? "#i-pause" : "#i-play");
  $("play").querySelector("span").textContent = isPlaying ? "Pause" : "Play";
}

$("play").onclick = safely(async () => {
  if (speech.isPlaying()) return speech.pause();
  $("speech-message").textContent = "";
  const place = await here();
  if (!place) return;
  reader.restUntil = 0;
  await speech.play(place);
});

for (const [id, by] of [["previous-sentence", -1], ["next-sentence", 1]]) {
  $(id).onclick = safely(async () => {
    const from = await here();
    if (!from) return;
    reader.restUntil = 0;
    const sentence = await speech.step(from, by);
    if (reader && sentence && !speech.isPlaying()) onSentence(sentence);
  });
}

// ---------- Voice and speed ----------

async function loadSettings() {
  const [voice, speed] = await Promise.all([store.getSetting("voice"), store.getSetting("speed")]);
  speech.setVoice(voice ?? "");
  speech.setSpeed(speed ?? 1);
  $("speed").value = speed ?? 1;
  drawSpeed();
  drawVoices();
}

function drawSpeed() {
  const text = `${Number($("speed").value).toFixed(2)}x`;
  $("speed-value").textContent = text;
  $("open-voice").textContent = text;
  $("open-voice").ariaLabel = `Voice and speed, now ${text}`;
}

function drawVoices() {
  const voices = speech.listVoices();
  const option = (v) => new Option(`${v.name} (${v.language})${v.isOnline ? ", needs the internet" : ""}`, v.id, false, v.isChosen);
  const group = (label, list) => list.length > 0 && make("optgroup", { label }, ...list.map(option));
  $("voice").replaceChildren(...[group("English", voices.filter((v) => v.isEnglish)), group("Other languages", voices.filter((v) => !v.isEnglish))].filter(Boolean));
  $("voice").disabled = !voices.length;
  $("voice-note").textContent = !voices.length
    ? "This browser lists no voices. Play will try its default voice, which may not work."
    : voices.find((v) => v.isChosen)?.isOnline
      ? "This voice sends the text of the book over the internet to the company that makes it."
      : "";
}

speech.onVoices(drawVoices);
$("open-voice").onclick = () => $("voice-dialog").showModal();
$("voice").onchange = safely(async () => {
  speech.setVoice($("voice").value);
  drawVoices();
  await store.setSetting("voice", $("voice").value);
});
$("speed").oninput = drawSpeed;
$("speed").onchange = safely(async () => {
  speech.setSpeed(Number($("speed").value));
  await store.setSetting("speed", Number($("speed").value));
});

// ---------- Contents and bookmarks ----------

function showList(name) {
  $("contents-list").hidden = name !== "contents";
  $("bookmark-list").hidden = name !== "bookmarks";
  $("show-contents").setAttribute("aria-pressed", name === "contents");
  $("show-bookmarks").setAttribute("aria-pressed", name === "bookmarks");
}

$("show-contents").onclick = () => showList("contents");
$("show-bookmarks").onclick = () => showList("bookmarks");
$("open-contents").onclick = safely(async () => {
  const { outline, sections } = reader.contents;
  const entries = outline ?? sections.map(({ title }, section) => ({ title: title ?? pageName(section), section, level: 0 }));
  const current = entryAt(entries, reader.place.section);
  $("contents-list").replaceChildren(
    ...entries.map((entry) => {
      const button = make("button", { onclick: () => ($("contents-dialog").close(), goToSection(entry.section)) }, make("span", {}, entry.title), outline && make("small", {}, reader.contents.labels?.[entry.section] || String(entry.section + 1)));
      button.style.setProperty("--level", Math.min(4, entry.level));
      if (entry === current) button.setAttribute("aria-current", "true");
      return make("li", {}, button);
    }),
  );
  await drawBookmarks();
  showList("contents");
  $("contents-dialog").showModal();
  $("contents-list").querySelector("[aria-current]")?.scrollIntoView({ block: "center" });
});

async function drawBookmarks() {
  const inOrder = (a, b) => a.place.section - b.place.section || a.place.block - b.place.block || a.place.offset - b.place.offset;
  const bookmarks = (await store.bookmarksOf(reader.book.id)).sort(inOrder);
  $("bookmark-list").replaceChildren(
    ...bookmarks.map((bookmark) => {
      const jump = safely(async () => {
        $("contents-dialog").close();
        const place = await findAgain(reader.contents, bookmark.place, bookmark.snippet);
        if (reader) await goTo(place);
      });
      const remove = safely(async () => {
        if (!(await ask("Remove this bookmark?", "Remove"))) return;
        await store.removeBookmark(bookmark.id);
        await drawBookmarks();
      });
      return make(
        "li",
        {},
        make("button", { onclick: jump }, make("span", {}, bookmark.snippet), make("small", {}, `${bookmark.chapter} · ${bookmark.percent}%`)),
        make("button", { className: "danger", onclick: remove }, "Remove"),
      );
    }),
  );
  if (!bookmarks.length) $("bookmark-list").append(make("li", { className: "none" }, "No bookmarks yet. Use the bookmark button at the top while reading."));
}

$("add-bookmark").onclick = safely(async () => {
  const from = await here();
  if (!from) return;
  const { section, block, offset } = from;
  const place = { section, block, offset };
  const isSame = (b) => b.place.section === section && b.place.block === block && b.place.offset === offset;
  if ((await store.bookmarksOf(reader.book.id)).some(isSame)) return toast("There is already a bookmark here.");
  await store.addBookmark({ book: reader.book.id, place, percent: percentAt(reader.contents.sections, place), snippet: snippetAt(reader.contents, place), chapter: chapterAt(section) });
  toast("Bookmark added.");
});

// ---------- Start ----------

history.scrollRestoration = "manual";
try {
  await loadSettings();
  await showScreen();
  store.askToKeep();
  cleanUp().catch(() => {}); // tried again next time
} catch (error) {
  console.error(error);
  $("not-started")?.remove();
  document.body.prepend(make("p", { className: "notice" }, error?.cause === "plain" ? error.message : "The app could not open its storage. Private windows and blocked site data can cause this."));
}
