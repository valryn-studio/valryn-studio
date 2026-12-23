import { t } from "@/src/i18n";
/** A write is complete only after an HTTP success, not merely a resolved fetch. */
export async function checkedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (!response.ok) {
    const body = await response
      .clone()
      .json()
      .catch(() => ({}));
    throw new Error(body.error || t("request.failed", { status: response.status }));
  }
  return response;
}
