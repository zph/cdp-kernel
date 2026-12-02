export interface ImportMapEntry {
  key: string;
  address: string;
}
export interface ImportMap {
  imports: ImportMapEntry[];
  scopes: { scope: string; imports: ImportMapEntry[] }[];
}
/** Throws a TypeError naming the bad key. */
export declare function parseImportMap(json: unknown, configUrl: string): ImportMap;
/** null: a bare specifier the map does not cover. */
export declare function resolveImport(map: ImportMap, specifier: string, referrer: string): string | null;
