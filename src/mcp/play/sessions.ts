import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { glob } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import type {
  Observation,
  PlaySession,
  openPlaySession,
  resolveStoryHtml,
} from '@rohal12/spindle/play';

import {
  readInstalledSpindleVersion,
  readSpindlePackageVersion,
} from '../../core/workspace/spindle-version.js';
import { findProjectRoot } from '../../core/workspace/project-root.js';

export type { PlaySession };

/**
 * The first @rohal12/spindle release that ships `@rohal12/spindle/play`.
 * Placeholder until that release exists.
 */
export const PLAY_SPINDLE_VERSION = '0.61.0';

/**
 * The part of `@rohal12/spindle/play` this server uses. It is imported lazily
 * because the installed Spindle may predate that entry.
 */
export interface PlayModule {
  resolveStoryHtml: typeof resolveStoryHtml;
  openPlaySession: typeof openPlaySession;
  /** The version of the @rohal12/spindle that runs the stories, if known. */
  version?: string;
}

const PLAY_SPECIFIER = '@rohal12/spindle/play';

function missingPlayMessage(): string {
  return `spindle_play needs @rohal12/spindle ${PLAY_SPINDLE_VERSION} or later`;
}

/**
 * Whether `error` says that @rohal12/spindle itself is not installed or has no
 * `./play` entry, as opposed to spindle/play failing to load (a dependency of
 * it missing, a syntax error), which is reported as it is.
 */
function isMissingPlay(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof message !== 'string') return false;
  if (code === 'ERR_MODULE_NOT_FOUND') return message.includes("'@rohal12/spindle'");
  if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
    return /[\\/]@rohal12[\\/]spindle[\\/]package\.json\b/.test(message);
  }
  return false;
}

function runtimeVersion(locate: () => string): string | undefined {
  try {
    return readSpindlePackageVersion(locate());
  } catch {
    return undefined;
  }
}

/**
 * Import `@rohal12/spindle/play` on demand. The specifier is a variable so the
 * bundler leaves it to the runtime, and the rest of the server still loads
 * when it is missing. `locate` resolves the entry, to read the version of the
 * package it belongs to.
 */
export async function loadPlay(
  importer: () => Promise<unknown> = () => import(PLAY_SPECIFIER),
  locate: () => string = () => import.meta.resolve(PLAY_SPECIFIER),
): Promise<PlayModule> {
  let mod: unknown;
  try {
    mod = await importer();
  } catch (error) {
    if (isMissingPlay(error)) throw new Error(missingPlayMessage());
    throw error;
  }
  if (
    typeof mod !== 'object' ||
    mod === null ||
    typeof (mod as { openPlaySession?: unknown }).openPlaySession !== 'function'
  ) {
    throw new Error(missingPlayMessage());
  }
  const { resolveStoryHtml, openPlaySession } = mod as PlayModule;
  return { resolveStoryHtml, openPlaySession, version: runtimeVersion(locate) };
}

/**
 * A note when the Spindle installed for the story's project is not the one
 * that plays it (spindle-lsp's own dependency), or none.
 */
async function runtimeNote(storyPath: string, runtime: string | undefined): Promise<string[]> {
  if (runtime === undefined) return [];
  const stat = statSync(storyPath, { throwIfNoEntry: false });
  // The resolver has already accepted the path, which may be a glob.
  const directory = stat ? (stat.isDirectory() ? storyPath : dirname(storyPath)) : await globProjectDirectory(storyPath);
  const installed = directory === undefined ? undefined : readInstalledSpindleVersion(directory);
  if (installed === undefined || installed === runtime) return [];
  return [
    `The project has Spindle ${installed} installed; spindle_play runs the story on ` +
      `Spindle ${runtime}, the copy spindle-lsp ships with.`,
  ];
}

/** Use the same glob expansion as Spindle play for the version lookup. */
async function globProjectDirectory(pattern: string): Promise<string | undefined> {
  let project: string | undefined;
  let directory: string | undefined;
  for await (const path of glob(pattern)) {
    const dir = statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : dirname(path);
    const root = findProjectRoot(dir);
    if (project !== undefined && project !== root) return;
    project = root;
    directory ??= dir;
  }
  // A resolver can accept a literal path even when there is no local match.
  return directory ?? dirname(pattern);
}

export interface PlaySessionsOptions {
  /** Host authorization to execute stories with unrestricted Node privileges. Default false. */
  trustedHostCode?: boolean;
  load?: () => Promise<PlayModule>;
  /** Most sessions open at once. Default 8. */
  max?: number;
  /** Idle time before a session is closed. Default 30 minutes. */
  idleMs?: number;
}

interface Entry {
  session: PlaySession;
  timer: NodeJS.Timeout;
  pending: Promise<void>;
}

/** Owns the open play sessions: ids, the cap, idle expiry and shutdown. */
export class PlaySessions {
  private readonly entries = new Map<string, Entry>();
  private readonly load: () => Promise<PlayModule>;
  private readonly trustedHostCode: boolean;
  private readonly max: number;
  private readonly idleMs: number;
  /** Sessions being opened; they count toward the cap before they are registered. */
  private starting = 0;
  /** Set by closeAll(): no new sessions may boot or be registered. */
  private closing = false;

  constructor(options: PlaySessionsOptions = {}) {
    this.load = options.load ?? loadPlay;
    this.trustedHostCode = options.trustedHostCode === true;
    this.max = options.max ?? 8;
    this.idleMs = options.idleMs ?? 1_800_000;
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }

  async start(
    storyPath: string,
    passage?: string,
    signal?: AbortSignal,
  ): Promise<{ session: string; observation: Observation; notes: string[] }> {
    const checkStart = () => {
      signal?.throwIfAborted();
      if (this.closing) throw shuttingDown();
    };
    if (!this.trustedHostCode) {
      throw new Error(
        'spindle_play requires host-code trust: stories can read/write host files, access environment ' +
        'variables and run commands with your account privileges. Only for trusted stories, set ' +
        'SPINDLE_LSP_TRUSTED_PLAY=1 in the MCP server environment and restart it.',
      );
    }
    checkStart();
    this.prune();
    if (this.entries.size + this.starting >= this.max) {
      throw new Error(`too many open play sessions (${this.max}); stop one with spindle_play_stop`);
    }
    this.starting++;
    try {
      const play = await this.load();
      checkStart();
      const path = resolve(process.cwd(), storyPath);
      const { html, documentUrl, notes: storyNotes } = await play.resolveStoryHtml({ path });
      checkStart();
      const notes = [...storyNotes, ...await runtimeNote(path, play.version)];
      checkStart();
      // Forward the host authorization checked before loading/compiling.
      // Older supported runtimes ignore the extra option.
      const sessionOptions = { html, trusted: this.trustedHostCode, ...(documentUrl === undefined ? {} : { documentUrl }) };
      const session = await play.openPlaySession(sessionOptions);
      let closingSession: Promise<void> | undefined;
      const close = () => closingSession ??= session.close().catch(() => {});
      signal?.addEventListener('abort', close, { once: true });
      let observation: Observation;
      try {
        checkStart();
        observation = passage === undefined ? await session.observe() : await session.goto(passage);
        checkStart();
      } catch (error) {
        await close();
        signal?.throwIfAborted();
        throw error;
      } finally {
        signal?.removeEventListener('abort', close);
      }
      const id = this.newId();
      this.entries.set(id, { session, timer: this.armTimer(id), pending: Promise.resolve() });
      return { session: id, observation, notes };
    } finally {
      this.starting--;
    }
  }

  get(id: string): PlaySession {
    return this.getEntry(id).session;
  }

  /** Queue a complete operation, including any follow-up worker commands. */
  async run<T>(id: string, operation: (session: PlaySession) => Promise<T>): Promise<T> {
    const entry = this.getEntry(id);
    const result = entry.pending.then(() => {
      if (this.entries.get(id) !== entry) throw unknownSession(id);
      return operation(this.get(id));
    });
    entry.pending = result.then(() => {}, () => {});
    return result;
  }

  private getEntry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw unknownSession(id);
    if (entry.session.closed) {
      this.forget(id);
      throw unknownSession(id);
    }
    clearTimeout(entry.timer);
    entry.timer = this.armTimer(id);
    return entry;
  }

  async stop(id: string): Promise<void> {
    const { session } = this.getEntry(id);
    this.forget(id);
    await session.close();
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) clearTimeout(entry.timer);
    await Promise.all(entries.map(entry => entry.session.close().catch(() => {})));
  }

  private newId(): string {
    let id: string;
    do id = randomBytes(4).toString('hex');
    while (this.entries.has(id));
    return id;
  }

  private armTimer(id: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const entry = this.entries.get(id);
      if (!entry) return;
      this.forget(id);
      entry.session.close().catch(() => {});
    }, this.idleMs);
    timer.unref();
    return timer;
  }

  /** Forget sessions whose handle closed on its own (e.g. a step timed out). */
  private prune(): void {
    for (const [id, entry] of this.entries) {
      if (entry.session.closed) this.forget(id);
    }
  }

  private forget(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
  }
}

function shuttingDown(): Error {
  return new Error('play sessions are shutting down');
}

function unknownSession(id: string): Error {
  return new Error(`unknown or expired session ${id}`);
}
