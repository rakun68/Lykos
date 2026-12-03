import { oldApi, newApi } from "@demo/api";

export function runLegacy(legacyKey: string, fallbackKey: string): string {
  const primary = oldApi(legacyKey);
  const backup = oldApi(fallbackKey);
  return primary || backup;
}

export { newApi };
