"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ChevronsLeftIcon,
  ChevronsRightIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SkipBackIcon,
  SkipForwardIcon,
} from "lucide-react";

import {
  IncidentTimeline,
  categoryBadge,
  type TimelineIncident,
} from "@/components/incident-timeline";
import { mediaUrl } from "@/lib/detection";
import type { PlaybackCommand } from "@/store/chat";

/**
 * The review box: a player, its transport, and the incident timeline under it.
 *
 * This is the one place the review UI is built. The chat panel drives it with
 * the agent's `control_video_playback` commands; the scan results page renders
 * the very same box over a finished scan, so an incident reads the same way
 * wherever you opened it from.
 *
 * The timeline is the one the scan report draws (`incident-timeline.tsx`): the
 * whole runtime as a bar, each flagged span a band in its category's colour,
 * and a red line on the exact second it reads on. Under it, every flagged
 * section is listed with its time, how long it runs and what happens in it;
 * picking one plays exactly that span and unfolds its clip.
 *
 * Key this component on the video URL so a new source remounts it. Without that
 * the element keeps the previous media and every chapter is placed against the
 * old duration.
 */

/** Seconds -> m:ss, for the position readout. */
export function fmt(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Seconds -> m:ss.t. Chapter edges need the tenth: an incident running 0.5s to
 * 0.8s reads as "0:00 – 0:00" at whole-second precision.
 */
export function fmtEdge(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return "0:00.0";
  const total = Math.round(seconds * 10) / 10;
  const m = Math.floor(total / 60);
  return `${m}:${(total - m * 60).toFixed(1).padStart(4, "0")}`;
}

/** One flagged span of the video, from whichever source reported it. */
export interface ReviewIncident {
  key: string;
  start: number;
  end: number;
  /** The one second the incident reads on — the red line inside its band. */
  peak?: number | null;
  label: string;
  category: string;
  description?: string | null;
  /** Plain-language readout of what is in the span (who and what is involved). */
  explanation?: string | null;
  clipUrl?: string | null;
  frameUrl?: string | null;
  confidence?: number;
}

/** An instant hit (an object detection), drawn as a tick on the bar. */
export interface ReviewTick {
  second: number;
  label: string;
}

/** "0:17–0:25", dropping to tenths when the span is too short to read otherwise. */
function fmtRange(start: number, end: number): string {
  if (end - start < 1) {
    return end > start ? `${fmtEdge(start)}–${fmtEdge(end)}` : fmtEdge(start);
  }
  return `${fmt(start)}–${fmt(end)}`;
}

/** How long a span runs, in words: "0.3s", "8s", "1m 05s". */
function fmtLength(seconds: number): string {
  if (seconds < 10) return `${Math.round(seconds * 10) / 10}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${(whole % 60).toString().padStart(2, "0")}s`;
}

interface VideoReviewBoxProps {
  /**
   * Already resolved to an absolute URL by the caller. Leave it unset when
   * there is no video yet: the box keeps its header (and so its arrow) and
   * shows `emptyState` in place of the player.
   */
  src?: string | null;
  /** File name, shown under the player. */
  name?: string | null;
  incidents: ReviewIncident[];
  ticks?: ReviewTick[];
  title?: string;
  /** Anything the caller wants beside the title — progress, a verdict, a count. */
  headerNote?: ReactNode;
  /** Sentence under the chapter bar when there is nothing flagged. */
  emptyNote?: ReactNode;
  /** Shown instead of the player while there is no video to review. */
  emptyState?: ReactNode;
  /**
   * Playback issued from outside (the agent's commands). Replaced wholesale on
   * every command, `nonce` included, so repeating one still re-fires.
   */
  playback?: PlaybackCommand | null;
  /**
   * Where the box's own clicks go. Chat routes them through the store, so
   * manual and agent-driven playback stay on one code path; without it the box
   * drives its player directly.
   */
  onCommand?: (cmd: Omit<PlaybackCommand, "nonce">) => void;
  /** Offered on each incident when given — chat uses it to ask the agent. */
  onExplain?: (incident: ReviewIncident) => void;
  explainDisabled?: boolean;
  explainLabel?: string;
  /**
   * The widen arrow. Rendered only when `onToggleExpanded` is given, since only
   * a caller that can actually grow (the chat side panel) has somewhere to go.
   */
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

export function VideoReviewBox({
  src,
  name,
  incidents,
  ticks = [],
  title = "Video review",
  headerNote,
  emptyNote,
  emptyState,
  playback,
  onCommand,
  onExplain,
  explainDisabled = false,
  explainLabel = "Explain this in the chat",
  expanded = false,
  onToggleExpanded,
}: VideoReviewBoxProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  /** Set while playing a bounded segment; cleared once we pause at its end. */
  const stopAtRef = useRef<number | null>(null);
  /** Commands the box issued itself, when the caller does not route them. */
  const [localPlayback, setLocalPlayback] = useState<PlaybackCommand | null>(null);
  const nonceRef = useRef(0);

  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  /** Which incident's clip and explanation are unfolded. */
  const [openKey, setOpenKey] = useState<string | null>(null);

  /** Set by a click on a band, so the track's own seek does not undo it. */
  const bandClickRef = useRef(false);

  // The player's duration is the runtime, unless it is short of what was
  // flagged: some files report a few seconds at `loadedmetadata` and correct
  // themselves later, and bands squeezed against that would all sit at 100%.
  const runtime = useMemo(
    () => incidents.reduce((longest, i) => Math.max(longest, i.end), duration),
    [incidents, duration]
  );

  const timelineIncidents = useMemo<TimelineIncident[]>(
    () =>
      incidents.map((incident, index) => ({
        key: index,
        start: incident.start,
        end: incident.end,
        peak: incident.peak,
        label: incident.label,
        category: incident.category,
        confidence: incident.confidence ?? 0,
      })),
    [incidents]
  );

  const active = onCommand ? playback : localPlayback;

  // Apply whatever was last asked for. Keyed on the command object, which is
  // replaced (nonce and all) per request, so an identical repeat still fires.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !active) return;

    const { action, startTime, endTime } = active;

    if (action === "pause") {
      stopAtRef.current = null;
      video.pause();
      return;
    }

    if (action === "replay") {
      stopAtRef.current = null;
      video.currentTime = 0;
      void video.play().catch(() => {});
      return;
    }

    if (action === "seek" || action === "play_segment") {
      video.currentTime = startTime ?? 0;
      // The request usually comes from somewhere else on the page — a frame in
      // the transcript, the agent — so bring the player to it. `nearest` is a
      // no-op when the player is already in view.
      video.scrollIntoView({ behavior: "smooth", block: "nearest" });
      stopAtRef.current = action === "play_segment" ? (endTime ?? null) : null;
    }

    void video.play().catch(() => {});
  }, [active]);

  function readDuration(video: HTMLVideoElement) {
    setDuration(isFinite(video.duration) ? video.duration : 0);
  }

  function issue(cmd: Omit<PlaybackCommand, "nonce">) {
    if (onCommand) {
      onCommand(cmd);
      return;
    }
    setLocalPlayback({ ...cmd, nonce: ++nonceRef.current });
  }

  function nudge(delta: number) {
    const video = videoRef.current;
    if (!video) return;
    issue({
      action: "seek",
      startTime: Math.max(0, Math.min(video.currentTime + delta, runtime || 0)),
    });
  }

  /** Play one flagged section and unfold what it contains. */
  function playIncident(incident: ReviewIncident) {
    issue({
      action: "play_segment",
      startTime: incident.start,
      // An instant hit has no span to play; give it a couple of seconds.
      endTime:
        incident.end - incident.start < 0.5 ? incident.start + 2 : incident.end,
      reason: incident.label,
    });
    setOpenKey(incident.key);
  }

  const playingIncident = incidents.find(
    (i) => currentTime >= i.start && currentTime < Math.max(i.end, i.start + 0.2)
  );
  const openIncident =
    incidents.find((i) => i.key === openKey) ?? playingIncident ?? null;
  const openIndex = openIncident ? incidents.indexOf(openIncident) : -1;

  const header = (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        {onToggleExpanded && (
          <button
            type="button"
            onClick={onToggleExpanded}
            aria-expanded={expanded}
            title={expanded ? "Shrink the video panel" : "Widen the video panel"}
            aria-label={expanded ? "Shrink the video panel" : "Widen the video panel"}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {expanded ? (
              <ChevronsRightIcon className="size-4" />
            ) : (
              <ChevronsLeftIcon className="size-4" />
            )}
          </button>
        )}
        <h2 className="truncate text-sm font-medium">{title}</h2>
      {headerNote ? (
        <span className="ms-auto shrink-0 text-xs text-muted-foreground">
          {headerNote}
        </span>
      ) : (
        playing && (
          <span className="ms-auto text-xs text-muted-foreground">playing</span>
        )
      )}
    </header>
  );

  if (!src) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col">
        {header}
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          {emptyState}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {header}

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <video
          ref={videoRef}
          src={src}
          controls
          preload="metadata"
          className="w-full rounded-xl border bg-black"
          onLoadedMetadata={(e) => readDuration(e.currentTarget)}
          // The first figure is not always the last: a file whose header
          // understates its length corrects itself once more has loaded.
          onDurationChange={(e) => readDuration(e.currentTarget)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => {
            const video = e.currentTarget;
            setCurrentTime(video.currentTime);
            // Honour the end of a requested segment.
            const stopAt = stopAtRef.current;
            if (stopAt !== null && video.currentTime >= stopAt) {
              stopAtRef.current = null;
              video.pause();
            }
          }}
        />

        {name && (
          <p className="mt-2 truncate text-xs text-muted-foreground">{name}</p>
        )}

        {/* Transport — the same commands the agent issues */}
        <div className="mt-3 flex items-center gap-1">
          <button
            type="button"
            onClick={() => issue({ action: "replay" })}
            title="Replay from the start"
            aria-label="Replay from the start"
            className="grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <RotateCcwIcon className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => nudge(-5)}
            title="Back 5 seconds"
            aria-label="Back 5 seconds"
            className="grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <SkipBackIcon className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => issue({ action: playing ? "pause" : "play" })}
            title={playing ? "Pause" : "Play"}
            aria-label={playing ? "Pause" : "Play"}
            className="grid size-9 place-items-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90"
          >
            {playing ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4" />}
          </button>
          <button
            type="button"
            onClick={() => nudge(5)}
            title="Forward 5 seconds"
            aria-label="Forward 5 seconds"
            className="grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <SkipForwardIcon className="size-4" />
          </button>

          <span className="ms-auto font-mono text-xs text-muted-foreground">
            {fmt(currentTime)} / {fmt(runtime)}
          </span>
        </div>

        {/* The whole runtime as one bar — the same timeline the report draws */}
        {runtime > 0 && (
          <div className="mt-4">
            <IncidentTimeline
              duration={runtime}
              currentTime={currentTime}
              selectedKey={openIndex >= 0 ? openIndex : null}
              incidents={timelineIncidents}
              marks={ticks}
              onSelect={(picked) => {
                const incident = incidents[picked.key];
                if (!incident) return;
                // The timeline follows a band click with a plain seek to the
                // same second, which would cancel the bounded play.
                bandClickRef.current = true;
                playIncident(incident);
              }}
              onSeek={(second) => {
                if (bandClickRef.current) {
                  bandClickRef.current = false;
                  return;
                }
                issue({ action: "seek", startTime: second });
              }}
            />

            {incidents.length === 0 && emptyNote && (
              <p className="mt-2 text-xs text-muted-foreground">{emptyNote}</p>
            )}

            {/* Every flagged section: when, for how long, and what happens */}
            {incidents.length > 0 && (
              <>
                <p className="mt-3 text-xs text-muted-foreground">
                  Click a marked section to jump there. The red line is the
                  exact moment.
                </p>

                <h3 className="mt-4 text-sm font-semibold">
                  Flagged sections ({incidents.length})
                </h3>

                <ul className="mt-2 space-y-2">
                  {incidents.map((incident) => {
                    const isOpen = incident.key === openIncident?.key;
                    const length = incident.end - incident.start;
                    return (
                      <li
                        key={incident.key}
                        className={`rounded-xl border p-3 transition-colors ${
                          isOpen ? "border-foreground" : ""
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => playIncident(incident)}
                          title="Play this section"
                          className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-start"
                        >
                          <span className="font-mono text-xs text-muted-foreground">
                            {fmtRange(incident.start, incident.end)}
                            {length > 0 && ` · ${fmtLength(length)}`}
                          </span>
                          <span className="text-sm font-medium">{incident.label}</span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[11px] ${categoryBadge(
                              incident.category
                            )}`}
                          >
                            {incident.category}
                          </span>
                          {incident.confidence !== undefined && (
                            <span className="ms-auto text-xs text-muted-foreground">
                              {Math.round(incident.confidence * 100)}%
                            </span>
                          )}
                        </button>

                        {/* What happens in it — always on show, not behind a click */}
                        <p className="mt-1.5 text-xs text-muted-foreground">
                          {/* The description is the detector's own account of
                              the scene (who did what, what hit what); the
                              explanation is a one-line gloss built from object
                              counts. The account leads, or it is never read. */}
                          {incident.description ||
                            incident.explanation ||
                            `${incident.label} (${incident.category}) runs from ${fmtEdge(incident.start)} to ${fmtEdge(incident.end)}.`}
                          {incident.description &&
                            incident.explanation &&
                            incident.explanation !== incident.description && (
                              <span className="mt-0.5 block">
                                Involved: {incident.explanation}
                              </span>
                            )}
                          {incident.peak != null && (
                            <span className="text-red-600">
                              {" "}
                              Clearest at {fmt(incident.peak)}.
                            </span>
                          )}
                        </p>

                        {/* The clip itself, once the section is picked */}
                        {isOpen && (
                          <div className="mt-2 space-y-2">
                            {incident.clipUrl ? (
                              <video
                                src={mediaUrl(incident.clipUrl)}
                                controls
                                preload="metadata"
                                className="w-full rounded-lg border bg-black"
                              />
                            ) : incident.frameUrl ? (
                              /* eslint-disable-next-line @next/next/no-img-element --
                                 stills are written at request time under /media,
                                 so there is nothing to prebuild. */
                              <img
                                src={mediaUrl(incident.frameUrl)}
                                alt={`${incident.label} at ${fmtEdge(incident.start)}`}
                                loading="lazy"
                                className="w-full rounded-lg border"
                              />
                            ) : null}

                            {onExplain && (
                              <button
                                type="button"
                                onClick={() => onExplain(incident)}
                                disabled={explainDisabled}
                                className="rounded-lg border px-2 py-1 text-xs transition-colors hover:bg-muted disabled:opacity-50"
                              >
                                {explainLabel}
                              </button>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        )}

        {active?.reason && (
          <p className="mt-4 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            {active.reason}
          </p>
        )}
      </div>
    </div>
  );
}
