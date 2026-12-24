import * as Data from "effect/Data";

export class NvimError extends Data.TaggedError("NvimError")<{ cause: unknown }> {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export class LoginCancelled extends Data.TaggedError("LoginCancelled") {
  override get message() {
    return "Login cancelled";
  }
}

/** Ends the program before it gets going: just the message, no stack. */
export class Stop extends Data.TaggedError("Stop")<{ message: string; code: number }> {}
