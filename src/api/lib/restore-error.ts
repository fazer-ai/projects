// NOTE: fazer-ai/projects#947 (docs/portability.md 5.4). What a restore entry throws for a record
// whose shape a live write would refuse too (a malformed rule, a review with no approver), named by a
// stable code. The import's writer reports it as a loss and moves on; it is never a silent fix.
export class RestoreRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`restore refused: ${reason}`);
    this.name = "RestoreRefusedError";
  }
}
