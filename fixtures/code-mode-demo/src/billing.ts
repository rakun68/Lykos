import { oldApi, newApi } from "@demo/api";

export function chargeCustomer(invoiceId: string, customerId: string): string {
  const inv = oldApi(invoiceId);
  const cust = oldApi(customerId);
  return `${inv}:${cust}`;
}

export { newApi };
