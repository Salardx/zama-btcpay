// Makes the final video from record.mjs's recording: it starts at the first chapter, drops every stretch the recorder
// cut (page loads, set-up), plays the waits for the chain and Zama's services faster (MIN_SPEEDUP times at least, more
// when the whole would run past MAX_SECONDS), and encodes an H.264 MP4 that X and YouTube take.
//
//   node assemble.mjs [folder]   default ./out: reads raw.webm and timeline.json; writes zama-btcpay-<name>.mp4 (the
//                                name is the story's, demo or nym), chapters.txt (for a YouTube description) and
//                                assembled.json
//   MAX_SECONDS                  default 178
//   MIN_SPEEDUP                  default 4
//
// Needs ffmpeg and ffprobe. The timeline's marks and the recording share one clock through firstFrame(): the cuts fall
// where the recorder made them. A video over three minutes fails the run, after it is written.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The edit: which parts of the recording to keep, at what speed, and where the chapters start.
 * @param {{ marks: { kind: string, name?: string, at: number }[] }} timeline  record.mjs's marks, in wall-clock ms
 * @param {number} duration  the recording's length, in seconds
 * @param {number} origin  the wall-clock ms of the recording's start
 */
export function plan(timeline, duration, origin, { maxSeconds = 178, minSpeedup = 4 } = {}) {
  /** A mark's place in the recording, in seconds. */
  const at = (wall) => Math.min(duration, Math.max(0, (wall - origin) / 1000));
  const marks = timeline.marks;
  const first = marks.find((m) => m.kind === 'chapter');
  if (first === undefined)
    throw new Error('The timeline has no chapter: the recording stopped before the first scene.');
  const start = at(first.at);
  const end = marks.findLast((m) => m.kind === 'end');
  const stop = end === undefined ? duration : at(end.at);

  // The recorder's cuts and waits never overlap; one left open belongs to a run that failed there.
  const spans = [];
  const open = new Map();
  for (const m of marks) {
    const [kind, edge] = m.kind.split('-');
    if (kind !== 'cut' && kind !== 'wait') continue;
    if (edge === 'start') open.set(kind, at(m.at));
    else if (open.has(kind)) {
      spans.push({ kind, from: open.get(kind), to: at(m.at) });
      open.delete(kind);
    }
  }
  for (const [kind, from] of open) spans.push({ kind, from, to: stop });
  spans.sort((a, b) => a.from - b.from);

  const segments = [];
  let cursor = start;
  for (const span of spans) {
    const from = Math.max(span.from, cursor);
    const to = Math.min(span.to, stop);
    if (to <= from) continue;
    if (from > cursor) segments.push({ kind: 'scene', from: cursor, to: from });
    segments.push({ kind: span.kind, from, to });
    cursor = to;
  }
  if (stop > cursor) segments.push({ kind: 'scene', from: cursor, to: stop });

  // Two frames or less is not worth a cut of its own.
  const kept = segments.filter((s) => s.kind !== 'cut' && s.to - s.from >= 0.08);
  if (kept.length === 0) throw new Error('Nothing is left to show.');
  const total = (list, kind) => list.filter((s) => s.kind === kind).reduce((sum, s) => sum + s.to - s.from, 0);
  const scenes = total(kept, 'scene');
  const waits = total(kept, 'wait');
  const room = maxSeconds - scenes;
  let speedup = minSpeedup;
  if (waits > 0 && waits / speedup > room) speedup = room > 1 ? Math.ceil((waits / room) * 10) / 10 : Infinity;
  const overrun = speedup > 60;
  if (overrun) speedup = 60;
  const parts = kept.map((s) => ({ ...s, speed: s.kind === 'wait' ? speedup : 1 }));

  /** Where a moment of the recording lands in the video, in seconds. */
  const outputTime = (time) => {
    let t = 0;
    for (const s of parts) {
      if (time <= s.from) break;
      t += (Math.min(time, s.to) - s.from) / s.speed;
    }
    return t;
  };

  // YouTube takes chapters from the description: the first at 0:00, each at least ten seconds long.
  const chapters = [];
  const tooShort = [];
  for (const m of marks.filter((mark) => mark.kind === 'chapter')) {
    const t = chapters.length === 0 ? 0 : Math.round(outputTime(at(m.at)));
    const previous = chapters.at(-1);
    if (previous !== undefined && t - previous.t < 10) tooShort.push(m.name);
    else chapters.push({ t, title: m.name });
  }

  return {
    parts,
    speedup,
    overrun,
    seconds: outputTime(Infinity),
    scenes,
    waits,
    cut: total(segments, 'cut'),
    chapters,
    /** The chapters that the one before leaves no room for. */
    tooShort,
  };
}

/** The ffmpeg filter graph that keeps `parts` of input 0 at their speeds, as one 25 fps stream labelled [out]. */
export function filterGraph(parts) {
  return [
    `[0:v]split=${parts.length}${parts.map((_, i) => `[v${i}]`).join('')}`,
    ...parts.map(
      (s, i) => `[v${i}]trim=start=${s.from.toFixed(3)}:end=${s.to.toFixed(3)},setpts=(PTS-STARTPTS)/${s.speed}[p${i}]`,
    ),
    `${parts.map((_, i) => `[p${i}]`).join('')}concat=n=${parts.length}:v=1:a=0,fps=25,format=yuv420p[out]`,
  ].join(';');
}

export const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/**
 * Where the recording's first frame falls on the recorder's clock, in ms. The recording runs at a steady 25 fps from
 * its first frame until the browser context closes, so the close (stoppedAt) less its length places that frame. A
 * frame placed before the file's creation time, or over 3 s after it, means the recording did not run to the close:
 * then the creation time stands in, which comes a little before the first frame.
 * @param {{ stoppedAt?: number, pageCreatedAt?: number }} timeline
 * @param {number} duration  the recording's length, in seconds
 * @param {number} created  the file's creation time in ms, NaN when it carries none
 */
export function firstFrame(timeline, duration, created) {
  const fromStop = Number.isFinite(timeline.stoppedAt) ? timeline.stoppedAt - duration * 1000 : undefined;
  if (fromStop !== undefined && (!Number.isFinite(created) || (fromStop > created - 500 && fromStop < created + 3000)))
    return { at: fromStop, from: 'stop' };
  if (Number.isFinite(created)) return { at: created, from: 'creation time' };
  return { at: timeline.pageCreatedAt, from: 'page created' };
}

if (import.meta.main) {
  const folder = resolve(process.argv[2] ?? join(import.meta.dirname, 'out'));
  const raw = join(folder, 'raw.webm');
  const timeline = JSON.parse(readFileSync(join(folder, 'timeline.json'), 'utf8'));
  const probe = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', raw], { encoding: 'utf8' }),
  );
  const duration = Number(probe.format.duration);
  const tags = probe.format.tags ?? {};
  // ffprobe gives microseconds; Date.parse wants three digits.
  const created = Date.parse(String(tags.creation_time ?? tags.CREATION_TIME ?? '').replace(/(\.\d{3})\d+/, '$1'));
  const origin = firstFrame(timeline, duration, created);
  if (origin.from !== 'stop')
    console.warn(`The cuts are placed by the ${origin.from}: they may land up to a second late.`);

  const edit = plan(timeline, duration, origin.at, {
    maxSeconds: Number(process.env.MAX_SECONDS ?? 178),
    minSpeedup: Number(process.env.MIN_SPEEDUP ?? 4),
  });
  if (edit.overrun) console.warn(`The scenes alone run ${edit.scenes.toFixed(1)} s: the video is over the limit.`);

  for (const title of edit.tooShort)
    console.warn(`Not in the list of chapters: "${title}" starts less than ten seconds after the one before.`);

  const output = join(folder, `zama-btcpay-${timeline.name}.mp4`);
  execFileSync(
    'ffmpeg',
    [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-i', raw, '-filter_complex', filterGraph(edit.parts)],
      ...['-map', '[out]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-r', '25', '-movflags', '+faststart'],
      output,
    ],
    { stdio: 'inherit' },
  );

  writeFileSync(join(folder, 'chapters.txt'), edit.chapters.map((c) => `${clock(c.t)} ${c.title}\n`).join(''));
  const tenth = (x) => Math.round(x * 10) / 10;
  const summary = {
    complete: timeline.ok === true,
    seconds: tenth(edit.seconds),
    speedup: edit.speedup,
    scenesSeconds: tenth(edit.scenes),
    waitsSeconds: tenth(edit.waits),
    cutSeconds: tenth(edit.cut),
    recordingSeconds: tenth(duration),
    originFrom: origin.from,
    // How long after the file's creation time the stop places the first frame: what the creation time alone would
    // put every cut late by.
    firstFrameAfterCreationMs:
      Number.isFinite(timeline.stoppedAt) && Number.isFinite(created)
        ? Math.round(timeline.stoppedAt - duration * 1000 - created)
        : undefined,
    chapters: edit.chapters,
  };
  writeFileSync(join(folder, 'assembled.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `${output}: ${clock(edit.seconds)} from ${summary.recordingSeconds} s recorded; waits of ${summary.waitsSeconds} s ` +
      `at ${edit.speedup}x, ${summary.cutSeconds} s cut${summary.complete ? '' : '; the recording did not finish'}`,
  );
  // The Zama track asks for a three-minute video.
  if (edit.seconds > 180) {
    console.error(`The video runs ${clock(edit.seconds)}, over three minutes: shorten the cards or the captions.`);
    process.exitCode = 1;
  }
}
