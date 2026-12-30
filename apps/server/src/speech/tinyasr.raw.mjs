// Adapts the tinyasr C API to the transcribe-cpp model surface dictation.raw.mjs uses.
// oxlint-disable-next-line no-unused-vars -- The dictation script calls this in the same process.
const loadTinyasrModel = async ({ koffi, libraryPath, modelPath, vadPath, nThreads }) => {
  const { readFile } = await import("node:fs/promises");
  const { gunzipSync } = await import("node:zlib");
  const library = koffi.load(libraryPath);
  const native = {
    load: library.func(
      "void *tinyasr_load(const uint8_t *asr, size_t asrLength, const uint8_t *vad, size_t vadLength, _Out_ uint8_t *error, size_t errorLength)",
    ),
    setThreads: library.func("void tinyasr_set_threads(void *model, uint32_t threads)"),
    languageCount: library.func("uint32_t tinyasr_lang_count(void *model)"),
    language: library.func("const char *tinyasr_lang(void *model, uint32_t index)"),
    openSession: library.func(
      "void *tinyasr_session_new(void *model, const char *language, void *clock, uint32_t beam, int lowCpu, _Out_ uint8_t *error, size_t errorLength)",
    ),
    pushSession: library.func(
      "const char *tinyasr_session_push(void *session, const float *pcm, size_t samples)",
    ),
    finishSession: library.func("const char *tinyasr_session_finish(void *session)"),
    freeSession: library.func("void tinyasr_session_free(void *session)"),
    openFile: library.func(
      "void *tinyasr_file_new(void *model, const char *language, uint32_t beam, _Out_ uint8_t *error, size_t errorLength)",
    ),
    pushFile: library.func("void tinyasr_file_push(void *file, const float *pcm, size_t samples)"),
    finishFile: library.func("void tinyasr_file_finish(void *file)"),
    nextFile: library.func("const char *tinyasr_file_next(void *file)"),
    freeFile: library.func("void tinyasr_file_free(void *file)"),
  };
  // Every constructor returns NULL on failure and leaves its reason in the trailing buffer.
  const open = (create, ...args) => {
    const error = Buffer.alloc(512);
    const handle = create(...args, error, error.length);
    if (!handle)
      throw new Error(error.toString("utf8", 0, error.indexOf(0)) || "TinyASR failed to start.");
    return handle;
  };
  const [asr, vad] = await Promise.all(
    [modelPath, vadPath].map(async (path) => gunzipSync(await readFile(path))),
  );
  const handle = open(native.load, asr, asr.length, vad, vad.length);
  native.setThreads(handle, nThreads);
  const languages = Array.from({ length: native.languageCount(handle) }, (_, index) =>
    native.language(handle, index),
  );
  // TinyASR never detects the language: without a hint, use this computer's, else the first.
  const systemLanguage = Intl.DateTimeFormat().resolvedOptions().locale.split("-", 1)[0];
  const languageOf = (options) =>
    options.language ?? (languages.includes(systemLanguage) ? systemLanguage : languages[0]);
  const joinWords = (words) =>
    words.reduce((text, word) => text + (text && !word.join ? " " : "") + word.text, "");

  const openStream = (options) => {
    let session = open(native.openSession, handle, languageOf(options), null, 0, 0);
    let committed = [];
    let tentative = [];
    const apply = (json) => {
      const update = { committedChanged: false, tentativeChanged: false };
      for (const event of JSON.parse(json ?? "[]")) {
        if (event.type === "commit") committed.push(...event.words);
        else if (event.type === "replace") committed = event.words;
        else if (event.type === "partial") tentative = [...event.open, ...event.tail];
        else continue;
        update[event.type === "partial" ? "tentativeChanged" : "committedChanged"] = true;
      }
      return update;
    };
    return {
      feed: async (pcm) => apply(native.pushSession(session, pcm, pcm.length)),
      finalize: async () => {
        const update = apply(native.finishSession(session));
        tentative = [];
        return update;
      },
      reset: () => {
        native.freeSession(session);
        session = null;
      },
      get text() {
        return {
          committed: joinWords(committed),
          tentative: joinWords(tentative),
          full: joinWords([...committed, ...tentative]),
        };
      },
    };
  };
  const run = async (pcm, options) => {
    const file = open(native.openFile, handle, languageOf(options), 0);
    try {
      native.pushFile(file, pcm, pcm.length);
      native.finishFile(file);
      const pieces = [];
      for (let json = native.nextFile(file); json !== null; json = native.nextFile(file))
        pieces.push(...JSON.parse(json).map((piece) => piece.text.trim()));
      return { text: pieces.join(" ").trim() };
    } finally {
      native.freeFile(file);
    }
  };
  return {
    backend: "cpu",
    capabilities: { languages, supportsStreaming: true, supportsTranslate: false },
    supports: (feature) => feature === "long_form",
    createSession: () => ({
      stream: async (options) => openStream(options),
      run,
      dispose: () => {},
    }),
  };
};
