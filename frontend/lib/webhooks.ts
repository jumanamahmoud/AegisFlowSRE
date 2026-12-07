import { config } from "./config";
import type { AlertSourceName } from "./types";

/** Where a monitoring tool sends its alerts. With the /backend proxy that is
 * this dashboard's own address. */
export function webhookUrl(
  source: AlertSourceName,
  origin: string = typeof window === "undefined" ? "" : window.location.origin,
): string {
  const base = config.apiUrl.startsWith("/") ? `${origin}${config.apiUrl}` : config.apiUrl;
  return `${base}/alerts/webhooks/${source}`;
}

/** How each tool sends the key (see backend/core/api_keys.py and docs/alert-intake.md). */
export const KEY_HEADER_HELP: Record<AlertSourceName, string> = {
  alertmanager: "Authorization: Bearer <key> (http_config → authorization)",
  grafana: "Authorization: Bearer <key> (contact point → Authorization header)",
  datadog: "X-API-Key: <key> (webhook → custom headers)",
  cloudwatch: "Basic auth with the key as the password, in the SNS subscription URL",
};
