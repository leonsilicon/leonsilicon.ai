/** The caller exhausted its budget before issuing the Matrix request. */
export class CryptoRequestDeferred extends Error {}

export class CryptoRequestParked extends Error {
  readonly operation: "upload" | "claim";

  constructor(operation: "upload" | "claim") {
    super("A Matrix key " + operation + " requires reconciliation");
    this.operation = operation;
  }
}
