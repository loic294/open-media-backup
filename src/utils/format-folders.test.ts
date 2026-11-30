import { describe, expect, it } from "vitest";
import { formatFolderError, parseFormatFolders } from "./format-folders";

describe("format folder paths", () => {
  it("accepts any number of lines, preserves spaces and case, and saves portable separators", () => {
    const paths = Array.from({ length: 100 }, (_, i) => `Video Files\\Clips ${i}`);
    const parsed = parseFormatFolders(`\n DCIM/Photos \r\n${paths.join("\n")}\nDCIM/Photos\ndcim/Photos\n`);
    expect(parsed).toEqual(["DCIM/Photos", ...paths.map((p) => p.replaceAll("\\", "/")), "dcim/Photos"]);
    expect(formatFolderError(parsed)).toBeNull();
    expect(parseFormatFolders(" \n\r\n")).toEqual([]);
  });

  it.each([
    "/DCIM",
    "\\DCIM",
    "../escape",
    "DCIM/../escape",
    "./DCIM",
    "DCIM//Photos",
    "C:/DCIM",
    "C:\\DCIM",
    "\\\\server\\share",
    "\\\\?\\C:\\DCIM",
    "Clips.",
    "CON",
    "aux.txt",
    "COM1",
    "bad*name",
    "bad\0name",
  ])("rejects unsafe or nonportable input %s", (path) => {
    expect(formatFolderError(parseFormatFolders(path))).not.toBeNull();
  });
});
