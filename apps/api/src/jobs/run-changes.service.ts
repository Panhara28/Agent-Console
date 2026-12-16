import { EventEmitter } from "node:events";
import { Injectable } from "@nestjs/common";

/**
 * Tells this process that a run may have changed. It carries no data: listeners read the database.
 * A missed signal only means waiting for the listener's next regular read, so this needs no Redis.
 */
@Injectable()
export class RunChanges {
  private readonly emitter = new EventEmitter().setMaxListeners(0);

  /** Call it after the change has committed. */
  notify(runId: string): void {
    this.emitter.emit(`run:${runId}`);
  }

  /** Returns the function that stops listening. The listener must not throw. */
  subscribe(runId: string, listener: () => void): () => void {
    this.emitter.on(`run:${runId}`, listener);
    return () => void this.emitter.off(`run:${runId}`, listener);
  }
}
