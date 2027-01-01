// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { formatTitleWithCount, notifyQueueEmpty, stripTitleCount } from "../components/ui/queue-notifications";

const notifications: Array<{ title: string; body?: string }> = [];

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  notifications.length = 0;
  class FakeNotification {
    static permission: NotificationPermission = "granted";
    static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
    constructor(title: string, options?: NotificationOptions) {
      notifications.push({ title, body: options?.body });
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("tab title shows active job count and restores cleanly at 0", () => {
  expect(formatTitleWithCount("Valryn Studio", 3)).toBe("(3) Valryn Studio");
  expect(formatTitleWithCount("(3) Valryn Studio", 1)).toBe("(1) Valryn Studio");
  expect(formatTitleWithCount("(1) Valryn Studio", 0)).toBe("Valryn Studio");
  expect(stripTitleCount("(12) My Film — Valryn")).toBe("My Film — Valryn");
});

test("queue empty sends one notification with finished/failed counts and deduplicates across multiple tabs", () => {
  // Two tabs receive the same queue-empty event simultaneously.
  notifyQueueEmpty(4, 1, "tab-a");
  notifyQueueEmpty(4, 1, "tab-b");
  vi.advanceTimersByTime(200);
  expect(notifications).toEqual([{ title: "Valryn Studio — Queue finished", body: "4 finished, 1 failed" }]);

  // A third tab firing within the dedupe window also does not duplicate.
  notifyQueueEmpty(4, 1, "tab-c");
  vi.advanceTimersByTime(200);
  expect(notifications).toHaveLength(1);
});

test("does not request permission or send notification when permission is not granted", () => {
  (Notification as any).permission = "default";
  notifyQueueEmpty(2, 0, "tab-a");
  vi.advanceTimersByTime(200);
  expect(notifications).toHaveLength(0);
  expect(Notification.requestPermission).not.toHaveBeenCalled();
});
