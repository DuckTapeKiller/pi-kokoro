import argparse
import json
import os
import sys
import traceback
from typing import Iterable, List

import numpy as np
import soundfile as sf
from kokoro import KPipeline

VOICE_LANG_HINT = {
    "bf_emma": "en",
    "bf_isabella": "en",
    "bm_george": "en",
    "bm_lewis": "en",
    "ef_dora": "es",
    "em_alex": "es",
}

LANG_TO_PIPELINE = {
    "en": "b",
    "es": "e",
}

DEFAULT_LANG_PIPELINE = "a"
DEFAULT_SAMPLE_RATE = 24000


def read_text_from_file(path: str) -> str:
    if not os.path.isfile(path):
        raise FileNotFoundError(f"Input file not found: {path}")

    _, ext = os.path.splitext(path.lower())
    if ext == ".docx":
        import docx  # type: ignore

        doc = docx.Document(path)
        paragraphs: List[str] = []
        for paragraph in doc.paragraphs:
            text = paragraph.text.strip()
            if text:
                paragraphs.append(text)
        return "\n\n".join(paragraphs)
    if ext == ".pdf":
        import fitz  # type: ignore

        doc = fitz.open(path)
        pages: List[str] = []
        for page in doc:
            text = page.get_text().strip()
            if text:
                pages.append(text)
        return "\n\n".join(pages)
    if ext in {".txt", ".md"}:
        with open(path, "r", encoding="utf8") as fh:
            return fh.read()
    raise ValueError(f"Unsupported format: {path}")


def enrich_text_for_context(lines: Iterable[str]) -> str:
    output: List[str] = []
    for raw in lines:
        text = raw.strip()
        if not text:
            continue
        if len(text) < 120 and text.isupper():
            output.append(f"Heading: {text.capitalize()}.")
        elif text.startswith(('"', "\u201c", "'")) and text.endswith(('"', "\u201d", "'")):
            stripped = text.strip('"\u201c\u201d')
            output.append(f"Quote: {stripped}. End quote.")
        else:
            output.append(text)
    return "\n\n".join(output)


def synthesize(path_to_text: str, voice: str, output: str, context_aware: bool) -> dict:
    if not os.path.isfile(path_to_text):
        raise FileNotFoundError(f"Text file not found: {path_to_text}")

    with open(path_to_text, "r", encoding="utf8") as fh:
        raw_text = fh.read().strip()

    if not raw_text:
        raise ValueError("No readable text supplied for synthesis")

    paragraphs = [p.strip() for p in raw_text.splitlines()]
    if context_aware:
        prepared_text = enrich_text_for_context(paragraphs)
    else:
        prepared_text = "\n".join(paragraphs)

    lang_hint = VOICE_LANG_HINT.get(voice, "en")
    pipeline_code = LANG_TO_PIPELINE.get(lang_hint, DEFAULT_LANG_PIPELINE)

    pipeline = KPipeline(lang_code=pipeline_code)
    chunks: List[np.ndarray] = []

    for _, _, audio in pipeline(prepared_text, voice=voice):
        chunks.append(audio)

    if not chunks:
        raise RuntimeError("Kokoro pipeline returned no audio chunks")

    audio = np.concatenate(chunks)
    sf.write(output, audio, DEFAULT_SAMPLE_RATE)

    duration = float(len(audio) / DEFAULT_SAMPLE_RATE)
    return {
        "sample_rate": DEFAULT_SAMPLE_RATE,
        "duration": duration,
        "voice": voice,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Kokoro helper CLI")
    subparsers = parser.add_subparsers(dest="command", required=True)

    extract_parser = subparsers.add_parser("extract", help="Extract plain text from document")
    extract_parser.add_argument("input", help="Input document path (.docx, .pdf, .txt, .md)")
    extract_parser.add_argument("output", help="Output text file path")

    synth_parser = subparsers.add_parser("synthesize", help="Synthesize speech from a text file")
    synth_parser.add_argument("input", help="Input plain-text file path")
    synth_parser.add_argument("output", help="Output WAV file path")
    synth_parser.add_argument("--voice", default="bm_george", help="Voice identifier")
    synth_parser.add_argument(
        "--context-aware",
        action="store_true",
        help="Apply lightweight context-aware phrasing before synthesis",
    )

    args = parser.parse_args()

    try:
        if args.command == "extract":
            text = read_text_from_file(args.input)
            with open(args.output, "w", encoding="utf8") as fh:
                fh.write(text)
            metadata = {
                "input": args.input,
                "output": args.output,
                "length": len(text),
            }
            print(json.dumps(metadata))
        elif args.command == "synthesize":
            meta = synthesize(args.input, args.voice, args.output, bool(args.context_aware))
            meta.update({"input": args.input, "output": args.output})
            print(json.dumps(meta))
        else:
            parser.print_help()
            sys.exit(1)
    except Exception as exc:  # noqa: BLE001
        # Write the full traceback to stderr for debugging, and a structured
        # error payload to stdout so the TypeScript caller can parse it.
        traceback.print_exc(file=sys.stderr)
        print(json.dumps({"error": str(exc)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
