import { describe, expect, test } from "bun:test";
import { deriveReconnectBanner } from "./reconnect-state";

describe("deriveReconnectBanner", () => {
  test("hides banner in mock mode even when offline or reconnecting", () => {
    expect(
      deriveReconnectBanner({
        connectionState: "reconnecting",
        isOnline: false,
        isMock: true,
        notice: "Stream lost",
      }),
    ).toEqual({
      visible: false,
      offline: false,
      title: "",
      detail: "",
    });
  });

  test("hides banner when online and live or connecting", () => {
    expect(
      deriveReconnectBanner({
        connectionState: "live",
        isOnline: true,
        isMock: false,
      }).visible,
    ).toBe(false);

    expect(
      deriveReconnectBanner({
        connectionState: "connecting",
        isOnline: true,
        isMock: false,
      }).visible,
    ).toBe(false);
  });

  test("shows offline banner when browser is offline", () => {
    const model = deriveReconnectBanner({
      connectionState: "live",
      isOnline: false,
      isMock: false,
    });
    expect(model.visible).toBe(true);
    expect(model.offline).toBe(true);
    expect(model.title).toBe("Offline");
  });

  test("shows reconnecting banner with custom notice or fallback detail", () => {
    const withNotice = deriveReconnectBanner({
      connectionState: "reconnecting",
      isOnline: true,
      isMock: false,
      notice: "Live event stream disconnected.",
    });
    expect(withNotice.visible).toBe(true);
    expect(withNotice.offline).toBe(false);
    expect(withNotice.detail).toBe("Live event stream disconnected.");

    const withoutNotice = deriveReconnectBanner({
      connectionState: "reconnecting",
      isOnline: true,
      isMock: false,
      notice: "   ",
    });
    expect(withoutNotice.visible).toBe(true);
    expect(withoutNotice.detail).toContain("Retrying automatically");
  });
});
