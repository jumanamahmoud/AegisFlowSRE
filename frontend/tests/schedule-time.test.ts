import { afterEach, describe, expect, it } from "vitest";

import { resetPreferencesCache, setPreferences } from "@/lib/preferences";
import { handoverText, zonedInstant } from "@/lib/schedule-time";

afterEach(() => {
  window.localStorage.clear();
  resetPreferencesCache();
});

describe("handover times", () => {
  const s = { starts_on: "2026-12-08", handover_time: "09:00", time_zone: "America/Sao_Paulo" };

  it("finds the instant of a wall-clock time in a zone", () => {
    expect(zonedInstant("2026-12-08", "09:00", "America/Sao_Paulo").toISOString()).toBe("2026-12-08T12:00:00.000Z");
    expect(zonedInstant("2026-07-07", "09:00", "Europe/London").toISOString()).toBe("2026-07-07T08:00:00.000Z");
  });

  it("converts to the viewer's time zone", () => {
    expect(handoverText(s, "Asia/Tokyo")).toBe("Tuesdays at 09:00 (America/Sao_Paulo) · Tuesdays at 21:00 your time");
    expect(handoverText(s, "Pacific/Auckland")).toBe(
      "Tuesdays at 09:00 (America/Sao_Paulo) · Wednesdays at 01:00 your time",
    );
    expect(handoverText(s, "America/Sao_Paulo")).toBe("Tuesdays at 09:00 (America/Sao_Paulo)");
  });

  it("uses the 12-hour clock when chosen", () => {
    setPreferences({ clock: "12" });
    expect(handoverText(s, "Asia/Tokyo")).toBe(
      "Tuesdays at 9:00 am (America/Sao_Paulo) · Tuesdays at 9:00 pm your time",
    );
  });
});
