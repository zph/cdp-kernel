export declare const JSR_URL_ENV: "JSR_URL";
export declare const JSR_DEFAULT_URL: "https://jsr.io/";
export declare const JSR_NAME_PATTERN: RegExp;
export declare const JSR_CHECKSUM_PREFIX: "sha256-";

export interface Semver {
  satisfies(version: string, range: string): boolean;
  /** -1, 0 or 1 */
  order(a: string, b: string): number;
}
export interface JsrPackageMeta {
  versions: Record<string, { yanked?: boolean }>;
}
export interface JsrVersionMeta {
  exports: string | Record<string, string>;
}

/** TypeError naming the specifier when it is not `jsr:@scope/name[@range][/subpath]`. subpath has no leading slash. */
export declare function parseJsrSpecifier(spec: string): { scope: string; name: string; range: string | null; subpath: string };
/** Highest non-yanked match; prereleases only if the range names one; `*`/null = all stable. */
export declare function pickVersion(meta: JsrPackageMeta, range: string | null, semver: Semver): string | null;
/** The module path as in the manifest ("/src/x.ts"); throws naming the package and subpath. */
export declare function resolveExport(versionMeta: JsrVersionMeta, pkg: string, subpath: string): string;
