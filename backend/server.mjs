import { createServer } from 'node:http';
import { formidable } from 'formidable';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	access,
	readdir,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
	copyFile
} from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs';

const PORT = Number(process.env.PORT || 3000);
const WAVEFORM_POINTS = 1200;
const activeExports = new Map();
const exportStatuses = new Map();
let cachedFfmpegEncodersPromise = null;
let cachedHardwareEncoderPromise = null;

function normalizeEncodingProfile(rawProfile) {
	const profile = rawProfile && typeof rawProfile === 'object' ? rawProfile : {};
	const speedRaw = String(profile.speed || 'balanced').toLowerCase();
	const speed = speedRaw === 'fast' || speedRaw === 'quality' ? speedRaw : 'balanced';
	const preferHardware =
		speedRaw === 'hardware_fast' || speedRaw === 'gpu_fast' || Boolean(profile.preferHardware);

	if (speed === 'fast') {
		return {
			speed,
			audioCodec: 'aac',
			preset: 'superfast',
			crf: 27,
			preferHardware
		};
	}

	if (speed === 'quality') {
		return {
			speed,
			audioCodec: 'aac',
			preset: 'medium',
			crf: 20,
			preferHardware
		};
	}

	return {
		speed: 'balanced',
		audioCodec: 'aac',
		preset: 'veryfast',
		crf: 23,
		preferHardware
	};
}

async function getAvailableFfmpegEncoders() {
	if (!cachedFfmpegEncodersPromise) {
		cachedFfmpegEncodersPromise = (async () => {
			try {
				const { stdout, stderr } = await runProcess('ffmpeg', ['-hide_banner', '-encoders']);
				const encoderOutput = `${stdout || ''}\n${stderr || ''}`;
				const encoders = new Set();
				for (const line of encoderOutput.split('\n')) {
					const match = line.match(/^\s*[A-Z\.]{6}\s+([^\s]+)/);
					if (!match?.[1]) continue;
					encoders.add(match[1].trim());
				}
				return encoders;
			} catch {
				return new Set();
			}
		})();
	}
	return cachedFfmpegEncodersPromise;
}

function hasNvidiaDevice() {
	const env = String(process.env.NVIDIA_VISIBLE_DEVICES || '').toLowerCase().trim();
	if (env && env !== 'none' && env !== 'void') {
		return true;
	}
	return fs.existsSync('/dev/nvidiactl') || fs.existsSync('/dev/nvidia0');
}

function hasDriDevice() {
	return fs.existsSync('/dev/dri/renderD128') || fs.existsSync('/dev/dri/card0');
}

async function canEncodeWithHardware(encoderName) {
	const args = [
		'-hide_banner',
		'-loglevel',
		'error',
		'-f',
		'lavfi',
		'-i',
		'color=c=black:s=16x16:r=1',
		'-frames:v',
		'1',
		'-an',
		'-c:v',
		encoderName
	];
	if (encoderName === 'h264_nvenc') {
		args.push('-preset', 'p4', '-cq', '30', '-b:v', '0');
	} else if (encoderName === 'h264_qsv') {
		args.push('-preset', 'faster', '-global_quality', '30');
	} else if (encoderName === 'h264_videotoolbox') {
		args.push('-b:v', '1000k', '-allow_sw', '1', '-realtime', '0');
	}
	args.push('-f', 'null', '-');

	try {
		await runProcess('ffmpeg', args);
		return true;
	} catch {
		return false;
	}
}

async function getWorkingHardwareEncoder() {
	if (!cachedHardwareEncoderPromise) {
		cachedHardwareEncoderPromise = (async () => {
			const encoders = await getAvailableFfmpegEncoders();
			const candidates = [];
			if (encoders.has('h264_nvenc') && hasNvidiaDevice()) {
				candidates.push('h264_nvenc');
			}
			if (encoders.has('h264_qsv') && hasDriDevice()) {
				candidates.push('h264_qsv');
			}
			if (process.platform === 'darwin' && encoders.has('h264_videotoolbox')) {
				candidates.push('h264_videotoolbox');
			}

			for (const candidate of candidates) {
				if (await canEncodeWithHardware(candidate)) {
					return candidate;
				}
			}
			return null;
		})();
	}
	return cachedHardwareEncoderPromise;
}

async function appendVideoEncodingArgs(ffmpegArgs, { durationSeconds, fps, encodingProfile }) {
	const opts = normalizeEncodingProfile(encodingProfile);
	const hardwareEncoder = opts.preferHardware ? await getWorkingHardwareEncoder() : null;

	ffmpegArgs.push(
		'-t',
		String(Math.max(0.1, Number(durationSeconds || 0.1)))
	);

	if (hardwareEncoder === 'h264_nvenc') {
		ffmpegArgs.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', String(opts.crf), '-b:v', '0');
	} else if (hardwareEncoder === 'h264_qsv') {
		ffmpegArgs.push(
			'-c:v',
			'h264_qsv',
			'-preset',
			opts.speed === 'quality' ? 'medium' : 'faster',
			'-global_quality',
			String(opts.crf)
		);
	} else if (hardwareEncoder === 'h264_videotoolbox') {
		ffmpegArgs.push(
			'-c:v',
			'h264_videotoolbox',
			'-b:v',
			opts.speed === 'quality' ? '8000k' : '6000k',
			'-allow_sw',
			'1',
			'-realtime',
			'0'
		);
	} else {
		ffmpegArgs.push('-c:v', 'libx264', '-preset', opts.preset, '-crf', String(opts.crf));
	}

	ffmpegArgs.push(
		'-pix_fmt',
		'yuv420p',
		'-fps_mode',
		'cfr',
		'-r',
		String(Math.max(1, Number(fps || 30))),
		'-movflags',
		'+faststart'
	);

	return opts;
}

function sendJson(res, status, payload) {
	res.writeHead(status, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(payload));
}

function getMimeType(filePath) {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case '.mp3':
			return 'audio/mpeg';
		case '.wav':
			return 'audio/wav';
		case '.ogg':
			return 'audio/ogg';
		case '.mp4':
			return 'video/mp4';
		case '.webm':
			return 'video/webm';
		case '.png':
			return 'image/png';
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.gif':
			return 'image/gif';
		case '.webp':
			return 'image/webp';
		default:
			return 'application/octet-stream';
	}
}

function notImplemented(res, route) {
	sendJson(res, 501, {
		error: 'NOT_IMPLEMENTED',
		route,
		message:
			'This endpoint is a Phase 2 scaffold. Implement provider-specific media/export logic here.'
	});
}

function parseJsonBody(req) {
	return new Promise((resolve, reject) => {
		let raw = '';
		req.on('data', (chunk) => {
			raw += chunk;
		});
		req.on('end', () => {
			if (!raw) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(raw));
			} catch (error) {
				reject(error);
			}
		});
		req.on('error', reject);
	});
}

function runProcess(command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, options);
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (data) => {
			stdout += data.toString();
		});
		child.stderr.on('data', (data) => {
			stderr += data.toString();
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve({ stdout, stderr });
				return;
			}
			reject(new Error(stderr || `${command} exited with code ${code}`));
		});
	});
}

function runProcessBinary(command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, options);
		const chunks = [];
		let stderr = '';
		child.stdout.on('data', (data) => {
			chunks.push(Buffer.from(data));
		});
		child.stderr.on('data', (data) => {
			stderr += data.toString();
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve({ stdout: Buffer.concat(chunks), stderr });
				return;
			}
			reject(new Error(stderr || `${command} exited with code ${code}`));
		});
	});
}

async function fileExists(path) {
	try {
		await access(path, fsConstants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function ensureParentDir(filePath) {
	const dir = path.dirname(filePath);
	await mkdir(dir, { recursive: true });
}

function decodeMaybeEncodedPath(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function normalizeMediaInputPath(inputPath) {
	let candidate = String(inputPath || '').trim();
	if (!candidate) return '';

	// Accept `file://...` URLs
	if (candidate.startsWith('file://')) {
		try {
			candidate = fileURLToPath(candidate);
		} catch {
			// Keep original if parsing fails.
		}
	}

	// Accept stream URLs and extract raw file path.
	if (
		candidate.startsWith('/api/files/stream?') ||
		candidate.startsWith('http://') ||
		candidate.startsWith('https://')
	) {
		try {
			const url = candidate.startsWith('http')
				? new URL(candidate)
				: new URL(candidate, 'http://localhost');
			const extractedPath = url.searchParams.get('path');
			if (extractedPath) {
				candidate = extractedPath;
			}
		} catch {
			// Keep original if URL parsing fails.
		}
	}

	return decodeMaybeEncodedPath(candidate);
}

async function resolveFirstExistingInputPath(inputPaths) {
	for (const inputPath of inputPaths || []) {
		const normalized = normalizeMediaInputPath(inputPath);
		if (!normalized) continue;

		if (await fileExists(normalized)) {
			return normalized;
		}

		// Some web paths are persisted with a leading slash while the file is workspace-relative.
		if (normalized.startsWith('/')) {
			const withoutLeadingSlash = normalized.slice(1);
			if (withoutLeadingSlash && (await fileExists(withoutLeadingSlash))) {
				return withoutLeadingSlash;
			}
		}
	}

	return null;
}

function escapeFfmpegConcatPath(filePath) {
	return filePath.replace(/'/g, "'\\''");
}

async function buildConcatInputFromFrames(imgsFolder, totalDurationSeconds) {
	const entries = await readdir(imgsFolder, { withFileTypes: true });
	const numericFrames = entries
		.filter((entry) => entry.isFile() && /^\d+\.png$/i.test(entry.name))
		.map((entry) => {
			const index = Number.parseInt(entry.name.replace(/\.png$/i, ''), 10);
			return { name: entry.name, index };
		})
		.filter((frame) => Number.isFinite(frame.index) && frame.index >= 0)
		.sort((a, b) => a.index - b.index);

	if (numericFrames.length === 0) {
		throw new Error(`No numeric PNG frames found in ${imgsFolder}`);
	}

	const totalMs = Math.max(100, Math.round(totalDurationSeconds * 1000));
	const lines = [];

	for (let i = 0; i < numericFrames.length; i++) {
		const current = numericFrames[i];
		const next = numericFrames[i + 1];
		const filePath = path.join(imgsFolder, current.name);
		lines.push(`file '${escapeFfmpegConcatPath(filePath)}'`);

		const nextIndex = next ? next.index : totalMs;
		const frameMs = Math.max(1, nextIndex - current.index);
		lines.push(`duration ${(frameMs / 1000).toFixed(6)}`);
	}

	// Required by concat demuxer to apply the final duration.
	const lastFramePath = path.join(imgsFolder, numericFrames[numericFrames.length - 1].name);
	lines.push(`file '${escapeFfmpegConcatPath(lastFramePath)}'`);

	const concatFile = path.join(
		os.tmpdir(),
		`qc_export_frames_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`
	);
	await writeFile(concatFile, `${lines.join('\n')}\n`, 'utf8');
	return concatFile;
}

function toSecondsString(ms) {
	return (Math.max(0, Number(ms || 0)) / 1000).toFixed(3);
}

function normalizeHexColor(value, fallback = '#FFFFFF') {
	const str = String(value || '').trim();
	const match = /^#([0-9a-fA-F]{6})$/.exec(str);
	return match ? `#${match[1].toUpperCase()}` : fallback;
}

function hexToAssColor(value, alpha = 0x00) {
	const hex = normalizeHexColor(value, '#FFFFFF').replace('#', '');
	const r = hex.slice(0, 2);
	const g = hex.slice(2, 4);
	const b = hex.slice(4, 6);
	const a = Math.max(0, Math.min(255, Number(alpha || 0)))
		.toString(16)
		.padStart(2, '0')
		.toUpperCase();
	return `&H${a}${b}${g}${r}&`;
}

function toAssTimestamp(ms) {
	const totalMs = Math.max(0, Math.round(Number(ms || 0)));
	const hours = Math.floor(totalMs / 3600000);
	const minutes = Math.floor((totalMs % 3600000) / 60000);
	const seconds = Math.floor((totalMs % 60000) / 1000);
	const centiseconds = Math.floor((totalMs % 1000) / 10);
	return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centiseconds).padStart(2, '0')}`;
}

function escapeAssText(text) {
	return String(text || '')
		.replace(/\r/g, '')
		.replace(/\\/g, '\\\\')
		.replace(/\n/g, '\\N')
		.replace(/\{/g, '\\{')
		.replace(/\}/g, '\\}');
}

function sanitizeAssStyleName(name) {
	return String(name || 'Default')
		.replace(/[^a-zA-Z0-9_\-]/g, '_')
		.slice(0, 48) || 'Default';
}

function sanitizeFontName(name) {
	return String(name || 'Noto Sans').replace(/,/g, ' ').trim() || 'Noto Sans';
}

function escapeFilterPath(value) {
	return String(value || '')
		.replace(/\\/g, '/')
		.replace(/:/g, '\\:')
		.replace(/'/g, "\\'")
		.replace(/,/g, '\\,')
		.replace(/\[/g, '\\[')
		.replace(/\]/g, '\\]');
}

async function resolveInputPathOrThrow(inputPath, label = 'input') {
	const normalized = normalizeMediaInputPath(inputPath);
	if (!normalized) {
		throw new Error(`Missing ${label} path`);
	}

	if (await fileExists(normalized)) {
		return normalized;
	}

	if (normalized.startsWith('/')) {
		const withoutLeadingSlash = normalized.slice(1);
		if (withoutLeadingSlash && (await fileExists(withoutLeadingSlash))) {
			return withoutLeadingSlash;
		}
	}

	throw new Error(`${label} path does not exist: ${normalized}`);
}

async function buildAssSubtitleFileFromPlan(renderPlan, width, height, durationMs) {
	const events = Array.isArray(renderPlan?.subtitleEvents) ? renderPlan.subtitleEvents : [];
	if (events.length === 0) return null;

	const stylesByTarget = renderPlan?.subtitleStyles && typeof renderPlan.subtitleStyles === 'object'
		? renderPlan.subtitleStyles
		: {};

	const styleMap = new Map();
	const styleLines = [];
	const dialogueLines = [];

	for (const event of events) {
		const styleKey = sanitizeAssStyleName(event?.target || 'Default');
		if (!styleMap.has(styleKey)) {
			const sourceStyle = stylesByTarget[event?.target] || {};
			const fontFamily = sanitizeFontName(sourceStyle.fontFamily);
			const fontSize = Math.max(8, Number(sourceStyle.fontSize || 60));
			const primary = hexToAssColor(sourceStyle.textColor, 0x00);
			const outlineColor = hexToAssColor(sourceStyle.outlineColor, 0x00);
			const outlineWidth = Math.max(0, Number(sourceStyle.outlineWidth || 0));
			const shadow = Math.max(0, Number(sourceStyle.shadowSize || 0));
			const bold = sourceStyle.bold ? -1 : 0;
			const italic = sourceStyle.italic ? -1 : 0;
			const spacing = Number(sourceStyle.letterSpacing || 0);

			styleMap.set(styleKey, {
				posX: Math.max(0, Math.min(width, Math.round(Number(sourceStyle.posX || width / 2)))),
				posY: Math.max(0, Math.min(height, Math.round(Number(sourceStyle.posY || height / 2))))
			});
			styleLines.push(
				`Style: ${styleKey},${fontFamily},${fontSize},${primary},${primary},${outlineColor},&H64000000&,${bold},${italic},0,0,100,100,${spacing},0,1,${outlineWidth},${shadow},5,10,10,10,1`
			);
		}

		const text = escapeAssText(event?.text || '');
		if (!text) continue;

		const startMs = Math.max(0, Math.round(Number(event?.startMs || 0)));
		const endMs = Math.min(
			durationMs,
			Math.max(startMs + 1, Math.round(Number(event?.endMs || startMs + 1)))
		);
		const eventDuration = Math.max(1, endMs - startMs);
		const fadeIn = Math.max(
			0,
			Math.min(Math.round(Number(event?.fadeInMs || 0)), Math.floor(eventDuration / 2))
		);
		const fadeOut = Math.max(
			0,
			Math.min(Math.round(Number(event?.fadeOutMs || 0)), Math.floor(eventDuration / 2))
		);
		const stylePos = styleMap.get(styleKey) || { posX: Math.round(width / 2), posY: Math.round(height / 2) };
		let tags = `\\an5\\pos(${stylePos.posX},${stylePos.posY})`;
		if (fadeIn > 0 || fadeOut > 0) {
			tags += `\\fad(${fadeIn},${fadeOut})`;
		}

		const layer = Math.max(0, Math.round(Number(event?.layer || 0)));
		dialogueLines.push(
			`Dialogue: ${layer},${toAssTimestamp(startMs)},${toAssTimestamp(endMs)},${styleKey},,0,0,0,,{${tags}}${text}`
		);
	}

	if (dialogueLines.length === 0) return null;

	const assContent = [
		'[Script Info]',
		'ScriptType: v4.00+',
		'WrapStyle: 2',
		'ScaledBorderAndShadow: yes',
		`PlayResX: ${Math.round(width)}`,
		`PlayResY: ${Math.round(height)}`,
		'',
		'[V4+ Styles]',
		'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
		...styleLines,
		'',
		'[Events]',
		'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
		...dialogueLines,
		''
	].join('\n');

	const assPath = path.join(
		os.tmpdir(),
		`qc_export_subs_${Date.now()}_${Math.random().toString(36).slice(2)}.ass`
	);
	await writeFile(assPath, assContent, 'utf8');
	return assPath;
}

async function buildNativeRenderFfmpegArgs({
	renderPlan,
	fps,
	durationSeconds,
	startTimeSeconds,
	audios,
	encodingProfile
}) {
	const width = Math.max(2, Number(renderPlan?.width || 1920));
	const height = Math.max(2, Number(renderPlan?.height || 1080));
	const durationMs = Math.max(100, Math.round(Number(renderPlan?.durationMs || durationSeconds * 1000)));
	const rawSegments = Array.isArray(renderPlan?.videoSegments) ? renderPlan.videoSegments : [];

	const sortedSegments = rawSegments
		.map((segment) => ({
			type: segment?.type,
			path: segment?.path,
			timelineStartMs: Math.max(0, Math.round(Number(segment?.timelineStartMs || 0))),
			sourceStartMs: Math.max(0, Math.round(Number(segment?.sourceStartMs || 0))),
			durationMs: Math.max(0, Math.round(Number(segment?.durationMs || 0)))
		}))
		.filter((segment) => segment.durationMs > 0)
		.sort((a, b) => a.timelineStartMs - b.timelineStartMs);

	const normalizedSegments = [];
	let cursor = 0;

	for (const segment of sortedSegments) {
		const segStart = Math.max(0, Math.min(durationMs, segment.timelineStartMs));
		const segEnd = Math.max(segStart, Math.min(durationMs, segStart + segment.durationMs));
		if (segEnd <= segStart) continue;

		if (segStart > cursor) {
			normalizedSegments.push({
				type: 'color',
				durationMs: segStart - cursor,
				sourceStartMs: 0
			});
			cursor = segStart;
		}

		if (segEnd <= cursor) continue;
		const trimMs = Math.max(0, cursor - segStart);
		normalizedSegments.push({
			type: segment.type,
			path: segment.path,
			sourceStartMs: segment.sourceStartMs + trimMs,
			durationMs: segEnd - cursor
		});
		cursor = segEnd;
		if (cursor >= durationMs) break;
	}

	if (cursor < durationMs) {
		normalizedSegments.push({
			type: 'color',
			durationMs: durationMs - cursor,
			sourceStartMs: 0
		});
	}

	if (normalizedSegments.length === 0) {
		normalizedSegments.push({
			type: 'color',
			durationMs,
			sourceStartMs: 0
		});
	}

	const ffmpegArgs = ['-y', '-stats'];
	const filterParts = [];
	const inputLabels = [];
	let inputIndex = 0;

	for (let i = 0; i < normalizedSegments.length; i++) {
		const segment = normalizedSegments[i];
		const label = `v${i}`;
		inputLabels.push(`[${label}]`);

		if (segment.type === 'color') {
			ffmpegArgs.push(
				'-f',
				'lavfi',
				'-t',
				toSecondsString(segment.durationMs),
				'-i',
				`color=c=black:s=${Math.round(width)}x${Math.round(height)}:r=${Math.round(fps)}`
			);
			filterParts.push(`[${inputIndex}:v]format=yuv420p,setpts=PTS-STARTPTS[${label}]`);
			inputIndex++;
			continue;
		}

		const sourcePath = await resolveInputPathOrThrow(segment.path, `${segment.type} segment`);
		if (segment.type === 'image') {
			ffmpegArgs.push(
				'-loop',
				'1',
				'-t',
				toSecondsString(segment.durationMs),
				'-i',
				sourcePath
			);
		} else {
			ffmpegArgs.push(
				'-ss',
				toSecondsString(segment.sourceStartMs),
				'-t',
				toSecondsString(segment.durationMs),
				'-i',
				sourcePath
			);
		}
		filterParts.push(
			`[${inputIndex}:v]scale=${Math.round(width)}:${Math.round(height)}:force_original_aspect_ratio=decrease,pad=${Math.round(width)}:${Math.round(height)}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,setpts=PTS-STARTPTS[${label}]`
		);
		inputIndex++;
	}

	if (inputLabels.length === 1) {
		filterParts.push(`${inputLabels[0]}null[vbase]`);
	} else {
		filterParts.push(`${inputLabels.join('')}concat=n=${inputLabels.length}:v=1:a=0[vbase]`);
	}

	const cleanupFiles = [];
	const assFilePath = await buildAssSubtitleFileFromPlan(renderPlan, width, height, durationMs);
	if (assFilePath) {
		cleanupFiles.push(assFilePath);
		filterParts.push(
			`[vbase]subtitles='${escapeFilterPath(assFilePath)}':fontsdir='/usr/share/fonts'[vout]`
		);
	} else {
		filterParts.push('[vbase]null[vout]');
	}

	ffmpegArgs.push('-filter_complex', filterParts.join(';'), '-map', '[vout]');

	const firstAudio = await resolveFirstExistingInputPath(audios);
	if (firstAudio) {
		ffmpegArgs.push(
			'-ss',
			String(Math.max(0, Number(startTimeSeconds || 0))),
			'-t',
			String(Math.max(0.1, Number(durationSeconds || 0.1))),
			'-i',
			firstAudio,
			'-map',
			`${inputIndex}:a:0`
		);
	}

	const encodingOpts = await appendVideoEncodingArgs(ffmpegArgs, {
		durationSeconds,
		fps,
		encodingProfile
	});

	if (firstAudio) {
		ffmpegArgs.push('-c:a', encodingOpts.audioCodec, '-shortest');
	}

	return { ffmpegArgs, cleanupFiles };
}

function createSegmentationUnavailable(message) {
	return {
		error:
			message ||
			'Segmentation service is not configured in this web container. Configure SEGMENTATION_API_URL.'
	};
}

function getWaveformPeaksFromF32Buffer(buffer, points = WAVEFORM_POINTS) {
	if (!buffer || buffer.length < 4) return [];

	const sampleCount = Math.floor(buffer.length / 4);
	if (sampleCount <= 0) return [];

	const view = new DataView(buffer.buffer, buffer.byteOffset, sampleCount * 4);
	const bins = Math.min(points, sampleCount);
	const binSize = Math.ceil(sampleCount / bins);
	const peaks = new Array(bins).fill(0);

	for (let i = 0; i < bins; i++) {
		const start = i * binSize;
		const end = Math.min(sampleCount, start + binSize);
		let max = 0;

		for (let s = start; s < end; s++) {
			const value = Math.abs(view.getFloat32(s * 4, true));
			if (value > max) max = value;
		}

		peaks[i] = Math.max(0, Math.min(1, Number(max.toFixed(5))));
	}

	return peaks;
}

function msToSeconds(ms) {
	return String(Math.max(0, Number(ms || 0)) / 1000);
}

const server = createServer(async (req, res) => {
	try {
		const requestUrl = new URL(req.url || '/', 'http://localhost');
		const pathname = requestUrl.pathname;

		if (req.method === 'GET' && pathname === '/health') {
			sendJson(res, 200, { ok: true, service: 'qurancaption-api' });
			return;
		}

		if (req.method === 'GET' && pathname === '/api/export/progress') {
			const exportId = String(requestUrl.searchParams.get('exportId') || '');
			const status = exportStatuses.get(exportId) || null;
			sendJson(res, 200, status || { exportId, state: 'idle', progress: 0, done: true });
			return;
		}

		if (req.method === 'GET' && pathname === '/api/files/stream') {
			const rawPath = String(requestUrl.searchParams.get('path') || '');
			const normalizedPath = normalizeMediaInputPath(rawPath);
			const candidates = [normalizedPath];
			if (normalizedPath.startsWith('/')) {
				candidates.push(normalizedPath.slice(1));
			}
			if (normalizedPath.startsWith('assets/')) {
				candidates.push(`/tmp/quran_caption_exports/${normalizedPath}`);
			}
			if (normalizedPath.startsWith('/assets/')) {
				candidates.push(`/tmp/quran_caption_exports${normalizedPath}`);
			}
			const filePath = await resolveFirstExistingInputPath(candidates);
			if (!filePath) {
				res.writeHead(404);
				res.end('File not found');
				return;
			}

			const fileStat = await stat(filePath);
			const fileSize = fileStat.size;
			const contentType = getMimeType(filePath);
			const range = req.headers.range;

			if (range) {
				const match = /bytes=(\d*)-(\d*)/.exec(range);
				if (!match) {
					res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
					res.end();
					return;
				}
				const start = match[1] ? Number(match[1]) : 0;
				const end = match[2] ? Number(match[2]) : fileSize - 1;
				if (start >= fileSize || end >= fileSize || start > end) {
					res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
					res.end();
					return;
				}

				res.writeHead(206, {
					'Content-Range': `bytes ${start}-${end}/${fileSize}`,
					'Accept-Ranges': 'bytes',
					'Content-Length': end - start + 1,
					'Content-Type': contentType
				});
				fs.createReadStream(filePath, { start, end }).pipe(res);
				return;
			}

			res.writeHead(200, {
				'Content-Length': fileSize,
				'Content-Type': contentType,
				'Accept-Ranges': 'bytes',
				'Content-Disposition': `attachment; filename="${path.basename(filePath)}"`
			});
			fs.createReadStream(filePath).pipe(res);
			return;
		}

		if (req.method === 'GET' && pathname === '/api/files/exists') {
			const filePath = String(requestUrl.searchParams.get('path') || '');
			sendJson(res, 200, { exists: Boolean(filePath) && (await fileExists(filePath)) });
			return;
		}

		if (req.method !== 'POST') {
			sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
			return;
		}

		if (pathname === '/api/upload') {
			const uploadDir = path.join(os.tmpdir(), 'quran_caption_uploads');
			await mkdir(uploadDir, { recursive: true });

			const form = formidable({
				uploadDir,
				keepExtensions: true,
				maxFileSize: 2000 * 1024 * 1024, // 2GB
			});

			form.parse(req, (err, fields, files) => {
				if (err) {
					sendJson(res, 400, { error: 'UPLOAD_FAILED', details: String(err) });
					return;
				}

				// formidable v3 puts files in an array even if it's single
				const fileArray = Array.isArray(files.file) ? files.file : (files.file ? [files.file] : []);
				if (fileArray.length === 0) {
					sendJson(res, 400, { error: 'NO_FILE_PROVIDED' });
					return;
				}

				const uploaded = fileArray.map(f => ({
					originalFilename: f.originalFilename,
					newFilename: f.newFilename,
					filepath: f.filepath,
					mimetype: f.mimetype,
					size: f.size
				}));

				sendJson(res, 200, { files: uploaded });
			});
			return;
		}

		const body = await parseJsonBody(req);

		if (pathname === '/api/media/duration') {
			const filePath = String(body.filePath || '');
			if (!filePath || !(await fileExists(filePath))) {
				sendJson(res, 200, -1);
				return;
			}

			const result = await runProcess('ffprobe', [
				'-v',
				'quiet',
				'-show_entries',
				'format=duration',
				'-of',
				'csv=p=0',
				filePath
			]);

			const durationSeconds = Number(result.stdout.trim());
			sendJson(res, 200, Number.isFinite(durationSeconds) ? Math.round(durationSeconds * 1000) : -1);
			return;
		}

		if (pathname === '/api/media/video-dimensions') {
			const filePath = String(body.filePath || '');
			if (!filePath || !(await fileExists(filePath))) {
				sendJson(res, 404, { error: 'FILE_NOT_FOUND', filePath });
				return;
			}

			const result = await runProcess('ffprobe', [
				'-v',
				'quiet',
				'-print_format',
				'json',
				'-show_streams',
				'-select_streams',
				'v:0',
				filePath
			]);

			const data = JSON.parse(result.stdout || '{}');
			const stream = data?.streams?.[0] || {};
			sendJson(res, 200, {
				width: Number(stream.width || 0),
				height: Number(stream.height || 0)
			});
			return;
		}

		if (pathname === '/api/media/waveform') {
			const filePath = String(body.filePath || '');
			if (!filePath || !(await fileExists(filePath))) {
				sendJson(res, 200, []);
				return;
			}

			const result = await runProcessBinary('ffmpeg', [
				'-v',
				'error',
				'-i',
				filePath,
				'-ac',
				'1',
				'-ar',
				'8000',
				'-f',
				'f32le',
				'-'
			]);

			sendJson(res, 200, getWaveformPeaksFromF32Buffer(result.stdout));
			return;
		}

		if (pathname === '/api/media/cut-audio') {
			const sourcePath = String(body.sourcePath || '');
			const outputPath = String(body.outputPath || '');
			if (!sourcePath || !outputPath || !(await fileExists(sourcePath))) {
				sendJson(res, 400, { error: 'INVALID_PATHS' });
				return;
			}

			const startMs = Number(body.startMs || 0);
			const endMs = Number(body.endMs || 0);
			const durationMs = Math.max(0, endMs - startMs);
			if (durationMs <= 0) {
				sendJson(res, 400, { error: 'INVALID_RANGE' });
				return;
			}

			await ensureParentDir(outputPath);
			await runProcess('ffmpeg', [
				'-ss',
				msToSeconds(startMs),
				'-t',
				msToSeconds(durationMs),
				'-i',
				sourcePath,
				'-c',
				'copy',
				'-y',
				outputPath
			]);
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/media/cut-video') {
			const sourcePath = String(body.sourcePath || '');
			const outputPath = String(body.outputPath || '');
			if (!sourcePath || !outputPath || !(await fileExists(sourcePath))) {
				sendJson(res, 400, { error: 'INVALID_PATHS' });
				return;
			}

			const startMs = Number(body.startMs || 0);
			const endMs = Number(body.endMs || 0);
			const durationMs = Math.max(0, endMs - startMs);
			if (durationMs <= 0) {
				sendJson(res, 400, { error: 'INVALID_RANGE' });
				return;
			}

			await ensureParentDir(outputPath);
			await runProcess('ffmpeg', [
				'-ss',
				msToSeconds(startMs),
				'-t',
				msToSeconds(durationMs),
				'-i',
				sourcePath,
				'-c',
				'copy',
				'-y',
				outputPath
			]);
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/media/concat-audio') {
			const sourcePaths = Array.isArray(body.sourcePaths)
				? body.sourcePaths.map((p) => String(p))
				: [];
			const outputPath = String(body.outputPath || '');
			if (!outputPath || sourcePaths.length === 0) {
				sendJson(res, 400, { error: 'INVALID_INPUT' });
				return;
			}

			await ensureParentDir(outputPath);
			const listFile = path.join(
				os.tmpdir(),
				`qc_concat_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`
			);
			const listBody = sourcePaths
				.map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
				.join('\n');
			await writeFile(listFile, `${listBody}\n`, 'utf8');
			try {
				await runProcess('ffmpeg', [
					'-f',
					'concat',
					'-safe',
					'0',
					'-i',
					listFile,
					'-c',
					'copy',
					'-y',
					outputPath
				]);
			} finally {
				await unlink(listFile).catch(() => { });
			}
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/media/convert-audio-cbr') {
			const filePath = String(body.filePath || '');
			if (!filePath || !(await fileExists(filePath))) {
				sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
				return;
			}

			const ext = path.extname(filePath) || '.mp3';
			const stem = path.basename(filePath, ext);
			const tempPath = path.join(path.dirname(filePath), `${stem}_temp.mp3`);
			const args = [
				'-i',
				filePath,
				'-vn',
				'-c:a',
				'libmp3lame',
				'-b:a',
				'192k',
				'-ar',
				'44100',
				'-ac',
				'2',
				'-f',
				'mp3',
				'-y',
				tempPath
			];

			await runProcess('ffmpeg', args);
			await rm(filePath, { force: true });
			await rename(tempPath, filePath).catch(async () => {
				const data = await readFile(tempPath);
				await writeFile(filePath, data);
				await unlink(tempPath).catch(() => { });
			});
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/media/system-fonts') {
			try {
				const result = await runProcess('sh', ['-lc', "fc-list : family | sed 's/,.*//' | sort -u"]);
				const fonts = result.stdout
					.split('\n')
					.map((v) => v.trim())
					.filter(Boolean);
				sendJson(res, 200, fonts);
			} catch {
				sendJson(res, 200, []);
			}
			return;
		}

		if (pathname === '/api/media/open-file-location') {
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/files/save-text') {
			const location = String(body.location || '');
			const content = String(body.content || '');
			if (!location) {
				sendJson(res, 400, { error: 'INVALID_PATH' });
				return;
			}
			await ensureParentDir(location);
			await writeFile(location, content, 'utf8');
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/files/save-binary') {
			const outputPath = String(body.path || '');
			const content = body.content;
			if (!outputPath) {
				sendJson(res, 400, { error: 'INVALID_PATH' });
				return;
			}
			await ensureParentDir(outputPath);

			let buffer;
			if (Array.isArray(content)) {
				buffer = Buffer.from(content);
			} else if (typeof content === 'string') {
				buffer = Buffer.from(content, 'base64');
			} else {
				sendJson(res, 400, { error: 'INVALID_CONTENT' });
				return;
			}

			await writeFile(outputPath, buffer);
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/files/download') {
			const url = String(body.url || '');
			const outputPath = String(body.path || '');
			if (!url || !outputPath) {
				sendJson(res, 400, { error: 'INVALID_INPUT' });
				return;
			}
			await ensureParentDir(outputPath);

			const maxRetries = 3;
			let lastError = null;
			for (let attempt = 1; attempt <= maxRetries; attempt++) {
				try {
					const controller = new AbortController();
					const timeout = setTimeout(() => controller.abort(), 15 * 60 * 1000);
					const response = await fetch(url, {
						signal: controller.signal,
						headers: {
							'User-Agent': 'QuranCaption/3',
							Accept: '*/*',
							'Accept-Encoding': 'identity'
						}
					});
					clearTimeout(timeout);

					if (!response.ok) {
						lastError = `HTTP_${response.status}`;
						continue;
					}

					const data = Buffer.from(await response.arrayBuffer());
					await writeFile(outputPath, data);
					sendJson(res, 200, null);
					return;
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error);
				}
			}

			sendJson(res, 502, { error: 'DOWNLOAD_FAILED', details: lastError });
			return;
		}

		if (pathname === '/api/files/delete') {
			const filePath = String(body.path || '');
			if (!filePath) {
				sendJson(res, 400, { error: 'INVALID_PATH' });
				return;
			}
			await rm(filePath, { force: true, recursive: true });
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/files/copy') {
			const sourcePath = String(body.source || '');
			const targetPath = String(body.target || '');
			if (!sourcePath || !targetPath) {
				sendJson(res, 400, { error: 'INVALID_PATH' });
				return;
			}
			await ensureParentDir(targetPath);
			await copyFile(sourcePath, targetPath);
			sendJson(res, 200, null);
			return;
		}

		if (pathname === '/api/downloads/youtube') {
			const url = String(body.url || '');
			const type = String(body.type || 'audio');
			const downloadPath = String(body.downloadPath || '');
			if (!url || !downloadPath) {
				sendJson(res, 400, { error: 'INVALID_INPUT' });
				return;
			}

			await mkdir(downloadPath, { recursive: true });
			const outTemplate = path.join(downloadPath, '%(title)s.%(ext)s');
			const format = type === 'video' ? 'bestvideo+bestaudio/best' : 'bestaudio/best';

			const result = await runProcess('yt-dlp', [
				'--no-playlist',
				'--print',
				'after_move:filepath',
				'-f',
				format,
				'-o',
				outTemplate,
				url
			]);
			const lines = result.stdout
				.split('\n')
				.map((v) => v.trim())
				.filter(Boolean);
			const downloaded = lines[lines.length - 1];
			sendJson(res, 200, downloaded || null);
			return;
		}

		if (pathname === '/api/segmentation/check-local') {
			let pythonInstalled = false;
			try {
				await runProcess('python3', ['--version']);
				pythonInstalled = true;
			} catch {
				pythonInstalled = false;
			}

			sendJson(res, 200, {
				ready: false,
				pythonInstalled,
				packagesInstalled: false,
				message: 'Local segmentation is not enabled in web mode.',
				engines: {
					legacy: {
						ready: false,
						venvExists: false,
						packagesInstalled: false,
						usable: false,
						message: 'Unavailable in web mode'
					},
					multi: {
						ready: false,
						venvExists: false,
						packagesInstalled: false,
						usable: false,
						tokenRequired: true,
						tokenProvided: Boolean(String(body.hfToken || '').trim()),
						message: 'Unavailable in web mode'
					}
				}
			});
			return;
		}

		if (pathname === '/api/segmentation/install-local') {
			sendJson(res, 200, createSegmentationUnavailable('Local segmentation install unavailable in web mode.'));
			return;
		}

		if (pathname === '/api/segmentation/local-legacy' || pathname === '/api/segmentation/local-multi') {
			sendJson(res, 200, createSegmentationUnavailable('Local segmentation unavailable in web mode.'));
			return;
		}

		if (pathname === '/api/segmentation/cloud') {
			const baseUrl = String(process.env.SEGMENTATION_API_URL || '').trim();
			if (!baseUrl) {
				sendJson(res, 200, createSegmentationUnavailable());
				return;
			}

			const response = await fetch(baseUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body)
			});

			const text = await response.text();
			let payload;
			try {
				payload = JSON.parse(text);
			} catch {
				payload = {
					error: `Segmentation API returned non-JSON response (${response.status}).`
				};
			}

			if (!response.ok) {
				sendJson(res, 200, {
					error:
						payload?.error ||
						`Segmentation API request failed with status ${response.status}.`
				});
				return;
			}

			sendJson(res, 200, payload);
			return;
		}

		if (pathname === '/api/export/video') {
			const exportId = String(body.exportId || '');
			const imgsFolder = String(body.imgsFolder || '');
			const finalFilePath = String(body.finalFilePath || '');
			const fps = Math.max(1, Number(body.fps || 30));
			const duration = Math.max(0.1, Number(body.duration || 1) / 1000);
			const startTime = Math.max(0, Number(body.startTime || 0) / 1000);
			const audios = Array.isArray(body.audios) ? body.audios.map((a) => String(a)) : [];
			const encodingProfile =
				body.encodingProfile && typeof body.encodingProfile === 'object'
					? body.encodingProfile
					: null;
			const renderPlan =
				body.renderPlan && typeof body.renderPlan === 'object' ? body.renderPlan : null;
			const useNativeRender = renderPlan?.engine === 'ffmpeg_native_v1';

			if (!exportId || !finalFilePath || (!useNativeRender && !imgsFolder)) {
				sendJson(res, 400, { error: 'INVALID_EXPORT_PAYLOAD' });
				return;
			}

			await ensureParentDir(finalFilePath);
			let ffmpegArgs = [];
			const cleanupFiles = [];

			if (useNativeRender) {
				const nativeConfig = await buildNativeRenderFfmpegArgs({
					renderPlan,
					fps,
					durationSeconds: duration,
					startTimeSeconds: startTime,
					audios,
					encodingProfile
				});
				ffmpegArgs = nativeConfig.ffmpegArgs;
				cleanupFiles.push(...nativeConfig.cleanupFiles);
			} else {
				const concatInputFile = await buildConcatInputFromFrames(imgsFolder, duration);
				cleanupFiles.push(concatInputFile);
				const firstAudio = await resolveFirstExistingInputPath(audios);
				ffmpegArgs = ['-y', '-stats', '-f', 'concat', '-safe', '0', '-i', concatInputFile];

				if (firstAudio) {
					ffmpegArgs.push('-ss', String(startTime), '-t', String(duration), '-i', firstAudio);
				}

				const encodingOpts = await appendVideoEncodingArgs(ffmpegArgs, {
					durationSeconds: duration,
					fps,
					encodingProfile
				});

				if (firstAudio) {
					ffmpegArgs.push('-c:a', encodingOpts.audioCodec, '-shortest');
				}
			}

			ffmpegArgs.push(finalFilePath);

			exportStatuses.set(exportId, {
				exportId,
				state: 'Initializing...',
				progress: 0,
				currentTime: 0,
				totalTime: Math.round(duration * 1000),
				done: false
			});

			try {
				const child = spawn('ffmpeg', ffmpegArgs);
				activeExports.set(exportId, child);
				await new Promise((resolve, reject) => {
					let stderr = '';

					const updateProgressFromChunk = (chunk) => {
						const text = chunk.toString();
						stderr += text;
						const matches = Array.from(text.matchAll(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/g));
						if (matches.length === 0) return;
						const last = matches[matches.length - 1];
						const h = Number(last[1] || 0);
						const m = Number(last[2] || 0);
						const s = Number(last[3] || 0);
						const currentSeconds = h * 3600 + m * 60 + s;
						const currentMs = Math.round(currentSeconds * 1000);
						const totalMs = Math.round(duration * 1000);
						const progress = Math.max(0, Math.min(100, (currentMs / Math.max(1, totalMs)) * 100));
						exportStatuses.set(exportId, {
							exportId,
							state: 'Creating Video',
							progress,
							currentTime: currentMs,
							totalTime: totalMs,
							done: false
						});
					};

					child.stderr.on('data', updateProgressFromChunk);
					child.on('error', (err) => reject(err));
					child.on('close', (code, signal) => {
						activeExports.delete(exportId);
						if (code === 0) {
							exportStatuses.set(exportId, {
								exportId,
								state: 'Exported',
								progress: 100,
								currentTime: Math.round(duration * 1000),
								totalTime: Math.round(duration * 1000),
								done: true
							});
							resolve(null);
							return;
						}
						exportStatuses.set(exportId, {
							exportId,
							state: 'Error',
							progress: 100,
							currentTime: 0,
							totalTime: Math.round(duration * 1000),
							errorLog:
								stderr ||
								`ffmpeg exited with code ${code}${signal ? ` (signal: ${signal})` : ''}`,
							done: true
						});
						reject(
							new Error(
								stderr ||
									`ffmpeg exited with ${code}${signal ? ` (signal: ${signal})` : ''}`
							)
						);
					});
				});
			} finally {
				for (const filePath of cleanupFiles) {
					await unlink(filePath).catch(() => {});
				}
			}

			sendJson(res, 200, finalFilePath);
			return;
		}

		if (pathname === '/api/export/concat-videos') {
			const videoPaths = Array.isArray(body.videoPaths) ? body.videoPaths.map((v) => String(v)) : [];
			const outputPath = String(body.outputPath || '');
			if (!outputPath || videoPaths.length === 0) {
				sendJson(res, 400, { error: 'INVALID_INPUT' });
				return;
			}

			await ensureParentDir(outputPath);
			const listFile = path.join(
				os.tmpdir(),
				`qc_concat_video_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`
			);
			const listBody = videoPaths
				.map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
				.join('\n');
			await writeFile(listFile, `${listBody}\n`, 'utf8');
			try {
				await runProcess('ffmpeg', [
					'-f',
					'concat',
					'-safe',
					'0',
					'-i',
					listFile,
					'-c',
					'copy',
					'-y',
					outputPath
				]);
			} finally {
				await unlink(listFile).catch(() => { });
			}
			sendJson(res, 200, outputPath);
			return;
		}

		if (pathname === '/api/export/cancel') {
			const exportId = String(body.exportId || '');
			const child = activeExports.get(exportId);
			if (!child) {
				sendJson(res, 200, `No active export found for exportId=${exportId}`);
				return;
			}

			child.kill('SIGTERM');
			activeExports.delete(exportId);
			exportStatuses.set(exportId, {
				exportId,
				state: 'Canceled',
				progress: 100,
				currentTime: 0,
				totalTime: 0,
				done: true
			});
			sendJson(res, 200, `Export canceled: ${exportId}`);
			return;
		}

		const unimplementedRoutes = new Set([]);

		if (unimplementedRoutes.has(pathname || '')) {
			notImplemented(res, pathname);
			return;
		}

		sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
	} catch (error) {
		sendJson(res, 500, {
			error: 'INTERNAL_ERROR',
			message: error instanceof Error ? error.message : String(error)
		});
	}
});

server.listen(PORT, () => {
	console.log(`qurancaption-api listening on :${PORT}`);
});
