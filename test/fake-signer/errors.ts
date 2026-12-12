// The four signer error names (spec 14 §3). Callers branch on `name`, never on the class.

export class SignerRejected extends Error {
  constructor(message = 'the signer declined') {
    super(message);
    this.name = 'SignerRejected';
  }
}

export class SignerUnavailable extends Error {
  constructor(message = 'the signer is not reachable') {
    super(message);
    this.name = 'SignerUnavailable';
  }
}

/** Named `TimeoutError`: a request that got no answer within 5 minutes (14 §3). */
export class SignerTimeout extends Error {
  constructor(message = 'the signer did not answer in time') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/** Named `AbortError`: an aborted pairing or request (14 §3). */
export class SignerAborted extends Error {
  constructor(message = 'the request was aborted') {
    super(message);
    this.name = 'AbortError';
  }
}
