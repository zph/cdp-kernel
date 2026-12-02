export declare const SUPPORTED_LOCK_VERSIONS: readonly string[];
export declare const UNRANGED: "*";
export declare const SCHEME: Readonly<{ JSR: "jsr"; NPM: "npm" }>;

export interface NpmPackage {
  dependencies: Map<string, string>;
}

export interface DenoLock {
  path: string;
  mtimeMs: number;
  size: number;
  version: "2" | "3" | "4" | "5";
  /** final URL -> sha256 hex */
  remote: Map<string, string>;
  redirects: Map<string, string>;
  /** "@scope/name@1.2.3" -> sha256 hex of the version meta */
  jsrIntegrity: Map<string, string>;
  /** "jsr:@scope/name@<range|*>" -> "1.2.3" */
  jsrPins: Map<string, string>;
  /** "npm:name@<range|*>" -> "1.2.3" (peer suffix stripped) */
  npmPins: Map<string, string>;
  /** "name@version" -> its dependency name -> version */
  npmPackages: Map<string, NpmPackage>;
}

/** Throws Error("cannot use lockfile <path>: <reason>") for an unknown version or unparseable text. */
export declare function parseDenoLock(text: string, path: string, stat: { mtimeMs: number; size: number }): DenoLock;
export declare function lockKey(scheme: "jsr" | "npm", name: string, range: string | null): string;
export declare function npmProjectFromLock(lock: DenoLock): {
  packageJson: { private: true; dependencies: Record<string, string>; overrides: Record<string, string | Record<string, string>> };
  multiVersion: string[];
  /** "parent -> child" pairs Bun's name-keyed overrides cannot express. */
  unexpressible: string[];
};
export declare function npmGraphHash(lock: DenoLock): string;
