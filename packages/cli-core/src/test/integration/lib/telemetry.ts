import { vi } from "vitest";
import { markTelemetryNoticeShown } from "../../../startup/config.ts";
import { http } from "./harness.ts";

/** Where integration tests point telemetry (`CLERK_TELEMETRY_URL`); the harness's fetch mock captures it. */
export const TELEMETRY_URL = "https://test-telemetry.clerk.com/v1/event";

/** Telemetry on and past the notice; the endpoint is left for the test to mock. */
export async function pastNotice(): Promise<void> {
  await markTelemetryNoticeShown();
  vi.stubEnv("CLERK_TELEMETRY_URL", TELEMETRY_URL);
}

/** Telemetry on, past the notice, endpoint mocked: the shape every send test wants. */
export async function readyToSend(): Promise<void> {
  await pastNotice();
  http.mock({ "test-telemetry.clerk.com": {} });
}
