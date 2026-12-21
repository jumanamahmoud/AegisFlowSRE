"use client";

import Link from "next/link";
import { useMemo } from "react";

import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Select } from "@/components/ui/field";
import { formatDateTime } from "@/lib/format";
import {
  type Clock,
  type Theme,
  detectedTimeZone,
  setPreferences,
  usePreferences,
} from "@/lib/preferences";

const THEMES: { value: Theme; label: string; hint: string }[] = [
  { value: "light", label: "Light", hint: "Always light" },
  { value: "dark", label: "Dark", hint: "Always dark" },
  { value: "system", label: "System", hint: "Follows this computer's setting" },
];

function allTimeZones(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
}

export default function GeneralSettings() {
  const prefs = usePreferences();
  const detected = detectedTimeZone();
  const zones = useMemo(() => [...new Set(["UTC", ...allTimeZones()])].sort(), []);
  const example = formatDateTime(new Date().toISOString());

  return (
    <>
      <Card>
        <CardHeader title="Appearance" description="Kept in this browser" />
        <CardBody>
          <fieldset>
            <legend className="sr-only">Theme</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {THEMES.map((t) => (
                <label
                  key={t.value}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-muted/60"
                >
                  <input
                    type="radio"
                    name="theme"
                    value={t.value}
                    checked={prefs.theme === t.value}
                    onChange={() => setPreferences({ theme: t.value })}
                    className="mt-0.5"
                  />
                  <span>
                    <span className="block font-medium">{t.label}</span>
                    <span className="text-xs text-muted-foreground">{t.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Date and time"
          description="Every time in AegisFlow is shown in your time zone, so a shift set up elsewhere appears at your local time"
        />
        <CardBody className="space-y-4">
          <Field
            label="Time zone"
            htmlFor="settings-zone"
            hint={
              prefs.timeZone
                ? "Chosen by you. On-call emails use it too."
                : `Detected from this computer${detected ? ` (${detected})` : ""}. On-call emails use it too.`
            }
          >
            <Select
              id="settings-zone"
              value={prefs.timeZone ?? ""}
              onChange={(e) => setPreferences({ timeZone: e.target.value || null })}
            >
              <option value="">Automatic{detected ? ` (${detected})` : ""}</option>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Clock" htmlFor="settings-clock" hint={`Now: ${example}`}>
            <Select
              id="settings-clock"
              value={prefs.clock}
              onChange={(e) => setPreferences({ clock: e.target.value as Clock })}
            >
              <option value="24">24-hour (16:30)</option>
              <option value="12">12-hour (4:30 pm)</option>
            </Select>
          </Field>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Account" />
        <CardBody className="text-sm">
          Your name, password and signed-in devices are on{" "}
          <Link href="/account" className="underline underline-offset-4">
            My account
          </Link>
          .
        </CardBody>
      </Card>
    </>
  );
}
