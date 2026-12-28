// Voice test page. Two ways to read the same text aloud:
// A. Device voice: the browser's speechSynthesis.
// B. Kokoro: a voice model in kokoro-worker.js, played through one <audio> element.

const $ = (id) => document.getElementById(id);
const audio = $("audio");
const synth = window.speechSynthesis;

const MODEL_FILES = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/";
const BUILDS = {
  webgpu: { device: "webgpu", dtype: "fp32", file: "model.onnx", mb: 326, name: "WebGPU (graphics chip)" },
  small: { device: "wasm", dtype: "q8", file: "model_quantized.onnx", mb: 92, name: "WASM (processor), small" },
  full: { device: "wasm", dtype: "fp32", file: "model.onnx", mb: 326, name: "WASM (processor), full" },
};
const MAX_AHEAD = 600; // seconds of voice to keep ready

// ---------- Splitting the text ----------

const MIN = 120; // shorter Kokoro parts give under 5 s of audio, which Chrome treats as a mere sound effect
const MAX = 350; // Kokoro silently cuts off text past 510 tokens
const DEVICE_MAX = 1000; // phones refuse very long utterances
const TITLES = "\\b(?:Mr|Mrs|Ms|Dr|St|Prof|Rev|Capt|Col)";
const ENDS_WITH_TITLE = new RegExp(`${TITLES}\\.\\s*$`);
const LOWER_CASE_START = /^["'“‘(\[]*\p{Ll}/u;
// Where a long piece may be cut, best first: end of sentence, ; or :, comma, space.
const CUTS = [new RegExp(`(?<!${TITLES})[.!?…]["'”’)\\]]* (?!["'“‘(\\[]*\\p{Ll})`, "gu"), /[;:]["'”’)\]]* /g, /,["'”’)\]]* /g, / /g];

export function splitSentences(text) {
  const sentences = [];
  for (const block of text.split(/\n\s*\n/)) {
    const paragraph = block.replace(/\s+/g, " ").trim();
    if (!paragraph) continue;
    const pieces = Intl.Segmenter
      ? Array.from(new Intl.Segmenter("en", { granularity: "sentence" }).segment(paragraph), (s) => s.segment)
      : paragraph.match(/.*?[.!?…]["'”’)\]]*(?: |$)|.+$/g);
    let sentence = "";
    pieces.forEach((piece, i) => {
      sentence += piece;
      // Not a real end: "Mr." or a small letter next, as in: “Bother!” and
      const next = pieces[i + 1];
      if (next && (ENDS_WITH_TITLE.test(sentence) || LOWER_CASE_START.test(next))) return;
      sentences.push(sentence.trim());
      sentence = "";
    });
  }
  return sentences;
}

function splitLong(text, max) {
  const parts = [];
  while (text.length > max) {
    const end = Math.min(max, text.length - MIN);
    const beginning = text.slice(0, end + 10);
    let cut = 0;
    for (const pattern of CUTS) {
      for (const match of beginning.matchAll(pattern)) {
        const at = match.index + match[0].length;
        if (at >= MIN && at <= end) cut = at;
      }
      if (cut) break;
    }
    if (!cut) cut = /[\uDC00-\uDFFF]/.test(text[end]) ? end - 1 : end; // no space at all; never cut an emoji in half
    parts.push(text.slice(0, cut).trim());
    text = text.slice(cut).trim();
  }
  return [...parts, text];
}

export const deviceChunks = (text) => splitSentences(text).flatMap((s) => splitLong(s, DEVICE_MAX));

export function kokoroChunks(text) {
  const chunks = [];
  let current = "";
  for (const sentence of splitSentences(text)) {
    if (current.length >= MIN) {
      chunks.push(current);
      current = "";
    }
    const parts = splitLong(current ? `${current} ${sentence}` : sentence, MAX);
    current = parts.pop();
    chunks.push(...parts);
  }
  if (current && current.length < MIN && chunks.length) chunks.push(...splitLong(`${chunks.pop()} ${current}`, MAX));
  else if (current) chunks.push(current);
  return chunks;
}

// ---------- Playing: shared by both voices ----------

let mode = "device";
let state = "stopped"; // stopped, playing, paused
let chunks = [];
let index = 0;
let run = 0; // goes up at every start and stop; anything late from an older run is ignored
let idleText = "Ready.";

const speed = () => Number($("speed").value);

function play() {
  if (state === "playing") return;
  message("");
  if (state === "paused") return resume();
  chunks = (mode === "device" ? deviceChunks : kokoroChunks)($("text").value);
  if (!chunks.some(hasWords)) return message("There is no text to read.");
  startFrom(0);
}

function startFrom(i, newState = "playing") {
  halt();
  index = i;
  setState(newState);
  if (mode === "kokoro") prepareFrom(i);
  if (newState === "playing") mode === "kokoro" ? playClip() : speakFrom(i);
}

function pause(why = "you") {
  if (state !== "playing") return;
  playPressedAt = 0; // a pause would spoil the measured wait for the first sound
  setState("paused", why);
  if (mode === "kokoro") {
    audio.pause();
    endWait();
  } else {
    run++; // a phone's own pause() is unreliable, so cancel and start the sentence again later
    synth?.cancel();
  }
}

function resume() {
  if (mode === "device") return startFrom(index);
  setState("playing");
  if (clipLoaded) playAudio();
  else playClip();
}

function stop(why = "you") {
  if (state === "stopped") return;
  halt();
  index = 0;
  idleText = why === "finished" ? "Finished." : "Stopped.";
  setState("stopped", why);
}

function halt() {
  run++;
  synth?.cancel();
  dropAudio();
}

function setState(newState, why = "") {
  const oldState = state;
  state = newState;
  updateRecord(oldState, why);
  if (navigator.mediaSession) {
    navigator.mediaSession.playbackState = mode === "device" || state === "stopped" ? "none" : state;
  }
  saveDoing();
  render();
}

const hasWords = (text) => /[\p{L}\p{N}]/u.test(text);

// ---------- A. Device voice ----------

let voices = [];
let utterances = []; // kept here because Chrome can forget an utterance, and its events, that nothing refers to
let deviceStarted = false;
let lastSpeech = 0; // time of the last speech event, 0 if none since Play

function listVoices() {
  const chosen = voices[$("device-voice").value]?.voiceURI;
  voices = (synth?.getVoices() ?? []).filter((v) => /^en([-_]|$)/i.test(v.lang)).sort((a, b) => b.localService - a.localService);
  $("device-voice").replaceChildren(
    ...voices.map((v, i) => new Option(`${v.name} (${v.lang.replace("_", "-")})${v.localService ? "" : ", needs internet"}`, i, false, v.voiceURI === chosen)),
  );
  if (!voices.length) $("device-voice").append(new Option("Default voice", ""));
  renderVoiceNote();
}

function renderVoiceNote() {
  const voice = voices[$("device-voice").value];
  $("device-note").textContent = !synth
    ? "This browser has no device voices."
    : !voice
      ? "This browser lists no English voices. Play will try the default voice, which may not work."
      : voice.localService
        ? ""
        : "This voice sends the text over the internet to the company that makes it.";
}

function speakFrom(start) {
  const thisRun = run;
  const voice = voices[$("device-voice").value];
  deviceStarted = false;
  lastSpeech = 0;
  // All sentences are queued now, so no page script is needed between them while the page is hidden.
  utterances = chunks.slice(start).map((text, k) => {
    const i = start + k;
    const u = new SpeechSynthesisUtterance(text);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? "en-US";
    u.rate = speed();
    const on = (event, action) => u.addEventListener(event, (e) => thisRun === run && action(e));
    on("start", () => {
      index = i;
      deviceStarted = true;
      if (hidden) hidden.starts++;
      speechSeen();
      render();
    });
    on("boundary", speechSeen);
    on("end", () => {
      speechSeen();
      if (i === chunks.length - 1) stop("finished");
    });
    on("error", (e) => {
      pause(`device voice error: ${e.error}`);
      message(`The device voice stopped with an error: ${e.error}. Press Play to try this sentence again.`);
    });
    return u;
  });
  utterances.forEach((u) => synth.speak(u));
}

function speechSeen() {
  pageActive();
  lastSpeech = Date.now();
}

// ---------- B. Kokoro: loading ----------

let kokoro = null; // the version in use: { build, worker, status: loading | ready | failed, ... }
const cachedFiles = new Set();
let gpu = { ok: false, text: "checking" };

// Asked again at each choice: just after a big download and a reload, Chrome can say "not there" for a moment.
async function findCachedFiles() {
  try {
    const cache = await caches.open("transformers-cache");
    for (const { file } of Object.values(BUILDS)) {
      if (await cache.match(MODEL_FILES + file)) cachedFiles.add(file);
    }
  } catch {} // no cache storage: everything counts as not downloaded
  render();
}

async function findGpu() {
  let adapter = null;
  try {
    adapter = await navigator.gpu?.requestAdapter();
  } catch {}
  const info = adapter?.info;
  gpu = adapter
    ? { ok: true, text: `yes (${[info?.vendor, info?.architecture].filter(Boolean).join(", ") || "maker not given"})` }
    : { ok: false, text: navigator.gpu ? "no (no usable graphics chip found)" : "no (this browser does not have it)" };
  for (const option of $("build").options) {
    const { name, mb } = BUILDS[option.value];
    option.disabled = option.value === "webgpu" && !gpu.ok;
    option.textContent = `${name}, ${mb} MB${option.disabled ? ", not available" : ""}`;
  }
  $("build-note").textContent = gpu.ok ? "" : `WebGPU: ${gpu.text}.`;
  $("build").value = gpu.ok ? "webgpu" : "small";
  render();
}

function unloadKokoro() {
  if (mode === "kokoro") stop();
  kokoro?.worker.terminate();
  kokoro = null;
}

function loadKokoro() {
  unloadKokoro();
  message("");
  const build = BUILDS[$("build").value];
  const k = {
    build,
    worker: new Worker("kokoro-worker.js", { type: "module" }),
    status: "loading",
    cached: false,
    files: {},
    startedAt: performance.now(),
    busy: false,
    parts: 0,
    madeSeconds: 0,
    timed: { audio: 0, ms: 0 }, // seconds of voice and the time it took, without parts made while the page was frozen
    timedLater: { audio: 0, ms: 0 }, // the same without the first part, which includes warming up
    firstSoundMs: 0,
    waits: 0,
    waitMs: 0,
  };
  kokoro = k;
  findCachedFiles().then(() => (k.cached = cachedFiles.has(build.file)));
  k.worker.onmessage = ({ data }) => k === kokoro && onWorker[data.type](k, data);
  k.worker.onerror = (e) => {
    e.preventDefault();
    if (k === kokoro) failKokoro(e.message || "the voice engine could not be downloaded. Check the internet connection.");
  };
  k.worker.postMessage({ type: "load", device: build.device, dtype: build.dtype });
  saveDoing();
  render();
}

function failKokoro(text) {
  kokoro.worker.terminate();
  kokoro.status = "failed";
  kokoro.error = text;
  if (mode === "kokoro") stop(`Kokoro error: ${text}`);
  message(`Kokoro stopped: ${text}`);
  saveDoing();
  render();
}

const onWorker = {
  progress(k, { status, file, loaded, total }) {
    if (status === "progress") k.files[file] = { loaded, total };
    else if (file.endsWith(k.build.file)) k.downloadMs = performance.now() - k.startedAt;
    renderLoading();
  },
  ready(k, { device, dtype, threads }) {
    k.status = "ready";
    k.used = device === "webgpu" ? `${device} ${dtype}` : `${device} ${dtype}, ${threads} ${threads === 1 ? "thread" : "threads"}`;
    k.loadMs = performance.now() - k.startedAt;
    findCachedFiles();
    saveDoing();
    render();
  },
  audio: onAudio,
  error: (k, { text }) => failKokoro(text),
};

const downloadedMB = (k) => Object.values(k.files).reduce((sum, f) => sum + f.loaded, 0) / 1e6;

// ---------- B. Kokoro: making and playing voice ----------

let clips = []; // by part: { url } for voice that is ready and not yet played
let lengths = []; // by part: seconds, for every part made with this voice
let nextToMake = 0;
let clipLoaded = false; // the audio element holds the current part
let playedBefore = 0; // seconds of audio played in parts already left
let heardYet = false; // whether this run has made its first sound
let playPressedAt = 0; // set while the wait for that first sound is being measured
let waitingSince = 0;
let waitedBefore = 0; // ms of finished waits, first waits included

const playedNow = () => playedBefore + (clipLoaded ? audio.currentTime : 0);
const waitedNow = () => waitedBefore + (waitingSince ? Date.now() - waitingSince : 0);

function prepareFrom(i) {
  lengths = [];
  nextToMake = i;
  if (state === "playing") {
    playPressedAt = performance.now();
    // A moment of silence now, while the page is on screen. If the screen is locked before the page has
    // played anything, Chrome holds the voice back until it is unlocked. The first sound can also be 3 s late.
    audio.src = silence;
    audio.play().catch(() => {});
  }
  makeMore();
}

// Asks for one part at a time, so Stop never has more than one to wait out.
function makeMore() {
  if (kokoro?.status !== "ready" || kokoro.busy || mode !== "kokoro" || state === "stopped") return;
  const ahead = clips.reduce((sum, clip, i) => sum + (clip ? lengths[i] : 0), 0);
  if (nextToMake >= chunks.length || ahead >= MAX_AHEAD) return;
  pageActive();
  kokoro.gapsBefore = longGaps;
  kokoro.busy = true;
  kokoro.worker.postMessage({ type: "speak", run, i: nextToMake, text: chunks[nextToMake], voice: $("kokoro-voice").value });
}

function onAudio(k, { run: audioRun, i, ms, pcm, rate }) {
  k.busy = false;
  const seconds = pcm.length / rate;
  const { wav, peak } = makeWav(pcm, rate);
  const current = audioRun === run;
  if (!Number.isFinite(peak) || (current && peak < 0.005 && hasWords(chunks[i]))) {
    return failKokoro("this version makes broken audio on this device. Try another version.");
  }
  k.parts++;
  k.madeSeconds += seconds;
  pageActive();
  if (longGaps === k.gapsBefore) {
    for (const total of k.parts > 1 ? [k.timed, k.timedLater] : [k.timed]) {
      total.audio += seconds;
      total.ms += ms;
    }
  }
  if (current) {
    clips[i] = { url: URL.createObjectURL(wav) };
    lengths[i] = seconds;
    nextToMake = i + 1;
    k.voiceReady = readyText();
    if (state === "playing" && !clipLoaded && i === index) playClip();
  }
  makeMore();
  render();
}

function makeWav(pcm, rate) {
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  const samples = new Int16Array(buffer, 44);
  let peak = 0; // becomes NaN if any sample is
  for (let i = 0; i < pcm.length; i++) {
    peak = Math.max(peak, Math.abs(pcm[i]));
    samples[i] = Math.max(-1, Math.min(1, pcm[i])) * 32767;
  }
  return { wav: new Blob([buffer], { type: "audio/wav" }), peak };
}

const silence = URL.createObjectURL(makeWav(new Float32Array(2400), 24000).wav);

// Plays the current part, or waits for it if it is not made yet.
function playClip() {
  const clip = clips[index];
  if (!clip) {
    if (!waitingSince) {
      waitingSince = Date.now();
      if (heardYet) kokoro.waits++;
    }
    return render();
  }
  endWait();
  audio.src = clip.url;
  clipLoaded = true;
  setRate();
  playAudio();
  render();
}

function playAudio() {
  const thisRun = run;
  audio.play().catch((error) => {
    if (thisRun !== run || error.name === "AbortError") return; // our own pause or stop
    pause(`the browser blocked the sound: ${error.name}`);
    message("The browser blocked the sound. Press Play again.");
  });
}

function setRate() {
  audio.preservesPitch = true;
  audio.defaultPlaybackRate = speed(); // loading a new part resets the rate to this
  audio.playbackRate = speed();
}

function endWait() {
  if (!waitingSince) return;
  const ms = Date.now() - waitingSince;
  waitingSince = 0;
  waitedBefore += ms;
  if (heardYet && kokoro) kokoro.waitMs += ms;
}

function leaveClip() {
  playedBefore = playedNow();
  clipLoaded = false;
  if (clips[index]) URL.revokeObjectURL(clips[index].url);
  clips[index] = null;
}

function dropAudio() {
  endWait();
  if (clipLoaded) leaveClip();
  if (audio.hasAttribute("src")) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  clips.forEach((clip) => clip && URL.revokeObjectURL(clip.url));
  clips = [];
  heardYet = false;
  playPressedAt = 0;
}

audio.onended = () => {
  if (!clipLoaded) return;
  leaveClip();
  if (index === chunks.length - 1) return stop("finished");
  index++;
  playClip();
  makeMore();
};
audio.onplaying = () => {
  if (!clipLoaded || heardYet) return;
  heardYet = true;
  if (playPressedAt) kokoro.firstSoundMs ||= performance.now() - playPressedAt; // the first is the real one: later the engine is warm
  playPressedAt = 0;
  render();
};
// A phone call or another app can pause and resume the audio without asking the page.
audio.onpause = () => {
  if (clipLoaded && audio.paused && !audio.ended) pause("paused by the phone or another app");
};
audio.onplay = () => {
  if (clipLoaded && !audio.paused && state === "paused") setState("playing");
};
audio.onerror = () => {
  if (clipLoaded) failKokoro(`the audio could not be played (${audio.error?.message || "no reason given"}).`);
};

function setUpMediaSession() {
  if (!navigator.mediaSession) return;
  const { mediaSession } = navigator;
  mediaSession.metadata = new MediaMetadata({ title: "Voice test", artist: "Kokoro" });
  mediaSession.setActionHandler("play", play);
  mediaSession.setActionHandler("pause", () => pause());
  mediaSession.setActionHandler("stop", () => stop());
}

// ---------- Hidden test: does it keep playing with the screen locked? ----------

const LONG_GAP = 5000; // ms without any page activity, which means the browser froze the page or nearly so
let lastActive = Date.now();
let longGaps = 0;
let hiddenSince = 0;
let hidden = null; // the record of one time hidden, from the moment it is both hidden and playing

// Runs every second, and whenever voice arrives.
function pageActive() {
  const now = Date.now();
  const gap = now - lastActive;
  lastActive = now;
  if (gap > LONG_GAP) longGaps++;
  if (!hidden) return;
  hidden.longestGap = Math.max(hidden.longestGap, gap);
  if (playedNow() > hidden.lastPlayed || waitingSince || state === "paused") {
    // There is sound, or a known reason for silence.
    hidden.longestSilence = Math.max(hidden.longestSilence, now - hidden.soundAt);
    hidden.soundAt = now;
    hidden.lastPlayed = playedNow();
  }
}

function startRecord() {
  pageActive();
  hidden = {
    at: Date.now(),
    voice: voiceName(),
    speed: speed(),
    longestGap: 0,
    longestSilence: 0,
    soundAt: Date.now(),
    lastPlayed: playedNow(),
    pausedAt: 0,
    pausedMs: 0,
    why: "", // why it is paused or stopped
    starts: 0,
    played: playedNow(),
    waited: waitedNow(),
    waits: kokoro?.waits,
    made: kokoro?.madeSeconds,
  };
}

function updateRecord(oldState, why) {
  if (!hidden) {
    if (document.hidden && state === "playing") startRecord(); // started from the lock screen
    return;
  }
  if (state === oldState) return;
  if (oldState === "paused") hidden.pausedMs += Date.now() - hidden.pausedAt;
  hidden.pausedAt = state === "paused" ? Date.now() : 0;
  hidden.why = why;
  if (state === "stopped") endRecord(); // written now, in case the browser kills the page later
}

function endRecord() {
  if (!hidden) return;
  pageActive();
  const h = hidden;
  hidden = null;
  const seconds = ((h.pausedAt || Date.now()) - h.at) / 1000;
  const length = state === "stopped" ? "" : ` ${whole((Date.now() - h.at) / 1000)} s`;
  const verdict = mode === "kokoro" ? kokoroVerdict : deviceVerdict;
  addToLog(`${when(h.at)}, ${h.voice}, ${h.speed.toFixed(2)}x: hidden${length}: ${verdict(h, seconds)} ${gapText(h)}`);
}

// For a known end. After a freeze the page hears of it late, so a stop is timed by the sound itself.
function knownEnd({ why }, seconds, soundSeconds) {
  if (why === "finished") return `finished the text while hidden, after ${whole(seconds)} s`;
  if (why === "you") return `${state === "paused" ? "paused" : "stopped"} by you after ${whole(seconds)} s`;
  return `stopped after about ${whole(soundSeconds)} s (${why})`;
}

function kokoroVerdict(h, seconds) {
  const moved = (playedNow() - h.played) / h.speed;
  const waited = (waitedNow() - h.waited) / 1000;
  const lost = Math.max(0, seconds - moved - waited - h.pausedMs / 1000); // silence with no known reason
  const ranDry = waited >= 0.5 && (waited > 2 || waited > seconds * 0.05); // waits are timed exactly
  const enough = Math.max(2, seconds * 0.05); // other silence is not: less than this is only rough timing
  const smallGaps = lost > enough && h.longestSilence < 3000;
  const silences = [
    ranDry && `${whole(waited)} s waiting for voice`,
    lost > enough && !smallGaps && `about ${whole(lost)} s for no known reason`,
  ].filter(Boolean);
  const details =
    (silences.length ? `, but was silent for ${silences.join(" and ")}` : "") +
    (smallGaps ? `, with about ${whole(lost)} s of small gaps` : "") +
    (h.pausedMs ? `, apart from a pause of ${whole(h.pausedMs / 1000)} s` : "");

  let verdict;
  if (h.why) verdict = knownEnd(h, seconds, seconds - lost) + (h.why === "finished" || h.why === "you" ? details : "");
  else if (seconds < 5) verdict = "too short to tell";
  else if (waitingSince && ranDry) verdict = `ran out of voice after ${whole((waitingSince - h.at) / 1000)} s`;
  else if (lost > enough && Date.now() - h.soundAt > 3000) verdict = `stopped after about ${whole(seconds - lost)} s`;
  else verdict = (silences.length ? "played" : "kept playing") + details;

  const waits = waited >= 0.5 ? `${Math.max(1, kokoro.waits - h.waits)}, ${whole(waited)} s` : "none";
  return `audio moved ${whole(moved)} s, ${verdict}. Voice made while hidden: ${whole(kokoro.madeSeconds - h.made)} s. Waits for voice: ${waits}.`;
}

function deviceVerdict(h, seconds) {
  const frozen = h.longestGap > LONG_GAP;
  const quiet = (Date.now() - lastSpeech) / 1000;
  let verdict;
  if (h.why) verdict = knownEnd(h, seconds, seconds) + (frozen ? " (the time may be wrong)" : "");
  else if (seconds < 5) verdict = "too short to tell";
  else if (frozen) verdict = "cannot tell: the browser froze the page, and the device voice normally stops at the end of the sentence when that happens, so trust your ears";
  else if (!lastSpeech) verdict = "cannot tell: no sign of speech at all";
  else if (quiet > 5) verdict = `cannot tell: last sign of speech ${whole(quiet)} s before you came back`;
  else verdict = `last sign of speech after ${whole((lastSpeech - h.at) / 1000)} s, kept playing`;
  return `${h.starts} ${h.starts === 1 ? "sentence" : "sentences"} started, ${verdict}.`;
}

const gapText = (h) =>
  h.longestGap > LONG_GAP
    ? `The browser froze or slowed the page for up to ${whole(h.longestGap / 1000)} s.`
    : `Longest page timer gap: ${(h.longestGap / 1000).toFixed(1)} s.`;

// ---------- Kept in localStorage: the hidden test log, and what the page was doing ----------

function stored(key, value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem(`voice-test-${key}`));
    localStorage.setItem(`voice-test-${key}`, JSON.stringify(value));
  } catch {} // storage blocked or full: the page works without it
  return null;
}

let log = stored("log") ?? [];

function addToLog(line) {
  log = [line, ...log].slice(0, 30);
  stored("log", log);
}

// If the browser kills the page, this record is still there at the next visit.
function saveDoing() {
  let doing = null;
  if (kokoro?.status === "loading") doing = `loading Kokoro (${kokoro.build.name})`;
  else if (state !== "stopped") doing = `${state === "paused" ? "paused" : kokoro?.busy && mode === "kokoro" ? "reading and making voice" : "reading"} with ${voiceName()}`;
  stored("doing", doing && { doing, hiddenSince, at: Date.now() });
}

function reportLastVisit() {
  const last = stored("doing");
  if (!last) return;
  const hiddenFor = last.hiddenSince ? `, hidden for about ${whole((last.at - last.hiddenSince) / 1000)} s` : "";
  addToLog(`${when(last.at)}: the browser closed the page${document.wasDiscarded ? " to free memory" : ""} while it was ${last.doing}${hiddenFor}. (Ignore this if you closed it yourself.)`);
  stored("doing", null);
}

// ---------- Showing things ----------

const whole = (n) => Math.max(0, Math.round(n));
const minutes = (s) => `${Math.floor(whole(s) / 60)}:${String(whole(s) % 60).padStart(2, "0")}`;
const when = (t) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const optionText = (id) => $(id).selectedOptions[0]?.textContent ?? "";
const voiceName = () => (mode === "kokoro" ? `Kokoro, ${optionText("kokoro-voice")}` : `device voice, ${optionText("device-voice")}`);
const message = (text) => ($("message").textContent = text);

function render() {
  const ready = mode === "device" ? Boolean(synth) : kokoro?.status === "ready";
  $("device-panel").hidden = mode !== "device";
  $("kokoro-panel").hidden = mode !== "kokoro";
  $("play").disabled = !ready || state === "playing";
  $("pause").disabled = state !== "playing";
  $("stop").disabled = state === "stopped";
  $("status").textContent = statusText(ready);
  renderLoading();
  renderResults();
}

function statusText(ready) {
  if (state === "stopped") return ready || mode === "device" ? idleText : "Start Kokoro first, then press Play.";
  const place = `${index + 1} of ${chunks.length}`;
  if (state === "playing" && waitingSince) return `Waiting for voice: ${place}`;
  if (state === "playing" && mode === "device" && !deviceStarted) return "Starting the device voice…";
  const text = chunks[index];
  return `${state === "paused" ? "Paused at" : "Reading"} ${place}: ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`;
}

function renderLoading() {
  const build = BUILDS[$("build").value];
  const loading = kokoro?.status === "loading";
  $("load").disabled = loading || kokoro?.status === "ready";
  $("load").textContent = loading
    ? "Starting Kokoro…"
    : kokoro?.status === "ready"
      ? "Kokoro is ready"
      : cachedFiles.has(build.file)
        ? "Start Kokoro (already on this device)"
        : `Download and start Kokoro (${build.mb} MB)`;
  $("threads-note").textContent = threadsText.startsWith("off") ? `Threads: ${threadsText}.` : "";
  $("loading").hidden = !loading;
  if (!loading) return;
  const done = downloadedMB(kokoro);
  const total = Math.max(done, kokoro.build.mb, Object.values(kokoro.files).reduce((sum, f) => sum + f.total, 0) / 1e6);
  if (kokoro.downloadMs) $("progress").removeAttribute("value");
  else $("progress").value = done / total;
  $("progress-text").textContent = kokoro.downloadMs
    ? "Starting the voice engine. This can take a while."
    : `${done.toFixed(1)} of ${total.toFixed(1)} MB${kokoro.cached ? ", from this device" : ""}`;
}

let deviceLines = [];
let threadsText = "checking";

async function describeDevice() {
  let hints = {};
  try {
    hints = await navigator.userAgentData.getHighEntropyValues(["model", "platformVersion", "fullVersionList"]);
  } catch {}
  const browser = hints.fullVersionList?.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) ?? hints.fullVersionList?.[0];
  deviceLines = hints.platform
    ? [`Device: ${[hints.model, `${hints.platform} ${hints.platformVersion ?? ""}`.trim()].filter(Boolean).join(", ")}`, `Browser: ${browser ? `${browser.brand} ${browser.version}` : "not given"}`]
    : [`Browser: ${navigator.userAgent}`];
  deviceLines.push(`Processor cores: ${navigator.hardwareConcurrency ?? "not given"}. Memory: ${navigator.deviceMemory ? `about ${navigator.deviceMemory} GB` : "not given"}`);
  render();
}

function kokoroLines() {
  const k = kokoro;
  if (!k) return ["Not started."];
  const lines = [`Version: ${k.build.name}${k.used ? `, running as ${k.used}` : ""}`];
  if (k.status === "failed") lines.push(`Stopped: ${k.error}`);
  if (k.downloadMs) lines.push(k.cached ? "Download: already on this device" : `Download: ${downloadedMB(k).toFixed(1)} MB in ${(k.downloadMs / 1000).toFixed(1)} s, plus about 3 MB for the engine`);
  if (k.loadMs) lines.push(`Load time: ${(k.loadMs / 1000).toFixed(1)} s${k.cached ? "" : ", download included"}`);
  if (k.firstSoundMs) lines.push(`Wait before first sound: ${(k.firstSoundMs / 1000).toFixed(1)} s`);
  if (k.parts) {
    const rate = ({ audio, ms }) => (ms ? audio / (ms / 1000) : 0);
    const overall = rate(k.timed);
    const later = rate(k.timedLater);
    const best = later || overall;
    lines.push(`Seconds of audio made per second: ${overall ? `${overall.toFixed(2)} overall` : "not measured, the browser froze the page meanwhile"}${later ? `, ${later.toFixed(2)} after the first part` : ""}`);
    if (best) lines.push(best >= 1 ? `That is fast enough up to ${(Math.floor(best * 10) / 10).toFixed(1)}x speed` : "That is slower than reading at 1x speed");
  }
  if (k.voiceReady) lines.push(`Voice ready: ${k.voiceReady}`);
  if (k.parts) lines.push(`Waits for voice while reading: ${k.waits ? `${k.waits}, ${((k.waitMs + (waitingSince && heardYet ? Date.now() - waitingSince : 0)) / 1000).toFixed(1)} s in all` : "none"}`);
  return lines;
}

// Parts not made yet are guessed from their number of letters.
function readyText() {
  let madeSeconds = 0;
  let madeLetters = 0;
  lengths.forEach((s, i) => {
    madeSeconds += s;
    madeLetters += chunks[i].length;
  });
  const length = (text, i) => lengths[i] ?? (text.length * madeSeconds) / madeLetters;
  const sum = (list) => list.reduce((total, text, i) => total + length(text, i), 0);
  return `${minutes(sum(chunks.slice(0, nextToMake)))} of ${chunks.every((_, i) => lengths[i]) ? "" : "about "}${minutes(sum(chunks))}`;
}

const resultSections = () => [
  ["Device", [...deviceLines, `Threads: ${threadsText}`, `WebGPU: ${gpu.text}`]],
  ["Kokoro", kokoroLines()],
  ["Screen locked or another app open", log.length ? log : ["Not tested yet."]],
];

let shownResults = "";

function renderResults() {
  const sections = resultSections();
  const key = JSON.stringify(sections);
  if (key === shownResults) return; // so that text being selected is left alone
  shownResults = key;
  const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
  $("results").replaceChildren(
    ...sections.flatMap(([title, lines]) => {
      const list = document.createElement("ul");
      list.append(...lines.map((line) => element("li", line)));
      return [element("h3", title), list];
    }),
  );
}

async function copyResults() {
  const text = [`Voice test results, ${when(Date.now())}`, ...resultSections().map(([title, lines]) => [title, ...lines.map((l) => `- ${l}`)].join("\n"))].join("\n\n");
  try {
    await navigator.clipboard.writeText(text);
    $("copied").textContent = "Copied.";
  } catch {
    $("copied").textContent = "Could not copy. Select the results above and copy them by hand.";
  }
  setTimeout(() => ($("copied").textContent = ""), 5000);
}

// ---------- Threads: sw.js adds the headers they need, which takes one reload ----------

let touched = false;

async function setUpThreads() {
  const off = (why) => `off (${why}). The WASM versions run slower`;
  try {
    if (crossOriginIsolated) {
      sessionStorage.removeItem("voice-test-reloaded");
      threadsText = "on";
    } else if (!navigator.serviceWorker) {
      threadsText = off("this browser cannot switch them on");
    } else {
      await navigator.serviceWorker.register("sw.js");
      await Promise.race([navigator.serviceWorker.ready, new Promise((_, fail) => setTimeout(fail, 10000))]);
      if (touched) {
        threadsText = off("reload the page to switch them on");
      } else if (sessionStorage.getItem("voice-test-reloaded")) {
        threadsText = off("this browser did not switch them on");
      } else {
        sessionStorage.setItem("voice-test-reloaded", "yes");
        location.reload();
      }
    }
  } catch {
    threadsText = off("setting them up failed");
  }
  render();
}

// ---------- Start ----------

$("build").append(...Object.entries(BUILDS).map(([id, { name, mb }]) => new Option(`${name}, ${mb} MB`, id)));
$("restore").onclick = () => {
  $("text").value = $("text").defaultValue;
  stop();
};
$("text").oninput = () => stop();
for (const radio of document.getElementsByName("mode")) {
  radio.onchange = () => {
    stop();
    mode = radio.value;
    message("");
    idleText = "Ready.";
    render();
    findCachedFiles();
  };
}
$("device-voice").onchange = () => {
  renderVoiceNote();
  if (state === "playing") startFrom(index);
};
$("kokoro-voice").onchange = () => {
  if (state !== "stopped") startFrom(index, state);
};
$("build").onchange = () => {
  unloadKokoro();
  render();
  findCachedFiles();
};
$("load").onclick = loadKokoro;
$("speed").oninput = () => {
  $("speed-value").textContent = `${speed().toFixed(2)}x`;
  setRate();
};
$("speed").onchange = () => {
  if (state === "playing" && mode === "device") startFrom(index);
};
$("play").onclick = play;
$("pause").onclick = () => pause();
$("stop").onclick = () => stop();
$("copy").onclick = copyResults;

for (const event of ["pointerdown", "keydown"]) addEventListener(event, () => (touched = true), { once: true });
document.addEventListener("visibilitychange", () => {
  hiddenSince = document.hidden ? Date.now() : 0;
  if (!document.hidden) endRecord();
  else if (state === "playing") startRecord();
  saveDoing();
  render();
});
addEventListener("pagehide", () => {
  // Closed or reloaded on purpose, so nothing to report next time.
  endRecord();
  unloadKokoro();
  stop();
  stored("doing", null);
  render();
});
setInterval(() => {
  pageActive();
  if (state !== "stopped" || kokoro?.status === "loading") {
    saveDoing();
    render();
  }
}, 1000);

synth?.addEventListener("voiceschanged", listVoices);
reportLastVisit();
listVoices();
setUpMediaSession();
render();
setUpThreads();
describeDevice();
findGpu();
findCachedFiles();
