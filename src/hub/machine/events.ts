import type { MachineChangeEvent } from "@mex/hub-contracts/machine";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { recordLocation, type LocationOptions } from "../../record/location.js";
import { homeActivityFingerprint, type HomeData } from "./home.js";
import type { KnowledgeData } from "./knowledge.js";
import { jobsFingerprint } from "./jobs.js";
import { setupRevision } from "./setup-snapshot.js";
import { readSetupRuns } from "./setup-runs.js";
import { HubRequestError } from "./security.js";

const MAX_STREAMS = 8;
const POLL_MS = 2_000;
const ACTIVITY_POLL_MS = 10_000;
const KEEPALIVE_MS = 25_000;
const KEEP_OPEN_MS = 60_000;
// An SSE response owns its HTTP/1.1 connection until it ends. Closing the
// socket then also lets server shutdown drain without waiting for idle HTTP.
const headers = { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no", connection: "close" };
const encoder = new TextEncoder();
// EventSource exposes named events, so a tab can detect a proxy buffering the body
// even when it has already received the response headers.
const heartbeat = "event: heartbeat\ndata: {}\n\n";
const connected = encoder.encode(": connected\n\n" + heartbeat);
const keepalive = encoder.encode(": keepalive\n\n" + heartbeat);
const updated = encoder.encode('event: lifecycle\ndata: {"state":"updated"}\n\n');

type SnapshotSignal = { version: number; touch(): void };

interface Subscriber {
  authorized: () => boolean;
  send: (chunk: Uint8Array) => void;
  close: () => void;
}

export class HubEvents {
  #clients = new Set<Subscriber>();
  #poll: NodeJS.Timeout | undefined;
  #ping: NodeJS.Timeout | undefined;
  #lastKeepOpen: number | undefined;
  #jobs: string | undefined;
  #setupRuns: string | undefined;
  #activity: string | undefined;
  #generation: number | undefined;
  #knowledge: string | undefined;
  #activityFiles: [string, string] | undefined;
  #activityPolledAt = Number.NEGATIVE_INFINITY;
  #recordFiles: string | undefined;
  #recordPolledAt = Number.NEGATIVE_INFINITY;
  #controlsVersion: [number, number, number, number, number] | undefined;
  #closed = false;

  constructor(
    private readonly location: LocationOptions,
    private readonly home: HomeData,
    private readonly knowledge: KnowledgeData,
    private readonly now: () => number,
    private readonly keepOpen: () => void,
    private readonly controls?: { agents: SnapshotSignal; settings: SnapshotSignal; uninstall: SnapshotSignal; setup: SnapshotSignal; ruleFiles: SnapshotSignal },
    /** Cheap fingerprints of stores the terminal also writes; a change re-reads the matching snapshot. */
    private readonly watches: ReadonlyArray<{ read(): string; changed(): void }> = [],
  ) {}

  #watched: Array<string | undefined> = [];

  open(signal: AbortSignal, authorized: () => boolean, head: boolean): Response {
    if (this.#closed || (!head && this.#clients.size >= MAX_STREAMS)) {
      throw new HubRequestError(503, "STREAM_UNAVAILABLE", "Live updates are unavailable", "Refresh the page to try again.");
    }
    if (head) return new Response(null, { headers });

    let dispose: () => void;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const close = () => {
          dispose();
          controller.close();
        };
        const client: Subscriber = {
          authorized, close,
          send: (chunk) => {
            // A client that stopped reading must not accumulate a queue.
            if (controller.desiredSize === null || controller.desiredSize <= 0) close();
            else controller.enqueue(chunk);
          },
        };
        dispose = () => {
          signal.removeEventListener("abort", close);
          this.#clients.delete(client);
          if (!this.#clients.size) this.#stopTimers();
        };
        if (signal.aborted) {
          controller.close();
          return;
        }
        signal.addEventListener("abort", close, { once: true });
        this.#clients.add(client);
        this.home.touch();
        this.knowledge.touch();
        for (const snapshot of Object.values(this.controls ?? {})) snapshot.touch();
        if (!this.#poll) this.#startTimers();
        client.send(connected);
      },
      cancel: () => dispose?.(),
    }, { highWaterMark: 4 });
    return new Response(body, { headers });
  }

  close(reason?: "updated") {
    this.#closed = true;
    if (reason === "updated") this.#send(updated);
    for (const client of this.#clients) client.close();
    this.#stopTimers();
  }

  #startTimers() {
    this.#lastKeepOpen ??= this.now();
    this.home.clearMetrics();
    this.#pollChanges();
    this.#poll = setInterval(() => this.#tick(), POLL_MS);
    this.#poll.unref();
    this.#ping = setInterval(() => this.#send(keepalive), KEEPALIVE_MS);
    this.#ping.unref();
  }

  #stopTimers() {
    clearInterval(this.#poll);
    clearInterval(this.#ping);
    this.#poll = this.#ping = undefined;
    this.#jobs = this.#setupRuns = this.#activity = this.#generation = this.#knowledge = undefined;
    this.#controlsVersion = undefined;
    this.#watched = [];
    this.#activityFiles = undefined;
    this.#activityPolledAt = Number.NEGATIVE_INFINITY;
    this.#recordFiles = undefined;
    this.#recordPolledAt = Number.NEGATIVE_INFINITY;
  }

  #tick() {
    for (const client of this.#clients) {
      try { if (client.authorized()) continue; } catch { /* A sign-in can be read again on reconnect. */ }
      client.close();
    }
    if (!this.#clients.size) return;

    this.home.touch();
    this.knowledge.touch();
    for (const snapshot of Object.values(this.controls ?? {})) snapshot.touch();
    const now = this.now();
    if (now - this.#lastKeepOpen! >= KEEP_OPEN_MS) {
      this.#lastKeepOpen = now;
      // Lease maintenance runs on the shared timer, outside the GET handler.
      try { this.keepOpen(); } catch { /* A busy writer can be retried at the next heartbeat. */ }
    }
    this.#pollChanges();
  }

  #pollWatches() {
    this.watches.forEach((watch, index) => {
      let value: string;
      try { value = watch.read(); } catch { return; /* Keep the previous baseline while the store is busy. */ }
      const previous = this.#watched[index];
      this.#watched[index] = value;
      if (previous !== undefined && previous !== value) watch.changed();
    });
  }

  #pollChanges() {
    this.#pollWatches();
    const topics: MachineChangeEvent["topics"] = [];
    // Jobs and setup runs live in record.db. Reading and projecting them every
    // two seconds is the costliest part of the poll, so skip it while the
    // database files are unchanged, with a full read at least every 10 seconds.
    const now = this.now();
    const files = recordFilesStamp(this.location);
    if (files === undefined || files !== this.#recordFiles || now < this.#recordPolledAt || now - this.#recordPolledAt >= ACTIVITY_POLL_MS) {
      this.#recordFiles = files;
      this.#recordPolledAt = now;
      try {
        const jobs = jobsFingerprint(this.location);
        if (this.#jobs !== undefined && jobs !== this.#jobs) topics.push("jobs");
        this.#jobs = jobs;
      } catch { this.#recordFiles = undefined; /* Keep the previous baseline while the record is busy. */ }
      try {
        const runs = setupRevision(readSetupRuns(this.location));
        if (this.#setupRuns !== undefined && this.#setupRuns !== runs) topics.push("setup");
        this.#setupRuns = runs;
      } catch { this.#recordFiles = undefined; /* Keep the previous baseline while the record is busy. */ }
    }
    const snapshotChanged = this.#generation !== undefined && this.#generation !== this.home.generation;
    let homeChanged = snapshotChanged;
    this.#generation = this.home.generation;
    try {
      const activity = homeActivityFingerprint(this.location);
      if (this.#activity !== undefined && this.#activity !== activity) {
        this.home.clearMetrics();
        homeChanged = true;
      }
      this.#activity = activity;
    } catch { /* Try again on the next tick. */ }
    if (homeChanged) topics.push("home");
    if (snapshotChanged) topics.push("review");
    const knowledge = this.knowledge.eventVersion;
    if (this.#knowledge !== undefined && this.#knowledge !== knowledge) topics.push("knowledge");
    this.#knowledge = knowledge;
    if (this.controls) {
      const { agents, settings, uninstall, setup, ruleFiles } = this.controls;
      const previous = this.#controlsVersion;
      if (previous && previous[0] !== agents.version) topics.push("agents");
      if (previous && (previous[1] !== settings.version || previous[2] !== uninstall.version)) topics.push("settings");
      if (previous && previous[3] !== setup.version && !topics.includes("setup")) topics.push("setup");
      if (previous && previous[4] !== ruleFiles.version && !topics.includes("knowledge")) topics.push("knowledge");
      this.#controlsVersion = [agents.version, settings.version, uninstall.version, setup.version, ruleFiles.version];
    }
    this.#pollActivity(topics);
    this.#sendChange(topics);
  }

  #pollActivity(topics: MachineChangeEvent["topics"]) {
    const now = this.now();
    if (now >= this.#activityPolledAt && now - this.#activityPolledAt < ACTIVITY_POLL_MS) return;
    this.#activityPolledAt = now;
    try {
      const { hooks, record, directory } = recordLocation({ ...this.location, create: false });
      const hooksVersion = [stamp(hooks), stamp(hooks + "-wal")].join("/");
      const recordVersion = [stamp(record), stamp(record + "-wal")].join("/");
      const sessionVersion = [hooksVersion, stamp(join(directory, "hook-errors.json")), this.controls?.settings.version].join("/");
      const usageVersion = hooksVersion + "/" + recordVersion;
      if (this.#activityFiles && this.#activityFiles[0] !== sessionVersion) topics.push("sessions");
      if (this.#activityFiles && this.#activityFiles[1] !== usageVersion) topics.push("usage");
      this.#activityFiles = [sessionVersion, usageVersion];
    } catch { /* Keep the previous baseline if the store cannot be inspected. */ }
  }

  activityChanged() {
    // Coalesce a browser change with terminal changes and normal hook writes.
    if (!this.#clients.size) return;
    const topics: MachineChangeEvent["topics"] = [];
    this.#activityPolledAt = Number.NEGATIVE_INFINITY;
    this.#pollActivity(topics);
    this.#sendChange(topics);
  }

  reviewChanged(notesChanged: boolean) {
    if (!this.#clients.size) return;
    this.#generation = this.home.generation;
    const topics: MachineChangeEvent["topics"] = ["review", "home"];
    if (notesChanged) {
      this.#knowledge = this.knowledge.eventVersion;
      topics.push("knowledge");
    }
    this.#sendChange(topics);
  }

  controlsChanged(...topics: MachineChangeEvent["topics"]) {
    this.#sendChange(topics);
  }

  ruleFilesChanged() {
    if (this.#controlsVersion && this.controls) this.#controlsVersion[4] = this.controls.ruleFiles.version;
    this.#sendChange(["knowledge"]);
  }

  #sendChange(topics: MachineChangeEvent["topics"]) {
    if (topics.length) this.#send(encoder.encode(`event: change\ndata: ${JSON.stringify({ topics })}\n\n`));
  }

  #send(chunk: Uint8Array) {
    for (const client of this.#clients) client.send(chunk);
  }
}

function stamp(file: string): string {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.ino}:${stat.mtimeNs}:${stat.size}` : "";
}

/** Changes whenever record.db or its WAL is written; undefined when the files can't be inspected. */
export function recordFilesStamp(location: LocationOptions): string | undefined {
  try {
    const { record } = recordLocation({ ...location, create: false });
    return stamp(record) + "/" + stamp(record + "-wal");
  } catch { return undefined; }
}
