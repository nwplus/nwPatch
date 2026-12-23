import { describe, expect, it } from "vitest";
import {
  type Device,
  fromScreenshot,
  HALF,
  inferViewport,
  LAPTOP,
  PHONE,
} from "../src/viewport.ts";

describe("viewport inference", () => {
  it("reads full screenshots by pixel size, portrait or landscape", () => {
    expect(fromScreenshot(1179, 2556)).toEqual({ width: 393, height: 852 });
    expect(fromScreenshot(1290, 2796)).toEqual({ width: 430, height: 932 });
    expect(fromScreenshot(3024, 1964)).toEqual({ width: 1512, height: 982 });
    expect(fromScreenshot(2556, 1179)).toEqual({ width: 852, height: 393 });
  });

  it("treats crops as unknown", () => {
    expect(fromScreenshot(812, 433)).toBeNull();
    expect(fromScreenshot(undefined, undefined)).toBeNull();
  });

  it("falls back to the words", () => {
    const fromWords = (words: string, device: Device) => inferViewport([], words, device);
    expect(fromWords("breaks if half screen", "laptop")).toEqual(HALF);
    expect(fromWords("on mobile the frames overlap", "unknown")).toEqual(PHONE);
    expect(fromWords("cut off at 375px", "phone")).toEqual({ width: 375, height: 852 });
    expect(fromWords("at 1280x720", "unknown")).toEqual({ width: 1280, height: 720 });
    expect(fromWords("looks fine in full 16:9", "unknown")).toEqual(LAPTOP);
    expect(fromWords("the sheep is missing a period", "unknown")).toBeNull();
  });

  it("lets half screen and px words override a full-display screenshot", () => {
    const mac = [{ w: 3024, h: 1964 }];
    expect(inferViewport(mac, "breaks at half screen", "laptop")).toEqual(HALF);
    expect(inferViewport(mac, "cut off at 900px", "laptop")).toEqual({ width: 900, height: 900 });
  });

  it("prefers a known device's screenshot over generic words", () => {
    expect(
      inferViewport(
        [
          { w: 500, h: 300 },
          { w: 1179, h: 2556 },
        ],
        "on my laptop",
        "laptop",
      ),
    ).toEqual(PHONE);
    expect(inferViewport([{ w: 500, h: 300 }], "on my laptop", "laptop")).toEqual(LAPTOP);
  });

  it("ignores WxH words that only repeat an attached image's size", () => {
    expect(inferViewport([{ w: 1179, h: 2556 }], "screenshot is 1179x2556", "phone")).toEqual(
      PHONE,
    );
    expect(
      inferViewport([{ w: 800, h: 600 }], "800x600 crop, broken at 1024x768", "unknown"),
    ).toEqual({ width: 1024, height: 768 });
  });
});
