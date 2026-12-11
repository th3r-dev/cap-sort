import { App, FileSystemAdapter, MarkdownView, Notice, Plugin, PluginSettingTab, normalizePath, requestUrl, type SettingDefinitionItem } from "obsidian";
import { openCapture, record, type Recording } from "./capture.ts";
import { electronRemote, fs } from "./node.ts";
import { LINKS, PickerModal, iconLink, type Choice, type Helper } from "./picker.ts";
import { TempRecording, recover, type Patch } from "./store.ts";
import { FORMATS, errText, fileName, formatElapsed, helperName, writeTar, type Format, type Remote } from "./util.ts";

export interface Settings { folder: string; showCursor: boolean; mic: boolean; systemAudio: boolean; fps: number; embed: boolean; format: Format; mp3: boolean; tar: boolean }
const DEFAULTS: Settings = { folder: "Recordings", showCursor: true, mic: true, systemAudio: true, fps: 30, embed: true, format: "mp4", mp3: false, tar: false };

/** Release that holds the prebuilt cursor helpers (built by .github/workflows/helper.yml). */
const HELPER_RELEASE = "https://github.com/th3r-dev/cap-sort/releases/download/helper-v0.1.0";

export default class CapSort extends Plugin {
	declare settings: Settings;
	private rec?: Recording;
	private temp?: TempRecording;
	private tarNext = false;
	private statusEl?: HTMLElement;
	private timer?: number;
	private ribbon!: HTMLElement;
	/** Undoes the hover preview: listeners on the ribbon and status bar, and the popup if it's open. */
	private unpreview: (() => void)[] = [];

	async onload() {
		const saved = (await this.loadData()) as Partial<Settings> | null;
		this.settings = { ...DEFAULTS, ...saved };
		this.addSettingTab(new CapSortSettings(this.app, this));
		this.ribbon = this.addRibbonIcon("video", "Start recording", () => {
			if (this.rec) void this.stop();
			else this.pick();
		});
		this.addCommand({ id: "start", name: "Start recording…", checkCallback: (check) => !this.rec && (check || this.pick(), true) });
		this.app.workspace.onLayoutReady(() => void this.recover());
		this.addCommand({ id: "stop", name: "Stop recording", checkCallback: (check) => !!this.rec && (check || void this.stop(), true) });
	}

	onunload() {
		if (this.rec) void this.stop();
	}

	private pick() {
		let remote: Remote;
		try { remote = electronRemote(); } catch (e) { new Notice(errText(e)); return; }
		new PickerModal(this.app, remote, this.settings, this.helper(), (c) => {
			this.start(remote, c).catch((e: unknown) => {
				this.cleanup();
				new Notice(`Recording failed: ${errText(e)}`);
			});
		}).open();
	}

	private async start(remote: Remote, c: Choice) {
		const helper = this.helper();
		const audioOnly = c.format === "mp3";
		const cap = await openCapture(remote, c.source, {
			fps: this.settings.fps, mic: c.mic, systemAudio: c.systemAudio, rect: c.rect, preview: c.preview, audioOnly,
			// Chromium always draws the cursor; only the helper can leave it out.
			helper: !audioOnly && !c.showCursor && helper.exists() ? helper.path : undefined,
		});
		cap.warnings.forEach((w) => new Notice(w));
		const hasAudio = cap.stream.getAudioTracks().length > 0;
		if (audioOnly && !hasAudio) {
			cap.stop();
			throw new Error("there's no audio to record. Turn on the microphone or system audio.");
		}
		const mp3 = !audioOnly && c.mp3 && hasAudio; // "MP3 too" splits a video; an MP3 recording is already one
		if (!audioOnly && c.mp3 && !mp3) new Notice("No audio to save as MP3: the microphone and system audio are both off.");
		const temp = await TempRecording.start(this.app.vault.adapter, this.patch, this.tmpDir(), {
			base: fileName(new Date()), folder: normalizePath(this.settings.folder || "/"), format: c.format, mp3, startedAt: Date.now(),
		});
		temp.onError = (e) => new Notice(`cap-sort can't write the recording: ${errText(e)}`);
		try {
			this.rec = await record(cap, this.settings.fps, { format: c.format, mp3 }, { video: (b) => temp.writeVideo(b), audio: (b) => temp.writeAudio(b) });
		} catch (e) {
			cap.stop();
			await temp.discard();
			throw e;
		}
		this.temp = temp;
		this.tarNext = c.tar;
		void cap.ended.then(() => { if (this.rec) void this.stop(); }); // window closed, display unplugged

		const t0 = Date.now();
		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("cap-sort-status", "mod-clickable");
		this.statusEl.setAttr("aria-label", "Stop recording");
		this.statusEl.onclick = () => void this.stop();
		this.statusEl.createSpan("cap-sort-dot");
		const time = this.statusEl.createSpan();
		this.ribbon.addClass("cap-sort-recording");
		this.ribbon.setAttr("aria-label", "Stop recording");
		if (!audioOnly) {
			const video = new MediaStream(cap.stream.getVideoTracks()); // no audio, so the preview can't echo
			this.hoverPreview(this.ribbon, video);
			this.hoverPreview(this.statusEl, video);
		}
		const tick = () => time.setText(`REC ${formatElapsed(Date.now() - t0)}`);
		tick();
		this.timer = window.setInterval(tick, 1000);
	}

	private async stop() {
		const rec = this.rec, temp = this.temp, tar = this.tarNext;
		if (!rec || !temp) return;
		this.cleanup();
		try {
			let early: unknown;
			const ms = await rec.stop().catch((e: unknown) => { early = e; return undefined; });
			const paths = await temp.finish(ms); // an encoder failure still keeps what came before it
			if (tar) await this.packOrWarn(paths);
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (this.settings.embed && view) view.editor.replaceSelection(paths.map((p) => `${p.endsWith(".tar") ? "" : "!"}[[${p}]]\n`).join(""));
			new Notice(early ? `Recording stopped early (${errText(early)}). Saved ${paths.join(" and ")}` : `Saved ${paths.join(" and ")}`);
		} catch (e) {
			new Notice(`Couldn't save recording: ${errText(e)}`);
		}
	}

	/** Recordings live here while they run; see src/store.ts. */
	private tmpDir = () => normalizePath(`${this.manifest.dir}/tmp`);

	private async recover() {
		try {
			const paths = await recover(this.app.vault.adapter, this.patch, this.tmpDir());
			if (paths.length && this.settings.tar) await this.packOrWarn(paths);
			if (paths.length) new Notice(`cap-sort recovered an unfinished recording: ${paths.join(", ")}`, 0);
		} catch (e) {
			new Notice(`cap-sort couldn't recover an unfinished recording: ${errText(e)}`);
		}
	}

	/** Writes the WebM duration in place: 8 bytes at a known offset, so a 3-hour file is never read back. */
	private patch: Patch = async (path, offset, bytes) => {
		const base = (this.app.vault.adapter as FileSystemAdapter).getBasePath();
		const file = await fs().promises.open(`${base}/${path}`, "r+");
		try { await file.write(bytes, 0, bytes.length, offset); } finally { await file.close(); }
	};

	/** Adds the .tar to `paths` on success. The recording is already saved, so a failure only warns. */
	private async packOrWarn(paths: string[]) {
		try {
			paths.push(await this.pack(paths));
		} catch (e) {
			new Notice(`Saved ${paths.join(" and ")}, but couldn't make the .tar: ${errText(e)}`);
		}
	}

	/**
	 * Packs the saved files into `<first file>.tar` beside them and returns its vault path.
	 * ponytail: a recovered recording follows the current "Tar too" setting, not the picker choice it was started with.
	 */
	private async pack(paths: string[]): Promise<string> {
		const base = (this.app.vault.adapter as FileSystemAdapter).getBasePath();
		const tar = paths[0].replace(/\.[^./]+$/, ".tar");
		await writeTar(fs(), `${base}/${tar}`, paths.map((p) => `${base}/${p}`));
		return tar;
	}

	/** While recording, hovering an action icon shows what is being captured. */
	private hoverPreview(el: HTMLElement, stream: MediaStream) {
		let pop: HTMLElement | undefined;
		const hide = () => { pop?.remove(); pop = undefined; };
		const show = () => {
			hide();
			pop = activeDocument.body.createDiv("cap-sort-preview");
			const video = pop.createEl("video", { attr: { muted: "", autoplay: "", playsinline: "" } });
			video.muted = true;
			video.srcObject = stream;
			pop.createSpan({ cls: "cap-sort-preview-badge", text: "REC" });
			// Right of icons on the left side (ribbon), above icons on the right (status bar).
			const r = el.getBoundingClientRect();
			const left = r.left < window.innerWidth / 2;
			pop.toggleClass("is-above", !left);
			pop.setCssProps(left
				? { "--cap-sort-px": `${r.right + 8}px`, "--cap-sort-py": `${Math.max(8, r.top)}px` }
				: { "--cap-sort-px": `${window.innerWidth - r.right}px`, "--cap-sort-py": `${window.innerHeight - r.top + 8}px` });
		};
		el.addEventListener("mouseenter", show);
		el.addEventListener("mouseleave", hide);
		this.unpreview.push(() => {
			el.removeEventListener("mouseenter", show);
			el.removeEventListener("mouseleave", hide);
			hide();
		});
	}

	/** The cursor helper lives next to main.js in bin/, downloaded on first use. */
	private helper(): Helper {
		const adapter = this.app.vault.adapter as FileSystemAdapter;
		const name = helperName(process.platform, process.arch);
		const dir = `${adapter.getBasePath()}/${this.manifest.dir}/bin`;
		const path = `${dir}/${name}`;
		return {
			path,
			exists: () => fs().existsSync(path),
			download: async () => {
				const res = await requestUrl({ url: `${HELPER_RELEASE}/${name}` });
				fs().mkdirSync(dir, { recursive: true });
				fs().writeFileSync(path, new Uint8Array(res.arrayBuffer), { mode: 0o755 });
			},
		};
	}

	private cleanup() {
		this.rec = undefined;
		this.temp = undefined;
		this.unpreview.splice(0).forEach((f) => f());
		window.clearInterval(this.timer);
		this.statusEl?.remove();
		this.statusEl = undefined;
		this.ribbon.removeClass("cap-sort-recording");
		this.ribbon.setAttr("aria-label", "Start recording");
	}
}

/** Declarative settings, so they show up in Obsidian's settings search. Values live in plugin.settings. */
class CapSortSettings extends PluginSettingTab {
	constructor(app: App, private plugin: CapSort) { super(app, plugin); }

	getSettingDefinitions(): SettingDefinitionItem[] {
		// Cursor, frame rate and "MP3 too" only mean something when there is video, as in the picker.
		const video = () => this.plugin.settings.format !== "mp3";
		return [
			// Where a recording goes.
			{ name: "Folder", desc: "Created if missing.", control: { type: "text", key: "folder", placeholder: "Recordings", defaultValue: DEFAULTS.folder } },
			{ name: "Embed in note", desc: "Adds ![[recording]] at the cursor when you stop.", control: { type: "toggle", key: "embed", defaultValue: DEFAULTS.embed } },
			{
				// What the picker starts with. Same names as the picker's own controls.
				type: "group",
				heading: "Picker defaults",
				items: [
					{ name: "Format", desc: "MP4 plays everywhere and is lightest on the CPU. WebM files are smaller. MP3 is sound only.", control: { type: "dropdown", key: "format", options: FORMATS, defaultValue: DEFAULTS.format } },
					{ name: "Frame rate", visible: video, control: { type: "dropdown", key: "fps", options: { "15": "15 fps", "30": "30 fps", "60": "60 fps" }, defaultValue: String(DEFAULTS.fps) } },
					{ name: "Cursor", desc: "Turning it off downloads a small helper once.", visible: video, control: { type: "toggle", key: "showCursor", defaultValue: DEFAULTS.showCursor } },
					{ name: "Microphone", control: { type: "toggle", key: "mic", defaultValue: DEFAULTS.mic } },
					{ name: "System audio", desc: "Sound from apps. macOS 13+ and Windows.", control: { type: "toggle", key: "systemAudio", defaultValue: DEFAULTS.systemAudio } },
					{ name: "MP3 too", desc: "Saves the sound as an MP3 next to a silent video, in one folder.", visible: video, control: { type: "toggle", key: "mp3", defaultValue: DEFAULTS.mp3 } },
					{ name: "Tar too", desc: "Also packs the recording into one .tar file next to it.", control: { type: "toggle", key: "tar", defaultValue: DEFAULTS.tar } },
				],
			},
			{
				type: "group",
				heading: "Support",
				items: [{
					name: "cap-sort is free and open source",
					desc: "Report bugs on GitHub. Sponsoring keeps it maintained.",
					render: (setting) => {
						setting.controlEl.addClass("cap-sort-links");
						iconLink(setting.controlEl, "github", "GitHub", LINKS.github);
						iconLink(setting.controlEl, "heart", "Sponsor", LINKS.sponsor, "is-sponsor");
					},
				}],
			},
		];
	}

	// The frame-rate dropdown works in strings; settings keep a number.
	getControlValue(key: string): unknown {
		const value = this.plugin.settings[key as keyof Settings];
		return key === "fps" ? String(value) : value;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const s = this.plugin.settings as unknown as Record<string, unknown>;
		s[key] = key === "fps" ? Number(value) : key === "folder" ? String(value).trim() : value;
		await this.plugin.saveData(this.plugin.settings);
		if (key === "format") this.update(); // re-evaluates which rows are visible
	}
}
