import { oldApi, newApi } from "@demo/api";

export function buildReport(reportName: string): string {
  return oldApi(reportName);
}

export { newApi };
