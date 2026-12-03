import { oldApi, newApi } from "@demo/api";

export function runWorker(jobId: string): string {
  return oldApi(jobId);
}

export { newApi };
