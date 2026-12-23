/**
 * A reorder request that names the wrong rows.
 *
 * It answers 400 rather than 500. Duplicates, gaps,
 * ids from another project and a target scene from another film are all things
 * the caller got wrong, and a client that rolls back on any failure needs to be
 * able to tell that apart from the database being unavailable.
 */
export class ReorderError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ReorderError";
  }
}
