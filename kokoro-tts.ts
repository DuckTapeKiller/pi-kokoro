/* eslint-disable security/detect-non-literal-fs-filename -- All file paths are internal, program-generated paths; never user-controlled. */
/* eslint-disable security/detect-object-injection -- Object keys are always Voice enum values or session IDs; never user-supplied. */
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import { franc } from "franc";

const VOICES = ["bf_emma", "bf_isabella", "bm_george", "bm_lewis", "ef_dora", "em_alex"] as const;

const VOICE_DESCRIPTIONS: Record<(typeof VOICES)[number], string> = {
	bf_emma: "British English Female",
	bf_isabella: "British English Female",
	bm_george: "British English Male",
	bm_lewis: "British English Male",
	ef_dora: "Spanish Female",
	em_alex: "Spanish Male",
};

const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const BASE_DIR = join(homedir(), ".kokoro-tts");
const CACHE_DIR = join(BASE_DIR, "cache");
const SESSIONS_DIR = join(BASE_DIR, "sessions");
const CURRENT_SESSION_FILE = join(BASE_DIR, "current-session.json");
const PYTHON_ENV = join(homedir(), ".kokoro-env", "bin", "activate");
// Resolve the Python helper relative to this extension file so it lives
// inside the extension folder rather than requiring a copy in the home dir.
const PYTHON_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "kokoro-read.py");
const CONFIG_FILE = join(BASE_DIR, "config.json");
const MAX_HIGHLIGHT_PARAGRAPHS = 5;
const DEFAULT_SPEED = 1;

const LANGUAGE_MAP: Record<string, string> = {
	eng: "en",
	spa: "es",
	fra: "fr",
	deu: "de",
	ita: "it",
	por: "pt",
};

// Voices that have a language hint for auto-selection — kept here for reference.
// Users configure their preferred voices in ~/.kokoro-tts/config.json.
const LANGUAGE_NAMES: Record<string, string> = {
	en: "English",
	es: "Spanish",
	fr: "French",
	de: "German",
	it: "Italian",
	pt: "Portuguese",
};

type Voice = (typeof VOICES)[number];

/** Shape of ~/.kokoro-tts/config.json */
interface KokoroConfig {
	/** Per-language default voice. Keys are ISO 639-1 codes ("en", "es", …). */
	defaultVoices?: Partial<Record<string, string>>;
	/**
	 * When true, always ask the user to pick a voice — even if a default is configured.
	 * Useful if you like choosing per-document. Default: false.
	 */
	askEachTime?: boolean;
}

type SectionType = "heading" | "paragraph" | "list-item" | "blockquote";

interface ArticleSegment {
	type: SectionType;
	text: string;
}

interface Section {
	id: string;
	type: SectionType;
	text: string;
	startSeconds: number;
	estimatedDuration: number;
}

interface Bookmark {
	id: string;
	label?: string;
	offsetSeconds: number;
	sectionId?: string;
	createdAt: number;
}

interface AudioMeta {
	duration: number;
	sample_rate: number;
	voice: string;
}

interface SessionState {
	sessionId: string;
	title: string;
	source: { type: "file"; path: string } | { type: "url"; url: string };
	textPath: string;
	transcriptPath: string;
	textHash: string;
	audio: Record<string, string>;
	audioMeta: Record<string, AudioMeta>;
	activeVoice: Voice;
	speed: number;
	duration: number;
	offsetSeconds: number;
	status: "playing" | "paused" | "stopped";
	startedAt?: number;
	pid?: number;
	language: string;
	summary: string;
	keyPoints: string[];
	sections: Section[];
	bookmarks: Bookmark[];
	createdAt: number;
	updatedAt: number;
}

const ReadDocumentParamsSchema = Type.Object({
	path: Type.String({
		description:
			"Absolute path to the document to read aloud, or an HTTP(S) URL to fetch and read. Supports .docx, .pdf, .txt, .md files.",
	}),
	voice: Type.Optional(
		StringEnum(VOICES, {
			description:
				"Voice to use. British English: bf_emma, bf_isabella, bm_george, bm_lewis. Spanish: ef_dora, em_alex. Defaults to bm_george.",
		}),
	),
});

const ControlCommands = [
	"pause",
	"resume",
	"rewind",
	"fast_forward",
	"jump_to_section",
	"set_speed",
	"set_voice",
	"bookmark",
	"list_bookmarks",
	"list_sections",
	"show_highlight",
	"summary",
	"status",
	"transcript",
] as const;

type ControlCommand = (typeof ControlCommands)[number];

const ControlParamsSchema = Type.Object({
	sessionId: Type.Optional(Type.String({ description: "Override the active session ID" })),
	command: StringEnum(ControlCommands),
	amount: Type.Optional(Type.Number({ description: "Seconds for rewind/fast-forward" })),
	section: Type.Optional(Type.String({ description: "Section identifier or heading text" })),
	label: Type.Optional(Type.String({ description: "Bookmark label" })),
	speed: Type.Optional(Type.Number({ description: "Playback speed multiplier" })),
	voice: Type.Optional(
		StringEnum(VOICES, {
			description: "Voice to switch to",
		}),
	),
});

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return HTTP_PROTOCOLS.has(url.protocol);
	} catch {
		return false;
	}
}

async function ensureBaseDirectories(): Promise<void> {
	await mkdir(CACHE_DIR, { recursive: true });
	await mkdir(SESSIONS_DIR, { recursive: true });
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

function normalizeWhitespace(text: string): string {
	return text
		.split(/\r?\n+/)
		.map((line) => line.trim())
		.filter(Boolean)
		.join("\n\n");
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function toPlainText(segments: ArticleSegment[]): string {
	return normalizeWhitespace(
		segments
			.map((segment) => {
				switch (segment.type) {
					case "list-item":
						return `- ${segment.text}`;
					case "blockquote":
						return `Quote: ${segment.text}`;
					default:
						return segment.text;
				}
			})
			.join("\n\n"),
	);
}

async function createTempArticleFromUrl(url: string, signal: AbortSignal) {
	const response = await fetch(url, {
		headers: {
			"User-Agent": USER_AGENT,
			Accept: "text/html,application/xhtml+xml",
		},
		signal,
	});

	if (!response.ok) {
		throw new Error(`Failed to fetch article: ${response.status} ${response.statusText}`);
	}

	const html = await response.text();
	const dom = new JSDOM(html, { url });
	const tempDir = await mkTempDir();

	try {
		const reader = new Readability(dom.window.document);
		const article = reader.parse();

		const title = article?.title?.trim() || dom.window.document.title?.trim() || url;
		const segments: ArticleSegment[] = [];

		if (article?.content) {
			const contentDom = new JSDOM(`<body>${article.content}</body>`);
			try {
				const selectors = ["h1", "h2", "h3", "p", "li", "blockquote"];
				for (const element of contentDom.window.document.querySelectorAll(selectors.join(","))) {
					const text = element.textContent?.trim();
					if (!text) continue;
					const tag = element.tagName.toLowerCase();
					let type: SectionType = "paragraph";
					if (tag.startsWith("h")) type = "heading";
					else if (tag === "li") type = "list-item";
					else if (tag === "blockquote") type = "blockquote";
					segments.push({ type, text });
				}
			} finally {
				contentDom.window.close();
			}
		}

		if (!segments.length && article?.textContent) {
			segments.push(
				...article.textContent
					.split(/\n+/)
					.map((line) => line.trim())
					.filter(Boolean)
					.map((text) => ({ type: "paragraph" as const, text })),
			);
		}

		if (!segments.length) {
			const bodyText = dom.window.document.body?.textContent || "";
			segments.push(
				...bodyText
					.split(/\n+/)
					.map((line) => line.trim())
					.filter(Boolean)
					.map((text) => ({ type: "paragraph" as const, text })),
			);
		}

		const plainText = toPlainText(segments);

		if (!plainText) {
			throw new Error("Unable to extract readable text from the provided URL.");
		}

		const tempPath = join(tempDir, `${sanitizeFilename(title)}.txt`);
		await writeFile(tempPath, plainText, "utf8");

		return { tempPath, title, segments, text: plainText };
	} finally {
		dom.window.close();
		// Clean up the temporary directory — the extracted file has already been
		// copied into the session directory by the caller, so it is safe to remove.
		await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function mkTempDir(): Promise<string> {
	await mkdir(tmpdir(), { recursive: true }).catch(() => undefined);
	return await mkdtemp(join(tmpdir(), "kokoro-tts-"));
}

function sanitizeFilename(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 60) || "article"
	);
}

async function extractTextFromDocument(
	sourcePath: string,
	targetPath: string,
	pi: ExtensionAPI,
	signal: AbortSignal,
	cwd: string,
): Promise<string> {
	const command = `source ${shellQuote(PYTHON_ENV)} && python3 ${shellQuote(PYTHON_SCRIPT)} extract ${shellQuote(sourcePath)} ${shellQuote(targetPath)}`;
	const result = await pi.exec("bash", ["-lc", command], { cwd, signal });
	if (result.code !== 0) {
		throw new Error(result.stderr?.trim() || "Failed to extract document text");
	}
	const output = result.stdout?.trim();
	if (!output) {
		throw new Error("No output from extractor");
	}
	const lastLine = output.split(/\r?\n/).filter(Boolean).pop();
	if (!lastLine) {
		throw new Error("Failed to parse extractor output");
	}
	const metadata = JSON.parse(lastLine) as { error?: string };
	if (metadata.error) {
		throw new Error(metadata.error);
	}
	return await readFile(targetPath, "utf8");
}

function detectLanguage(text: string): string {
	const trimmed = text.replace(/\s+/g, " ").trim();
	const sample = trimmed.length > 4000 ? trimmed.slice(0, 4000) : trimmed;
	const francCode = franc(sample || "Hello world", { minLength: 64 });
	if (francCode === "und") return "en";
	return LANGUAGE_MAP[francCode] ?? "en";
}

/**
 * Read the user's config from ~/.kokoro-tts/config.json.
 * Returns an empty object if the file doesn't exist or can't be parsed.
 */
async function readConfig(): Promise<KokoroConfig> {
	if (!(await pathExists(CONFIG_FILE))) return {};
	try {
		const raw = await readFile(CONFIG_FILE, "utf8");
		return JSON.parse(raw) as KokoroConfig;
	} catch {
		return {};
	}
}

/**
 * Returns the configured default voice for `language`, or `undefined` if the
 * user hasn't set one. The explicit `params.voice` always takes precedence.
 */
function pickDefaultVoice(language: string, config: KokoroConfig): Voice | undefined {
	const configured = config.defaultVoices?.[language];
	if (configured && (VOICES as readonly string[]).includes(configured)) {
		return configured as Voice;
	}
	return undefined;
}

function classifyParagraph(paragraph: string): SectionType {
	const trimmed = paragraph.trim();
	if (!trimmed) return "paragraph";
	if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) return "list-item";
	if (/^["\u201c].+["\u201d]$/.test(trimmed)) return "blockquote";
	if (trimmed.length < 80) {
		const letters = trimmed.replace(/[^A-Za-z]/g, "");
		if (letters.length > 0) {
			const uppercaseRatio = trimmed.replace(/[^A-Z]/g, "").length / letters.length;
			if (uppercaseRatio > 0.6) return "heading";
		}
		if (/^[A-Z][^.!?]{0,60}$/.test(trimmed)) return "heading";
	}
	return "paragraph";
}

function buildSections(text: string, segments?: ArticleSegment[]): Section[] {
	const finalSegments: ArticleSegment[] =
		segments && segments.length
			? segments
			: text
					.split(/\n\s*\n/)
					.map((chunk) => chunk.trim())
					.filter(Boolean)
					.map((paragraph) => ({ type: classifyParagraph(paragraph), text: paragraph }));

	return finalSegments.map((segment, index) => ({
		id: `sec-${index + 1}`,
		type: segment.type,
		text: segment.text,
		startSeconds: 0,
		estimatedDuration: 0,
	}));
}

function summarise(sections: Section[]): string {
	const content = sections.filter((section) => section.type !== "heading");
	if (!content.length) return "No summary available.";
	return content
		.slice(0, 3)
		.map((section) => section.text)
		.join(" ");
}

function extractKeyPoints(sections: Section[]): string[] {
	return sections.filter((section) => section.type === "heading").map((section) => section.text);
}

function assignTimings(sections: Section[], totalDuration: number): Section[] {
	if (!sections.length) return sections;
	const headings = sections.filter((section) => section.type === "heading");
	const nonHeadings = sections.filter((section) => section.type !== "heading");
	const headingReserve = headings.length ? Math.min(totalDuration * 0.25, headings.length * 2) : 0;
	const contentDuration = Math.max(totalDuration - headingReserve, 0);
	const charSum = nonHeadings.reduce((sum, section) => sum + section.text.length, 0) || 1;
	const headingDuration = headings.length ? headingReserve / headings.length : 0;

	let elapsed = 0;
	return sections.map((section, index) => {
		let duration: number;
		if (section.type === "heading") {
			duration = headingDuration || Math.min(1.5, Math.max(1, section.text.length * 0.02));
		} else {
			duration = (section.text.length / charSum) * contentDuration;
		}
		if (index === sections.length - 1) {
			duration = Math.max(duration, totalDuration - elapsed);
		}
		const updated: Section = {
			...section,
			startSeconds: elapsed,
			estimatedDuration: duration,
		};
		elapsed += duration;
		return updated;
	});
}

async function ensureAudio(
	session: SessionState,
	voice: Voice,
	pi: ExtensionAPI,
	signal: AbortSignal,
	cwd: string,
): Promise<{ audioPath: string; meta: AudioMeta }> {
	const cacheKey = `${session.textHash}-${voice}`;
	const audioPath = join(CACHE_DIR, `${cacheKey}.wav`);
	const metaPath = join(CACHE_DIR, `${cacheKey}.json`);

	// Only synthesise if the audio file itself is missing from disk.
	if (!(await pathExists(audioPath))) {
		const command = `source ${shellQuote(PYTHON_ENV)} && python3 ${shellQuote(PYTHON_SCRIPT)} synthesize ${shellQuote(session.textPath)} ${shellQuote(audioPath)} --voice ${voice} --context-aware`;
		const result = await pi.exec("bash", ["-lc", command], { cwd, signal });
		if (result.code !== 0) {
			throw new Error(result.stderr?.trim() || "Failed to synthesize audio");
		}
		const output = result.stdout?.trim();
		const lastLine = output?.split(/\r?\n/).filter(Boolean).pop();
		if (!lastLine) {
			throw new Error("Unable to parse synthesizer response");
		}
		const freshMeta = JSON.parse(lastLine) as { error?: string } & AudioMeta;
		if (freshMeta.error) {
			throw new Error(freshMeta.error ?? "Synthesis error");
		}
		await writeFile(metaPath, JSON.stringify(freshMeta, null, 2), "utf8");
		session.audio[voice] = audioPath;
		session.audioMeta[voice] = freshMeta;
		return { audioPath, meta: freshMeta };
	}

	// Audio file exists — use in-memory meta if available, otherwise read from disk.
	// (The meta file could theoretically have been deleted separately from the audio.)
	if (session.audioMeta[voice]) {
		session.audio[voice] = audioPath;
		return { audioPath, meta: session.audioMeta[voice] };
	}

	if (!(await pathExists(metaPath))) {
		// Meta file missing but audio is present: derive minimal metadata from the file.
		const { statSync } = await import("node:fs");
		const { size } = statSync(audioPath);
		// 2 bytes/sample × 1 channel × 24 000 Hz → rough duration estimate
		const estimatedDuration = size / (2 * 24_000);
		const recovered: AudioMeta = { duration: estimatedDuration, sample_rate: 24_000, voice };
		await writeFile(metaPath, JSON.stringify(recovered, null, 2), "utf8");
		session.audio[voice] = audioPath;
		session.audioMeta[voice] = recovered;
		return { audioPath, meta: recovered };
	}

	const metaRaw = await readFile(metaPath, "utf8");
	const meta = JSON.parse(metaRaw) as AudioMeta;
	session.audio[voice] = audioPath;
	session.audioMeta[voice] = meta;
	return { audioPath, meta };
}

function buildTempoFilter(speed: number): string {
	// Guard against degenerate values that would produce infinite loops below.
	if (!Number.isFinite(speed) || speed <= 0) return "";
	const epsilon = 0.01;
	if (Math.abs(speed - 1) < epsilon) {
		return "";
	}
	const filters: string[] = [];
	let remaining = speed;
	while (remaining > 2) {
		filters.push("atempo=2.0");
		remaining /= 2;
	}
	while (remaining < 0.5) {
		filters.push("atempo=0.5");
		remaining *= 2;
	}
	filters.push(`atempo=${remaining.toFixed(2)}`);
	return filters.join(",");
}

function clamp(value: number, minimum: number, maximum: number): number {
	return Math.max(minimum, Math.min(maximum, value));
}

function getCurrentOffset(session: SessionState): number {
	const base = session.offsetSeconds ?? 0;
	if (session.status === "playing" && session.startedAt) {
		const elapsed = (Date.now() - session.startedAt) / 1000;
		return clamp(base + elapsed * session.speed, 0, session.duration);
	}
	return clamp(base, 0, session.duration);
}

function formatTime(seconds: number): string {
	const clamped = Math.max(0, seconds);
	const mins = Math.floor(clamped / 60);
	const secs = Math.floor(clamped % 60)
		.toString()
		.padStart(2, "0");
	return `${mins}:${secs}`;
}

function findSectionAtOffset(sections: Section[], offset: number): Section | undefined {
	return sections.find((section, index) => {
		const start = section.startSeconds;
		const end = index === sections.length - 1 ? Number.POSITIVE_INFINITY : sections[index + 1].startSeconds;
		return offset >= start && offset < end;
	});
}

function findSectionByIdentifier(sections: Section[], identifier: string): Section | undefined {
	const normalised = identifier.trim().toLowerCase();
	return (
		sections.find((section) => section.id.toLowerCase() === normalised) ||
		sections.find((section) => section.text.toLowerCase() === normalised) ||
		sections.find((section) => section.text.toLowerCase().includes(normalised))
	);
}

async function saveSession(session: SessionState): Promise<void> {
	const sessionDir = join(SESSIONS_DIR, session.sessionId);
	await mkdir(sessionDir, { recursive: true });
	session.updatedAt = Date.now();
	await writeFile(join(sessionDir, "session.json"), JSON.stringify(session, null, 2), "utf8");
}

async function loadSession(sessionId: string): Promise<SessionState> {
	const sessionFile = join(SESSIONS_DIR, sessionId, "session.json");
	const raw = await readFile(sessionFile, "utf8");
	return JSON.parse(raw) as SessionState;
}

async function setCurrentSession(sessionId: string): Promise<void> {
	await writeFile(CURRENT_SESSION_FILE, JSON.stringify({ sessionId }), "utf8");
}

async function getCurrentSessionId(): Promise<string | undefined> {
	if (!(await pathExists(CURRENT_SESSION_FILE))) return undefined;
	const raw = await readFile(CURRENT_SESSION_FILE, "utf8");
	const data = JSON.parse(raw) as { sessionId?: string };
	return data.sessionId;
}

async function clearCurrentSession(): Promise<void> {
	if (await pathExists(CURRENT_SESSION_FILE)) {
		await rm(CURRENT_SESSION_FILE, { force: true });
	}
}

function isValidPid(pid: number | undefined): pid is number {
	return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

async function stopPlayback(session: SessionState, pi: ExtensionAPI, cwd: string): Promise<void> {
	if (!isValidPid(session.pid)) return;
	await pi.exec("bash", ["-lc", `kill ${session.pid} 2>/dev/null || true`], { cwd });
	session.pid = undefined;
}

async function pausePlayback(session: SessionState, pi: ExtensionAPI, cwd: string): Promise<void> {
	if (!isValidPid(session.pid)) return;
	await pi.exec("bash", ["-lc", `kill -STOP ${session.pid} 2>/dev/null || true`], { cwd });
}

async function resumePlayback(session: SessionState, pi: ExtensionAPI, cwd: string): Promise<void> {
	if (!isValidPid(session.pid)) return;
	await pi.exec("bash", ["-lc", `kill -CONT ${session.pid} 2>/dev/null || true`], { cwd });
}

async function startPlayback(
	session: SessionState,
	voice: Voice,
	speed: number,
	offset: number,
	pi: ExtensionAPI,
	signal: AbortSignal,
	cwd: string,
): Promise<void> {
	const { audioPath, meta } = await ensureAudio(session, voice, pi, signal, cwd);
	session.duration = meta.duration;
	const sectionsWithTiming = assignTimings(session.sections, session.duration);
	session.sections = sectionsWithTiming;
	session.activeVoice = voice;
	session.speed = speed;
	session.offsetSeconds = clamp(offset, 0, session.duration);

	const tempoFilter = buildTempoFilter(speed);
	const filterPart = tempoFilter ? ` -af ${shellQuote(tempoFilter)}` : "";
	const logPath = join(SESSIONS_DIR, session.sessionId, "playback.log");
	const command = `nohup ffplay -autoexit -nodisp -hide_banner -loglevel warning -ss ${session.offsetSeconds.toFixed(3)}${filterPart} ${shellQuote(audioPath)} > ${shellQuote(logPath)} 2>&1 & echo $!`;
	const result = await pi.exec("bash", ["-lc", command], { cwd, signal });
	const pidLine = result.stdout?.trim().split(/\r?\n/).filter(Boolean).pop();
	const pidValue = pidLine ? Number.parseInt(pidLine, 10) : undefined;
	if (!isValidPid(pidValue)) {
		throw new Error("Failed to start playback: could not obtain a valid PID from ffplay");
	}
	session.pid = pidValue;
	session.status = "playing";
	session.startedAt = Date.now();
	await saveSession(session);
	await setCurrentSession(session.sessionId);
}

async function restartPlayback(
	session: SessionState,
	offset: number,
	pi: ExtensionAPI,
	signal: AbortSignal,
	cwd: string,
): Promise<void> {
	await stopPlayback(session, pi, cwd);
	session.status = "stopped";
	session.startedAt = undefined;
	session.offsetSeconds = clamp(offset, 0, session.duration);
	await saveSession(session);
	await startPlayback(session, session.activeVoice, session.speed, session.offsetSeconds, pi, signal, cwd);
}

function listSectionsText(sections: Section[]): string {
	return sections
		.map(
			(section) =>
				`${section.id.padEnd(7)} ${formatTime(section.startSeconds).padStart(6)} — ${section.text.slice(0, 140)}`,
		)
		.join("\n");
}

function formatBookmarks(bookmarks: Bookmark[]): string {
	if (!bookmarks.length) return "No bookmarks saved yet.";
	return bookmarks
		.slice()
		.sort((a, b) => a.offsetSeconds - b.offsetSeconds)
		.map((bookmark) => {
			const time = formatTime(bookmark.offsetSeconds);
			return `${bookmark.id}: ${time}${bookmark.label ? ` — ${bookmark.label}` : ""}`;
		})
		.join("\n");
}

function highlightSnippet(sections: Section[], currentSection: Section): string {
	const index = sections.findIndex((section) => section.id === currentSection.id);
	const start = Math.max(0, index - 1);
	const end = Math.min(sections.length, index + MAX_HIGHLIGHT_PARAGRAPHS);
	return sections
		.slice(start, end)
		.map((section) => {
			const marker = section.id === currentSection.id ? "[CURRENT] " : "";
			return `${marker}${section.text}`;
		})
		.join("\n\n");
}

async function stopActiveSession(pi: ExtensionAPI, cwd: string): Promise<void> {
	const currentSessionId = await getCurrentSessionId();
	if (!currentSessionId) return;
	try {
		const session = await loadSession(currentSessionId);
		await stopPlayback(session, pi, cwd);
		session.status = "stopped";
		session.startedAt = undefined;
		session.offsetSeconds = getCurrentOffset(session);
		await saveSession(session);
	} catch (error) {
		console.error("Failed to stop previous session", error);
	}
	await clearCurrentSession();
}

export default function kokoroTtsExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "read_document_aloud",
		label: "Read Document Aloud",
		description:
			"Read a document aloud using Kokoro TTS. Supports .docx, .pdf, .txt, and .md files, or fetch an article from a URL.",
		promptSnippet: "Read a document aloud using Kokoro TTS",
		promptGuidelines: [
			"Use this tool when the user says 'read this', 'read aloud', 'speak this', 'narrate this', or similar.",
			"Always resolve the full absolute path before calling this tool. When reading an online article, pass the full HTTP(S) URL instead.",
			"NEVER set the `voice` parameter based on the language the user spoke in. The tool detects the document language automatically and picks the correct voice. Only pass `voice` if the user explicitly requests a specific voice by name (e.g. 'use the Isabella voice').",
			"The tool starts playback in the background and returns immediately — audio plays while the conversation continues.",
			"The tool plays audio directly — do not try to open or play the file manually.",
			"For URLs, the tool fetches the article, converts it to text, and reads it aloud automatically.",
			"If the tool returns `needsVoiceSelection: true` in its details, forward the tool's message to the user WORD FOR WORD — do not rephrase, summarise, or translate it. The user can reply with a number (1–6). Resolve that number to the corresponding voice ID from the `availableVoices` list in the details, then call this tool again with `voice` set to that ID.",
		],
		parameters: ReadDocumentParamsSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			await ensureBaseDirectories();
			await stopActiveSession(pi, ctx.cwd);

			const sessionId = randomUUID();
			const sessionDir = join(SESSIONS_DIR, sessionId);
			await mkdir(sessionDir, { recursive: true });
			const textPath = join(sessionDir, "source.txt");
			const transcriptPath = join(sessionDir, "transcript.txt");

			let text: string;
			let articleTitle: string;
			let articleSegments: ArticleSegment[] | undefined;
			let source: SessionState["source"];

			if (isHttpUrl(params.path)) {
				const article = await createTempArticleFromUrl(params.path, signal);
				await copyFile(article.tempPath, textPath);
				await writeFile(transcriptPath, article.text, "utf8");
				text = article.text;
				articleTitle = article.title;
				articleSegments = article.segments;
				source = { type: "url", url: params.path };
			} else {
				text = await extractTextFromDocument(params.path, textPath, pi, signal, ctx.cwd);
				await writeFile(transcriptPath, text, "utf8");
				articleTitle = basename(params.path);
				source = { type: "file", path: params.path };
			}

			if (!text.trim()) {
				return {
					content: [{ type: "text", text: "No readable text found in the supplied document." }],
					isError: true,
				};
			}

			const sections = buildSections(text, articleSegments);
			const language = detectLanguage(text);
			const config = await readConfig();
			// params.voice is only set when the user explicitly names a voice.
			// Otherwise fall back to the user's configured default for this language.
			// params.voice wins always (explicit user request).
			// askEachTime bypasses defaults and forces the selection prompt.
			const resolvedVoice: Voice | undefined =
				params.voice ?? (config.askEachTime ? undefined : pickDefaultVoice(language, config));

			// No default configured — ask the user to choose before starting playback.
			if (!resolvedVoice) {
				const langName = LANGUAGE_NAMES[language] ?? language.toUpperCase();
				const voiceList = (VOICES as readonly Voice[])
					.map((v, i) => `${i + 1}. ${v} — ${VOICE_DESCRIPTIONS[v]}`)
					.join("\n");
				return {
					content: [
						{
							type: "text",
							text:
								`No default voice configured for ${langName}. Reply with a number to choose:\n\n${voiceList}\n\n` +
								`💡 Set a permanent default in **~/.kokoro-tts/config.json** to skip this question. See the README.`,
						},
					],
					details: {
						needsVoiceSelection: true,
						language,
						availableVoices: [...VOICES],
						textPath,
						sessionId,
					},
					isError: false,
				};
			}

			const defaultVoice = resolvedVoice;
			const summary = summarise(sections);
			const keyPoints = extractKeyPoints(sections);
			const textHash = createHash("sha256").update(text).digest("hex");

			const session: SessionState = {
				sessionId,
				title: articleTitle,
				source,
				textPath,
				transcriptPath,
				textHash,
				audio: {},
				audioMeta: {},
				activeVoice: defaultVoice,
				speed: DEFAULT_SPEED,
				duration: 0,
				offsetSeconds: 0,
				status: "stopped",
				language,
				summary,
				keyPoints,
				sections,
				bookmarks: [],
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};

			await saveSession(session);

			try {
				await startPlayback(session, defaultVoice, DEFAULT_SPEED, 0, pi, signal, ctx.cwd);
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `Failed to start playback: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					isError: true,
					details: { sessionId },
				};
			}

			const highlightSection = session.sections[0];
			const highlight = highlightSection
				? highlightSnippet(session.sections, highlightSection).slice(0, 480)
				: "";

			return {
				content: [
					{
						type: "text",
						text: `Started reading "${articleTitle}" with voice ${session.activeVoice} (${VOICE_DESCRIPTIONS[session.activeVoice]}). Use the control_reading_aloud tool to pause, resume, jump to sections, change voice or speed, request summaries, bookmarks, and more. Say "stop" to end playback.${highlight ? `\n\nCurrent focus:\n${highlight}` : ""}`,
					},
				],
				details: {
					sessionId,
					voice: session.activeVoice,
					language: session.language,
					textPath,
					summary,
					keyPoints,
				},
				isError: false,
			};
		},
	});

	pi.registerTool({
		name: "control_reading_aloud",
		label: "Control Reading",
		description:
			"Interactive controls for Kokoro TTS playback: pause/resume, seek, change voice/speed, bookmarks, summaries, and more.",
		promptSnippet: "Control Kokoro TTS playback",
		parameters: ControlParamsSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			await ensureBaseDirectories();
			const sessionId = params.sessionId ?? (await getCurrentSessionId());
			if (!sessionId) {
				return {
					content: [{ type: "text", text: "No active reading session." }],
					isError: true,
				};
			}

			let session: SessionState;
			try {
				session = await loadSession(sessionId);
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `Could not load session: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					isError: true,
				};
			}

			const currentOffset = getCurrentOffset(session);

			const respond = async (message: string) => {
				await saveSession(session);
				return {
					content: [{ type: "text", text: message }],
					details: { sessionId },
					isError: false,
				};
			};

			switch (params.command as ControlCommand) {
				case "pause": {
					if (session.status !== "playing") {
						return respond("Playback is already paused.");
					}
					session.offsetSeconds = currentOffset;
					session.status = "paused";
					session.startedAt = undefined;
					await pausePlayback(session, pi, ctx.cwd);
					return respond("Paused playback.");
				}
				case "resume": {
					if (session.status !== "paused") {
						return respond("Playback is not paused.");
					}
					session.startedAt = Date.now();
					session.status = "playing";
					session.offsetSeconds = currentOffset;
					await resumePlayback(session, pi, ctx.cwd);
					return respond("Resumed playback.");
				}
				case "rewind": {
					const amount = params.amount ?? 30;
					session.offsetSeconds = clamp(currentOffset - amount, 0, session.duration);
					await restartPlayback(session, session.offsetSeconds, pi, signal, ctx.cwd);
					return respond(`Rewound to ${formatTime(session.offsetSeconds)}.`);
				}
				case "fast_forward": {
					const amount = params.amount ?? 30;
					session.offsetSeconds = clamp(currentOffset + amount, 0, session.duration);
					await restartPlayback(session, session.offsetSeconds, pi, signal, ctx.cwd);
					return respond(`Fast-forwarded to ${formatTime(session.offsetSeconds)}.`);
				}
				case "jump_to_section": {
					if (!params.section) {
						return respond("Provide a section identifier or heading to jump to.");
					}
					const target = findSectionByIdentifier(session.sections, params.section);
					if (!target) {
						return respond(`Section "${params.section}" not found.`);
					}
					session.offsetSeconds = target.startSeconds;
					await restartPlayback(session, session.offsetSeconds, pi, signal, ctx.cwd);
					return respond(`Jumped to ${target.id} at ${formatTime(target.startSeconds)}.`);
				}
				case "set_speed": {
					const rawSpeed = params.speed ?? params.amount ?? DEFAULT_SPEED;
					const speed = clamp(rawSpeed, 0.5, 2.5);
					session.speed = speed;
					session.offsetSeconds = currentOffset;
					await restartPlayback(session, session.offsetSeconds, pi, signal, ctx.cwd);
					return respond(`Playback speed set to ${speed.toFixed(2)}x.`);
				}
				case "set_voice": {
					const voice = params.voice;
					if (!voice) {
						return respond("Specify a voice to switch to.");
					}
					session.offsetSeconds = currentOffset;
					await ensureAudio(session, voice, pi, signal, ctx.cwd);
					session.activeVoice = voice;
					await restartPlayback(session, session.offsetSeconds, pi, signal, ctx.cwd);
					return respond(`Voice switched to ${voice} (${VOICE_DESCRIPTIONS[voice]}).`);
				}
				case "bookmark": {
					const section = findSectionAtOffset(session.sections, currentOffset);
					const bookmark: Bookmark = {
						id: `bm-${session.bookmarks.length + 1}`,
						label: params.label,
						offsetSeconds: currentOffset,
						sectionId: section?.id,
						createdAt: Date.now(),
					};
					session.bookmarks.push(bookmark);
					return respond(
						`Added bookmark at ${formatTime(currentOffset)}${params.label ? ` (${params.label})` : ""}.`,
					);
				}
				case "list_bookmarks": {
					return respond(formatBookmarks(session.bookmarks));
				}
				case "list_sections": {
					return respond(listSectionsText(session.sections));
				}
				case "show_highlight": {
					const section = findSectionAtOffset(session.sections, currentOffset);
					if (!section) {
						return respond("Unable to determine current section.");
					}
					return respond(highlightSnippet(session.sections, section));
				}
				case "summary": {
					const summary = `Summary: ${session.summary}\n\nKey points:\n${session.keyPoints.map((point, idx) => `${idx + 1}. ${point}`).join("\n") || "(none)"}`;
					return respond(summary);
				}
				case "status": {
					const message = `Status: ${session.status}\nPosition: ${formatTime(currentOffset)} / ${formatTime(session.duration)}\nVoice: ${session.activeVoice} (${VOICE_DESCRIPTIONS[session.activeVoice]})\nSpeed: ${session.speed.toFixed(2)}x\nLanguage: ${session.language}\nCached voices: ${Object.keys(session.audio).join(", ") || "none"}`;
					return respond(message);
				}
				case "transcript": {
					const transcript = await readFile(session.transcriptPath, "utf8");
					const excerpt = transcript.length > 2000 ? `${transcript.slice(0, 2000)}…` : transcript;
					return respond(`Transcript preview:\n${excerpt}`);
				}
				default:
					return respond("Unsupported control command.");
			}
		},
	});

	pi.registerTool({
		name: "stop_reading_aloud",
		label: "Stop Reading",
		description: "Stop any document currently being read aloud.",
		promptSnippet: "Stop TTS playback",
		promptGuidelines: [
			"Use this when the user says 'stop', 'stop reading', 'shut up', 'silence', 'enough', or similar.",
		],
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const sessionId = await getCurrentSessionId();
			if (!sessionId) {
				return {
					content: [{ type: "text", text: "Nothing is currently playing." }],
					isError: false,
				};
			}

			try {
				const session = await loadSession(sessionId);
				session.offsetSeconds = getCurrentOffset(session);
				await stopPlayback(session, pi, ctx.cwd);
				session.status = "stopped";
				session.startedAt = undefined;
				await saveSession(session);
				await clearCurrentSession();
				return {
					content: [{ type: "text", text: "Stopped playback." }],
					isError: false,
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `Failed to stop playback: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					isError: true,
				};
			}
		},
	});
}
