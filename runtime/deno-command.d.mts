export declare const STDIO: Readonly<{ piped: "piped"; inherit: "inherit"; null: "null" }>;
export declare const STDIN_INHERIT_AS: "ignore";
export declare const UNSUPPORTED_COMMAND_OPTIONS: readonly string[];

export type StdioOption = "piped" | "inherit" | "null";

export interface CommandOptions {
  args?: string[];
  cwd?: string | URL;
  clearEnv?: boolean;
  env?: Record<string, string>;
  signal?: AbortSignal;
  stdin?: StdioOption;
  stdout?: StdioOption;
  stderr?: StdioOption;
  uid?: never;
  gid?: never;
  windowsRawArguments?: never;
}

export interface CommandStatus {
  success: boolean;
  code: number;
  signal: string | null;
}

export interface CommandOutput extends CommandStatus {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export declare class ChildProcess {
  readonly pid: number;
  readonly status: Promise<CommandStatus>;
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  output(): Promise<CommandOutput>;
  kill(signo?: string): void;
  ref(): void;
  unref(): void;
  [Symbol.asyncDispose](): Promise<void>;
}

export declare class Command {
  constructor(command: string | URL, options?: CommandOptions);
  spawn(): ChildProcess;
  output(): Promise<CommandOutput>;
  outputSync(): CommandOutput;
}
