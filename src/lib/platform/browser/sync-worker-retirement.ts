/** A failed native retirement is a physical ownership fault, never safe retry evidence. */
export class SyncWorkerRetirementError extends Error {
  constructor() { super('Network worker retirement could not be established'); this.name = 'SyncWorkerRetirementError'; }
}
