import { describe, expect, test } from "bun:test";
import { CERTIFICATE_EXPIRY_ALERT_DAYS } from "@neotamia/ntacorn-contracts";
import { daysLeft, expiryThreshold } from "@/certificates/expiry";

// Thresholds of the daily expiry alerts (M5-L): J-30, J-14, J-7 and J-1.

const DAY_MS = 86_400_000;
const now = new Date("2026-12-26T12:00:00Z");
const inDays = (days: number) => new Date(now.getTime() + days * DAY_MS);

describe("expiry thresholds", () => {
  test("the days left round up, and an expired certificate has none", () => {
    expect(daysLeft(inDays(20), now)).toBe(20);
    expect(daysLeft(inDays(6.2), now)).toBe(7);
    expect(daysLeft(inDays(0.1), now)).toBe(1);
    expect(daysLeft(inDays(-3), now)).toBe(0);
  });

  test("each expiry falls under the smallest threshold not below its days left", () => {
    expect(CERTIFICATE_EXPIRY_ALERT_DAYS).toEqual([30, 14, 7, 1]);
    expect(expiryThreshold(31)).toBeUndefined();
    expect(expiryThreshold(30)).toBe(30);
    expect(expiryThreshold(20)).toBe(30);
    expect(expiryThreshold(15)).toBe(30);
    expect(expiryThreshold(14)).toBe(14);
    expect(expiryThreshold(8)).toBe(14);
    expect(expiryThreshold(7)).toBe(7);
    expect(expiryThreshold(2)).toBe(7);
    expect(expiryThreshold(1)).toBe(1);
    expect(expiryThreshold(0)).toBe(1);
  });
});
