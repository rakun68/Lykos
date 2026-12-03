import { oldApi, newApi } from "@demo/api";

export function verifyAuth(token: string, sessionId: string): boolean {
  const checkedToken = oldApi(token);
  const checkedSession = oldApi(sessionId);
  return checkedToken.length > 0 && checkedSession.length > 0;
}

export { newApi };
