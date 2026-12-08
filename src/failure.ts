// A failure the user is told about: `message` is the error code in the response.
export class Failure extends Error {
  constructor(
    readonly status: 413 | 415 | 502 | 503 | 504,
    code: string,
  ) {
    super(code);
    this.name = "Failure";
  }
}
