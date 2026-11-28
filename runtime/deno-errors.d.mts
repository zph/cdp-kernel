export declare const DENO_ERROR_NAMES: readonly string[];
export declare const TYPE_ERROR: "TypeError";
export declare const ERRNO_TO_ERROR_CLASS: Readonly<Record<string, string>>;
export declare function createDenoErrors(): Record<string, new (message?: string, options?: ErrorOptions) => Error & { code?: string }>;
export declare const DENO_ERRORS: Record<string, new (message?: string, options?: ErrorOptions) => Error & { code?: string }>;
export declare function mapSystemError<E>(err: E, options?: { keepCode?: boolean }): E | Error;
