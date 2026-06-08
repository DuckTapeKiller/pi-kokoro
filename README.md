# pi-kokoro

**Text-to-speech extension for [pi-coding-agent](https://earendil.works/pi)**  
Reads documents and articles aloud using [Kokoro TTS](https://github.com/hexgrad/kokoro) — fully local, no cloud, no tracking.

*Developed by DuckTapeKiller*

---

## Features

- 📄 Reads **local files** — `.docx`, `.pdf`, `.txt`, `.md`
- 🌐 Fetches and reads **online articles** from any URL
- 🔊 Background playback — the conversation continues while audio plays
- ⏯️ Full playback controls — pause, resume, rewind, fast-forward, seek to section
- 🗣️ Multiple voices — British English and Spanish
- 🏎️ Variable playback speed
- 🔖 Bookmarks
- 🌍 **Automatic language detection** — picks the right voice for the document's language
- 🔒 **Fully offline** — no internet used except when you explicitly ask to read a URL

---

## Requirements

| Dependency | Purpose |
|---|---|
| Python 3.11+ | Runs Kokoro TTS and document extraction |
| `ffplay` (part of FFmpeg) | Audio playback |
| `kokoro` Python package | TTS synthesis engine |
| `soundfile`, `numpy` | Audio file writing |
| `python-docx` *(optional)* | `.docx` support |
| `pymupdf` / `fitz` *(optional)* | `.pdf` support |

---

## Installation

### Quick install (one command)

```bash
curl -fsSL https://raw.githubusercontent.com/DuckTapeKiller/pi-kokoro/main/install.sh | bash
```

### Manual install

#### 1. Clone into your pi extensions directory

```bash
cd ~/.pi/agent/extensions
git clone https://github.com/DuckTapeKiller/pi-kokoro.git
cd pi-kokoro
npm install
```

#### 2. Create the Python environment

```bash
python3 -m venv ~/.kokoro-env
source ~/.kokoro-env/bin/activate
pip install kokoro soundfile numpy
# Optional: document format support
pip install python-docx pymupdf
```

#### 3. Install FFmpeg (for audio playback)

```bash
# macOS
brew install ffmpeg

# Ubuntu / Debian
sudo apt install ffmpeg
```

#### 4. Set up your config

```bash
mkdir -p ~/.kokoro-tts
cp ~/.pi/agent/extensions/pi-kokoro/config.default.json ~/.kokoro-tts/config.json
```

This sets **bf_emma** (British English Female) as the default English voice and **em_alex** (Spanish Male) as the default Spanish voice. Edit `~/.kokoro-tts/config.json` anytime to change them.

#### 5. Restart pi

The extension loads automatically on next start.

---

## Configuration

pi-kokoro reads a config file at:

```
~/.kokoro-tts/config.json
```

This file is **created by you** — if it doesn't exist, pi-kokoro will ask you to choose a voice each time it encounters a language with no default set.

### Setting default voices

Create or edit `~/.kokoro-tts/config.json`:

```json
{
  "defaultVoices": {
    "en": "bf_emma",
    "es": "em_alex"
  },
  "askEachTime": false
}
```

| Key | Type | Description |
|---|---|---|
| `defaultVoices` | object | Per-language default voice. Keys are ISO 639-1 codes (`"en"`, `"es"`, …) |
| `askEachTime` | boolean | `true` = always show voice picker, even if a default is set. `false` (default) = use defaults silently |

A ready-to-use `config.default.json` is included in the extension folder — see step 4 of Installation.

Keys are **ISO 639-1 language codes** (`"en"`, `"es"`, `"fr"`, etc.).  
Values are **voice identifiers** from the table below.

Once set, pi-kokoro will use your preferred voice automatically — you'll never be asked again for that language.

---

## Available Voices

| Voice ID | Language | Gender | Description |
|---|---|---|---|
| `bf_emma` | English 🇬🇧 | Female | British English — clear, professional ★ **default** |
| `bf_isabella` | English 🇬🇧 | Female | British English — expressive, natural |
| `bm_george` | English 🇬🇧 | Male | British English — deep, authoritative |
| `bm_lewis` | English 🇬🇧 | Male | British English — warm, conversational |
| `ef_dora` | Spanish 🇪🇸 | Female | Spanish — clear, neutral accent |
| `em_alex` | Spanish 🇪🇸 | Male | Spanish — natural, relaxed ★ **default** |

---

## How Language Detection Works

pi-kokoro analyses the **document text** (not the language you type in) to detect its language. This means:

- You can say *"lee este artículo en voz alta"* and if the document is in **English**, it will use an **English voice**
- You can say *"read this document"* and if the document is in **Spanish**, it will use a **Spanish voice**

The agent will **never** pick a voice based on the language of your command. Voice selection is always driven by the document.

If no default is configured for the detected language, the agent will ask you to pick one.

---

## Tools

### `read_document_aloud`
Starts reading a file or URL aloud.

**Examples:**
- *"Read this file aloud: ~/Documents/report.pdf"*
- *"Read this article: https://example.com/article"*
- *"Read this with the Emma voice: ~/notes.md"*

### `control_reading_aloud`
Controls ongoing playback.

| Command | What it does |
|---|---|
| `pause` | Pause playback |
| `resume` | Resume from where you paused |
| `rewind` | Go back N seconds (default 30) |
| `fast_forward` | Skip forward N seconds (default 30) |
| `jump_to_section` | Jump to a section by heading or ID |
| `set_speed` | Change playback speed (0.5× – 2.5×) |
| `set_voice` | Switch voice mid-playback |
| `bookmark` | Save a bookmark at the current position |
| `list_bookmarks` | List all saved bookmarks |
| `list_sections` | List all sections with timestamps |
| `show_highlight` | Show the text currently being read |
| `summary` | Get a summary and key headings |
| `status` | Show position, speed, voice, language |
| `transcript` | Preview the full transcript |

**Examples:**
- *"Pause"* / *"Resume"* / *"Stop"*
- *"Rewind 60 seconds"*
- *"Speed up to 1.5x"*
- *"Jump to the Introduction"*
- *"Bookmark this as 'important part'"*
- *"Switch to the Lewis voice"*

### `stop_reading_aloud`
Stops playback immediately.

**Examples:**
- *"Stop"* / *"Stop reading"* / *"Enough"*

---

## File Storage

All session data is stored locally under `~/.kokoro-tts/`:

```
~/.kokoro-tts/
├── config.json          ← your voice preferences
├── current-session.json ← tracks the active session
├── cache/               ← synthesized audio (reused across sessions)
└── sessions/            ← per-session transcripts, bookmarks, logs
```

Audio is **cached by content hash** — if you read the same document again with the same voice, synthesis is skipped.

---

## Privacy

- **No data leaves your machine** unless you ask pi-kokoro to fetch a URL
- URL fetching uses a standard browser User-Agent and reads only the article content
- All TTS synthesis runs locally via Kokoro
- No telemetry, no analytics

---

## Troubleshooting

**`kokoro-read.py: No such file or directory`**  
The Python script is missing from the extension folder. Make sure `kokoro-read.py` is in the same directory as `kokoro-tts.ts` / `index.ts`.

**`source: no such file or directory: ~/.kokoro-env/bin/activate`**  
The Python virtual environment hasn't been created. Run the setup steps in the [Installation](#installation) section.

**`ffplay: command not found`**  
FFmpeg is not installed. Install it with `brew install ffmpeg` (macOS) or `sudo apt install ffmpeg` (Linux).

**Audio plays but sounds wrong / choppy**  
This can happen if the document text has unusual formatting. Use the `transcript` command to inspect the extracted text.

---

## agents.md — Recommended Entry

If you use an `agents.md` file to guide your pi agent's behaviour, add the following section to it:

````markdown
## pi-kokoro (Text-to-Speech)

Use the `read_document_aloud` tool when the user asks to read, speak, narrate, or play a document
aloud.

Supported sources:
- Local documents: .docx, .pdf, .txt, .md
- Web articles: full HTTP(S) URLs (the tool will fetch the page, extract readable text, and read
  it aloud)

Available voices:
- British English Male: bm_george, bm_lewis
- British English Female: bf_emma, bf_isabella
- Spanish Female: ef_dora
- Spanish Male: em_alex

Usage rules:
- Always resolve the full absolute path before calling the tool. If the user says "read this"
  while referring to a file already mentioned, use that exact path.
- When the user supplies a URL, pass the URL directly — do not download the page yourself. The
  tool handles extraction and conversion automatically.
- If the tool reports that it could not extract readable text, inform the user and offer to
  summarize manually instead.

CRITICAL — voice selection:
- NEVER set the `voice` parameter based on the language the user spoke in. The tool detects
  the document's language automatically and selects the appropriate voice.
- Only pass `voice` if the user explicitly requests a specific voice by name
  (e.g. "use the Isabella voice", "read it with Lewis").
- If the tool returns `needsVoiceSelection: true` in its response details, forward the tool's
  message to the user WORD FOR WORD — do not rephrase, summarise, or translate it. The user can
  reply with a number (1–6). Resolve that number to the corresponding voice ID from the
  `availableVoices` list in the details, then call the tool again with `voice` set to that ID.
  Also tell them they can set a permanent default in ~/.kokoro-tts/config.json.

IMPORTANT: When the user says "stop", "stop reading", "shut up", "silence", or "enough", you MUST
call the `stop_reading_aloud` tool immediately. Never just acknowledge it in text — always call the
tool. No exceptions.
````

---

## License

MIT — Copyright (c) 2026 DuckTapeKiller. See [LICENSE](./LICENSE).
