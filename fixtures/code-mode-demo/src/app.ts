import { oldApi, newApi } from "@demo/api";

export function startApp(userInput: string, configPath: string): string[] {
  const first = oldApi(userInput);
  const second = oldApi(configPath);
  return [first, second];
}

export { newApi };
