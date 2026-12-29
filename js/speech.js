// Reads a book aloud with the device's own voices (speechSynthesis).
// Works through the book sentence by sentence and tells its listener where it is.
import { blockText, hasWords, splitLong, splitSentences } from "./sentences.js";

const synth = window.speechSynthesis;
const AHEAD = 3; // sentences queued after the current one
const ONLINE_MAX = 200; // characters: Chrome cuts internet voices off after about 15 seconds
const RETRIES = 2;
const isPhone = navigator.userAgentData?.mobile ?? /Android|iPhone|iPad/i.test(navigator.userAgent);

let book = null; // { sections, references, ready(section) }, see contents.js
let listener = null; // { onSentence(sentence), onState(isPlaying), onMessage(text), onEnd() }
let playing = false;
let current = null; // the sentence being read, or to be read next
let run = 0; // goes up at every start and stop; anything late from an older run is ignored
let queue = []; // utterances, kept here because Chrome can forget one, and its events, that nothing refers to
let toQueue = null; // the sentence after the last one queued
let filling = 0; // the run that is adding to the queue, which can have to wait for a page
let lastEvent = 0; // time of the last sign of speech
let cutOff = false; // the browser or the phone ended the speech, not this app
let retries = 0;
let voiceId = "";
let speed = 1;

// ---------- What is said ----------

const BRACKET = /(?<!(?:^|[^\p{L}\p{N}])\p{L})\s*\[(\d+(?:\s*[-–—,;]\s*\d+)*)\]/gu; // [12] or [3, 5-7], but not a[12]
const PARENTHESES = /\s*\(([^()]*\b(?:1[89]|20)\d\d[a-z]?(?:, ?[a-z])*)\)/g;
const AUTHOR_YEAR = /^(?:see |e\.g\.,? |cf\. )?(?:also )?\p{Lu}[\p{L}\s.,&'’-]*? ?,? (?:1[89]|20)\d\d[a-z]?(?:, ?(?:(?:1[89]|20)\d\d)?[a-z]?)*$/u;
const NOTE_MARK = /^[\s\d,*†‡§¶]+$/;
const isPower = (raised, before) => (/^[-−+]?\d+$/.test(raised) ? /[\p{L}\d)\]]$/u : /^[-−+]?\d*[a-np-zA-Z]$/.test(raised) ? /(?<!\p{L})\p{L}$|\d$/u : /$^/).test(before); // 10², eˣ, but not 1st or 25°

const powerWords = (raised) => ({ 2: " squared", 3: " cubed" })[raised] ?? ` to the power ${raised}`;

// A formula inside a sentence of an EPUB in words, or null if it is not a plain line of signs.
function mathWords(node) {
  if (typeof node === "string") return node.replace(/[\u2061-\u2064]/g, "");
  if (!/^(?:math|m(?:row|i|n|o|text|s|space|style|padded|sub|sup))$/.test(node.name)) return null;
  const parts = node.children.map(mathWords);
  if (parts.includes(null)) return null;
  if (node.name !== "msup") return parts.filter(Boolean).join(" ");
  return /^[-−+]? ?[\da-zA-Z]+$/.test(parts[1]) ? parts[0] + powerWords(parts[1]) : null;
}

// The parts of a block's text that are not said as they are shown: [start, end, what is said there].
function changedParts(block, text, references) {
  const parts = [];
  let at = 0;
  for (const run of block.runs) {
    const before = text.slice(0, at);
    const end = at + run.text.length;
    const gap = /^[\p{L}\d(]/u.test(text.slice(end)) ? " " : "";
    // A raised number after a word, a year or a full stop is a note. After a number or a short unit (10², km²) it is a power.
    if (run.math) parts.push([at, end, ` ${mathWords(run.math) ?? "equation"} `]);
    else if (run.note || (run.sup && NOTE_MARK.test(run.text) && (run.text === "1" || /(?:\p{L}{4,}|\b(?:1[5-9]|20)\d\d|[.,;:!?”"’])\s*$/u.test(before)))) parts.push([at, end, ""]);
    else if (run.sup && isPower(run.text, before)) parts.push([at, end, powerWords(run.text) + gap]);
    else if (run.sub) parts.push([at, end, ` ${run.text}${gap}`]);
    at = end;
  }
  for (const { index } of text.matchAll(/\[equation\]/g)) parts.push([index, index + 10, "equation"]);
  for (const match of text.matchAll(BRACKET)) {
    const numbers = match[1].match(/\d+/g).map(Number);
    const isCitation = numbers.every((n, i) => n > (references ? 0 : (numbers[i - 1] ?? 0))); // [0, 1] is a range of numbers
    if (isCitation) parts.push([match.index, match.index + match[0].length, ""]);
  }
  if (references) {
    for (const match of text.matchAll(PARENTHESES)) {
      if (match[1].split(";").every((part) => AUTHOR_YEAR.test(part.trim()))) parts.push([match.index, match.index + match[0].length, ""]);
    }
  }
  return parts;
}

// The sentences of a section as they are read: [{ section, block, offset, text, say }].
export function spokenSentences({ sections, references }, section) {
  return sections[section].blocks.flatMap((block, b) => {
    if (block.skip) return [];
    if (block.type === "math" || block.kind === "equation") return [{ section, block: b, offset: 0, text: "", say: "Equation." }];
    const text = blockText(block);
    if (!text) return [];
    const parts = changedParts(block, text, references);
    return splitSentences(text)
      .map((sentence) => ({ section, block: b, ...sentence, say: sayWith(sentence, parts) }))
      .filter(({ say }) => hasWords(say));
  });
}

function sayWith({ offset, text }, parts) {
  let say = "";
  let at = 0;
  for (const [start, end, words] of parts.toSorted((a, b) => a[0] - b[0])) {
    if (end <= offset + at || start >= offset + text.length) continue;
    say += text.slice(at, Math.max(at, start - offset)) + words;
    at = end - offset;
  }
  return (say + text.slice(at)).replace(/\s+/g, " ").trim();
}

// ---------- Walking through the book ----------

let lists = new Map(); // sentences by section

async function sentencesOf(section) {
  const from = book;
  if (!lists.has(section)) {
    await from.ready(section);
    if (from !== book) return []; // closed in the meantime
    if (lists.size > 5) lists.clear();
    lists.set(section, spokenSentences(book, section));
  }
  return lists.get(section);
}

async function firstFrom(section) {
  for (let s = section; s < book.sections.length; s++) {
    const [first] = await sentencesOf(s);
    if (first) return first;
  }
  return null;
}

async function lastUpTo(section) {
  for (let s = section; s >= 0; s--) {
    const last = (await sentencesOf(s)).at(-1);
    if (last) return last;
  }
  return null;
}

async function after(sentence) {
  const list = await sentencesOf(sentence.section);
  return list.find((s) => isLater(s, sentence)) ?? firstFrom(sentence.section + 1);
}

async function before(sentence) {
  const list = await sentencesOf(sentence.section);
  return list.findLast((s) => isLater(sentence, s)) ?? lastUpTo(sentence.section - 1);
}

const isLater = (a, b) => a.block > b.block || (a.block === b.block && a.offset > b.offset);

// The sentence to read at a place: the one there, else the next.
async function sentenceAt(place) {
  const { block, offset } = place;
  const isThere = (s) => s.block === block && s.offset <= offset && offset < s.offset + Math.max(1, s.text.length);
  return (await sentencesOf(place.section)).findLast(isThere) ?? after(place);
}

// Something in a section turned out not to be read aloud, or a reference list was found.
export function forget() {
  lists.clear();
}

// ---------- Controls ----------

export function openBook(newBook, newListener) {
  closeBook();
  book = newBook;
  listener = newListener;
  current = null;
  lists.clear();
}

export function closeBook() {
  pause();
  halt(); // also what is still on its way
  listener = null;
}

export const isPlaying = () => playing;

export async function play(place) {
  if (!synth) return listener.onMessage("This browser cannot read aloud.");
  halt();
  const mine = run;
  const sentence = await sentenceAt(place);
  if (mine !== run) return;
  retries = 0;
  if (sentence) return start(sentence);
  pause();
  listener?.onMessage("There is nothing more to read aloud from here.");
}

export function pause(message = "") {
  if (!playing) return;
  halt();
  playing = false;
  letSleep();
  listener.onState(false);
  if (message) listener.onMessage(message);
}

// Moves one sentence on (1) or back (-1) from a place, reading or not. Returns the new sentence, or null at either end.
export async function step(place, by) {
  const mine = run;
  const here = await sentenceAt(place);
  const next = here ? await (by > 0 ? after(here) : before(here)) : by < 0 ? await lastUpTo(book.sections.length - 1) : null;
  if (mine !== run) return null;
  if (next && playing) {
    retries = 0;
    start(next);
  }
  return next;
}

export function setSpeed(newSpeed) {
  speed = newSpeed;
  if (playing && queue.length) start(current);
}

export function setVoice(id) {
  voiceId = id;
  if (playing && queue.length) start(current);
}

// ---------- Voices ----------

const isEnglish = (voice) => /^en([-_]|$)/i.test(voice.lang); // some phones write en_US

// English voices first. The list can be empty at first; `onVoices` tells when it changes.
export function listVoices() {
  const chosen = chosenVoice();
  return (synth?.getVoices() ?? [])
    .toSorted((a, b) => isEnglish(b) - isEnglish(a) || (isEnglish(a) ? 0 : a.lang.localeCompare(b.lang)) || b.localService - a.localService)
    .map((v) => ({ id: v.voiceURI, name: v.name, language: v.lang.replace("_", "-"), isEnglish: isEnglish(v), isOnline: !v.localService, isChosen: v === chosen }));
}

export const onVoices = (action) => synth?.addEventListener("voiceschanged", action);

// The one that was picked, if this device has it. Otherwise the device's own choice, if it is English.
function chosenVoice() {
  const voices = synth?.getVoices() ?? [];
  const english = voices.filter(isEnglish);
  return voices.find((v) => v.voiceURI === voiceId) ?? english.find((v) => v.default) ?? english.find((v) => v.localService && /US/.test(v.lang)) ?? english[0];
}

// ---------- Speaking ----------

function start(sentence) {
  halt();
  playing = true;
  current = toQueue = sentence;
  cutOff = false;
  fillQueue();
  keepAwake();
  listener.onState(true);
  listener.onSentence(current);
}

// A phone's own pause() is unreliable, so speech is always cancelled, and the sentence started again later.
function halt() {
  run++;
  queue = [];
  lastEvent = Date.now();
  synth?.cancel();
}

async function fillQueue() {
  if (filling === run) return;
  const mine = (filling = run);
  while (toQueue && new Set(queue.map((u) => u.sentence)).size <= AHEAD) {
    speak(toQueue);
    const next = await after(toQueue);
    if (mine !== run) return;
    toQueue = next;
  }
  filling = 0;
  if (!queue.length) finish();
}

function speak(sentence) {
  const thisRun = run;
  const voice = chosenVoice();
  const pieces = splitLong(sentence.say, voice && !voice.localService ? ONLINE_MAX : undefined);
  pieces.forEach(({ text }, i) => {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.sentence = sentence;
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang.replace("_", "-") ?? "en-US";
    utterance.rate = speed;
    const on = (name, action) => utterance.addEventListener(name, (event) => thisRun === run && action(event));
    let startedAt = 0;
    on("start", () => {
      startedAt = lastEvent = Date.now();
      if (current === sentence) return;
      current = sentence;
      listener.onSentence(sentence);
    });
    on("boundary", () => (lastEvent = Date.now()));
    on("end", () => {
      // Out of sight, a phone may "finish" sentences that it never spoke. Do not run on through the book.
      if (document.hidden && (!startedAt || Date.now() - startedAt < secondsFor(text) * 100)) return void (cutOff = true);
      if (cutOff) return;
      lastEvent = Date.now();
      retries = 0;
      queue.shift();
      fillQueue();
    });
    on("error", ({ error }) => {
      if (error === "interrupted" || error === "canceled") cutOff = true; // see `watch` and `comeBack`
      else pause(ERRORS[error] ?? "The voice stopped working. Press Play to try again, or pick another voice.");
    });
    queue.push(utterance);
    synth.speak(utterance);
  });
}

const ERRORS = {
  "not-allowed": "Press Play to go on reading.", // the browser wants a tap first
  network: "This voice needs the internet. Connect, or pick another voice.",
};

function finish() {
  halt();
  playing = false;
  letSleep();
  listener.onState(false);
  listener.onEnd();
}

// ---------- When speech stops by itself ----------

const secondsFor = (text) => text.length / (10 * speed); // on the slow side

// Speech went quiet for much longer than the rest of the sentence needs, or was cut off while in sight.
function watch() {
  if (!playing || document.hidden || !queue.length) return; // without a queue it is waiting for a page
  const isQuiet = Date.now() - lastEvent > (8 + 2 * secondsFor(queue[0].text)) * 1000;
  if (!cutOff && !isQuiet) return;
  if (retries >= RETRIES) return pause("The voice keeps stopping. Press Play to try again, or pick another voice.");
  retries++;
  start(current);
}

// A phone stops speaking when it is locked. A computer goes on in the background, so there it restarts only if it stopped.
function comeBack() {
  if (document.hidden || !playing || !queue.length) return;
  lastEvent = Date.now();
  keepAwake();
  if (!isPhone && !cutOff && (synth.speaking || synth.pending)) return;
  retries = 0;
  start(current);
}

setInterval(watch, 1000);
document.addEventListener("visibilitychange", comeBack);
addEventListener("pagehide", () => pause()); // Chrome would go on speaking after the page is gone

// ---------- Keeping the screen on while reading ----------

let lock = null; // a promise of the lock; the browser drops it whenever the page is hidden

function keepAwake() {
  if (lock || document.hidden || !navigator.wakeLock) return;
  const mine = (lock = navigator.wakeLock.request("screen"));
  const forget = () => {
    if (lock === mine) lock = null;
  };
  mine.then((sentinel) => sentinel.addEventListener("release", forget), forget);
}

function letSleep() {
  lock?.then((sentinel) => sentinel.release(), () => {});
  lock = null;
}
