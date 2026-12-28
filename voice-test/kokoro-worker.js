// Runs the Kokoro voice model away from the page, so the page stays responsive.
// In:  { type: "load", device, dtype }  or  { type: "speak", run, i, text, voice }
// Out: "progress", "ready", "audio" or "error" messages.
import { KokoroTTS } from "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";

const MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
let tts;

onmessage = async ({ data }) => {
  try {
    if (data.type === "load") await load(data);
    else await speak(data);
  } catch (error) {
    postMessage({ type: "error", text: String(error?.message ?? error) });
  }
};

async function load({ device, dtype }) {
  tts = await KokoroTTS.from_pretrained(MODEL, {
    device,
    dtype,
    progress_callback: ({ status, file, loaded, total }) => {
      if (status === "progress" || status === "done") postMessage({ type: "progress", status, file, loaded, total });
    },
  });
  // The engine's own rule for how many threads it starts.
  const threads = crossOriginIsolated ? Math.min(4, Math.ceil(navigator.hardwareConcurrency / 2)) : 1;
  const used = tts.model.sessions?.model?.config ?? { device, dtype };
  postMessage({ type: "ready", device: used.device, dtype: used.dtype, threads });
}

async function speak({ run, i, text, voice }) {
  const start = performance.now();
  const { audio, sampling_rate } = await tts.generate(text, { voice });
  const ms = performance.now() - start;
  postMessage({ type: "audio", run, i, ms, pcm: audio, rate: sampling_rate }, [audio.buffer]);
}
