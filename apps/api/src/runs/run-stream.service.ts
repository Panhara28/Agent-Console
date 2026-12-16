import type { ServerResponse } from "node:http";
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  type RunStreamMessage,
  RunStreamMessageSchema,
  TOO_MANY_STREAMS,
} from "@agent-console/shared";
import { SessionResolver } from "../access/session-resolver.service";
import { RunChanges } from "../jobs/run-changes.service";
import { PrismaService } from "../prisma/prisma.service";
import { RunsService } from "./runs.service";

export interface RunStreamOptions {
  /** The longest a stream goes without checking the session and reading again. */
  checkMs: number;
  /** A comment is sent after this long without a message, so proxies keep the connection. */
  heartbeatMs: number;
  /** A client that doesn't take what was sent for this long is cut off, also at the end. */
  stalledMs: number;
  maxPerUser: number;
  maxTotal: number;
}

export const RUN_STREAM_OPTIONS = Symbol("RUN_STREAM_OPTIONS");
export const DEFAULT_RUN_STREAM_OPTIONS: RunStreamOptions = {
  checkMs: 5_000,
  heartbeatMs: 15_000,
  stalledMs: 20_000,
  maxPerUser: 10,
  maxTotal: 500,
};

/** Events read and sent at a time: what one slow client can keep in memory. */
export const STREAM_BATCH = 50;
/** At a shutdown, the time a client has to take what was already sent. */
const SHUTDOWN_FLUSH_MS = 1_000;
/** How long a browser waits before it connects again. */
const RETRY_MS = 3_000;

export interface RunStreamRequest {
  runId: string;
  userId: string;
  /** Looked up again before every read. Never log it. */
  accessToken: string;
  /** Only events after this one are sent. */
  after: bigint;
  /** HEAD gets the headers and nothing else. */
  headersOnly: boolean;
}

/**
 * Streams a run to one browser. The database is the only source: a signal from RunChanges just
 * makes the next read come sooner.
 *
 * Every read is preceded by the same session lookup as a request. So a revoked session, a disabled
 * user, or an access token that expired or was replaced ends the stream within `checkMs` (a client
 * that reads slowly can add `stalledMs`), and nothing is read for it any more. A client that is
 * still signed in connects again and resumes.
 */
@Injectable()
export class RunStreamService implements OnModuleDestroy {
  private readonly logger = new Logger("RunStream");
  private readonly openPerUser = new Map<string, number>();
  private readonly open = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionResolver,
    private readonly runs: RunsService,
    private readonly changes: RunChanges,
    @Inject(RUN_STREAM_OPTIONS) private readonly options: RunStreamOptions,
  ) {}

  /** Ends every stream, so the HTTP server can close. Browsers connect to the new process. */
  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    await Promise.all(this.open);
  }

  /**
   * Resolves when the stream has ended and the client has everything, or was cut off: until then
   * it keeps its place. Rejects only before anything was sent.
   */
  async stream(request: RunStreamRequest, res: ServerResponse): Promise<void> {
    const release = this.reserve(request.userId);
    let done: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => (done = resolve));
    this.open.add(ended);
    try {
      // 404 for an unknown run. Every signed-in user may see every run, as with GET /runs/:id.
      await this.runs.get(request.runId);
      await this.send(request, res);
    } finally {
      release();
      this.open.delete(ended);
      done();
    }
  }

  /** Counted before the first await, so requests at the same time can't pass the limit together. */
  private reserve(userId: string): () => void {
    if (this.shutdown.signal.aborted || this.open.size >= this.options.maxTotal) {
      throw new ServiceUnavailableException("No more event streams can be opened now");
    }
    const mine = this.openPerUser.get(userId) ?? 0;
    if (mine >= this.options.maxPerUser) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: `You already have ${mine} event streams open`,
          code: TOO_MANY_STREAMS,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.openPerUser.set(userId, mine + 1);
    return () => {
      const left = (this.openPerUser.get(userId) ?? 1) - 1;
      if (left > 0) this.openPerUser.set(userId, left);
      else this.openPerUser.delete(userId);
    };
  }

  private async send(request: RunStreamRequest, res: ServerResponse): Promise<void> {
    const gone = new AbortController();
    const leave = () => gone.abort();
    // A response that waits behind another one on the same connection gets no "close" itself.
    const { socket } = res.req;
    res.once("close", leave);
    socket.once("close", leave);
    // A connection that breaks while we write. "close" follows.
    res.on("error", () => undefined);
    // The client may have left before we listened.
    if (res.destroyed || socket.destroyed) {
      socket.off("close", leave);
      return;
    }
    const cutOff = () => {
      res.destroy();
      gone.abort();
    };
    const stop = AbortSignal.any([gone.signal, this.shutdown.signal]);
    const wake = new Wake(stop);
    const unsubscribe = this.changes.subscribe(request.runId, () => wake.now());
    try {
      res.writeHead(HttpStatus.OK, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
        // nginx would collect the events otherwise.
        "X-Accel-Buffering": "no",
        // The connection isn't used again, so a shutdown never waits for it.
        Connection: "close",
      });
      if (!request.headersOnly)
        await this.loop(request, new Sink(res, stop, cutOff, this.options), wake);
    } catch (err) {
      // The status is sent already. The class name only: database errors can quote values.
      const name = err instanceof Error ? err.name : "unknown";
      this.logger.warn(`The event stream of run ${request.runId} ended early (${name})`);
    } finally {
      unsubscribe();
      wake.close();
      await this.finish(res, gone.signal, cutOff);
      socket.off("close", leave);
    }
  }

  /** Ends the response, and waits until the client has taken it. One that doesn't is cut off. */
  private async finish(res: ServerResponse, gone: AbortSignal, cutOff: () => void): Promise<void> {
    if (gone.aborted) return;
    await new Promise<void>((resolve) => {
      let timer = setTimeout(cutOff, this.options.stalledMs);
      const hurry = () => {
        clearTimeout(timer);
        timer = setTimeout(cutOff, SHUTDOWN_FLUSH_MS);
      };
      const finish = () => {
        clearTimeout(timer);
        gone.removeEventListener("abort", finish);
        this.shutdown.signal.removeEventListener("abort", hurry);
        resolve();
      };
      gone.addEventListener("abort", finish, { once: true });
      if (this.shutdown.signal.aborted) hurry();
      else this.shutdown.signal.addEventListener("abort", hurry, { once: true });
      res.end(finish);
    });
  }

  private async loop(request: RunStreamRequest, sink: Sink, wake: Wake): Promise<void> {
    let { after } = request;
    let shown: string | undefined;
    await sink.write(`retry: ${RETRY_MS}\n\n`);
    while (!wake.stopped) {
      wake.reset();
      const checkedAt = Date.now();
      const auth = await this.sessions.resolve(request.accessToken);
      // As AccessGuard: a user who has to change the password sees nothing else.
      if (!auth || auth.mustChangePassword) return;

      // Before the events: nothing is stored after a run has ended, so if it has ended here, the
      // read below sees all that is left.
      const run = await this.runs.get(request.runId);
      const ended = run.status === "succeeded" || run.status === "failed";
      const json = JSON.stringify(run);
      if (!ended && json !== shown) {
        await sink.message({ type: "run", run });
        shown = json;
      }

      const events = await this.prisma.jobEvent.findMany({
        where: { runId: request.runId, id: { gt: after } },
        orderBy: { id: "asc" },
        take: STREAM_BATCH,
        select: { id: true, jobId: true, type: true, payload: true, createdAt: true },
      });
      let complete = events.length < STREAM_BATCH;
      for (const { id, jobId, type, payload, createdAt } of events) {
        after = id;
        // What the worker reported, which isn't always how the run ended. `run` says that.
        if (type === "job_finished") continue;
        await sink.message(
          RunStreamMessageSchema.parse({
            id: id.toString(),
            jobId,
            type,
            payload,
            createdAt: createdAt.toISOString(),
            ...(type === "finding" ? { provisional: true } : {}),
          }),
        );
        // A client that reads slowly: look at the session again before the rest.
        if (Date.now() - checkedAt > this.options.checkMs) {
          complete = false;
          break;
        }
      }
      if (!complete) continue;
      if (ended) {
        await sink.message({ type: "run", run });
        return;
      }
      await sink.heartbeat();
      await wake.wait(this.options.checkMs);
    }
  }
}

/** Lets the loop sleep until there is something to do. */
class Wake {
  private pending = false;
  private resume: (() => void) | undefined;
  private readonly onStop = () => this.now();

  constructor(private readonly stop: AbortSignal) {
    stop.addEventListener("abort", this.onStop, { once: true });
  }

  get stopped(): boolean {
    return this.stop.aborted;
  }

  now(): void {
    this.pending = true;
    this.resume?.();
  }

  /** Call it before reading: a signal that comes during the read then isn't lost. */
  reset(): void {
    this.pending = false;
  }

  async wait(ms: number): Promise<void> {
    if (this.pending || this.stopped) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.resume = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.resume = undefined;
  }

  close(): void {
    this.stop.removeEventListener("abort", this.onStop);
  }
}

/** Writes server-sent events, and waits for a client that reads slowly. */
class Sink {
  private lastWrite = Date.now();

  constructor(
    private readonly res: ServerResponse,
    private readonly stop: AbortSignal,
    private readonly cutOff: () => void,
    private readonly options: Pick<RunStreamOptions, "heartbeatMs" | "stalledMs">,
  ) {}

  async message(message: RunStreamMessage): Promise<void> {
    // JSON has no raw line breaks, so no text can start a field or a message of its own.
    const id = message.type === "run" ? "" : `id: ${message.id}\n`;
    await this.write(`${id}data: ${JSON.stringify(message)}\n\n`);
  }

  async heartbeat(): Promise<void> {
    if (Date.now() - this.lastWrite >= this.options.heartbeatMs) await this.write(":\n\n");
  }

  async write(text: string): Promise<void> {
    if (this.stop.aborted) return;
    this.lastWrite = Date.now();
    if (this.res.write(text)) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.res.off("drain", finish);
        this.stop.removeEventListener("abort", finish);
        resolve();
      };
      // Aborts `stop`, which calls `finish`.
      const timer = setTimeout(this.cutOff, this.options.stalledMs);
      this.res.once("drain", finish);
      this.stop.addEventListener("abort", finish, { once: true });
    });
  }
}
