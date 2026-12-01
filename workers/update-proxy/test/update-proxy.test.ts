import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { assetNameFromUrl, compareSemver, selectPlatform } from "../src/index";

describe("compareSemver", () => {
  it("sorts normal versions and ignores a leading v", () => {
    expect(compareSemver("v0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("1.2.0", "1.2")).toBe(0);
    expect(compareSemver("1.2.3", "1.3.0")).toBe(-1);
  });

  it("treats stable releases as newer than prereleases", () => {
    expect(compareSemver("1.0.0", "1.0.0-beta.1")).toBe(1);
    expect(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10")).toBe(-1);
  });
});

describe("selectPlatform", () => {
  const manifest = {
    version: "0.2.0",
    platforms: {
      "darwin-aarch64": {
        url: "https://github.com/loic294/open-media-backup/releases/download/v0.2.0/app-aarch64.app.tar.gz",
        signature: "sig-a",
      },
      "windows-x86_64": {
        url: "https://github.com/loic294/open-media-backup/releases/download/v0.2.0/app-x64.msi",
        signature: "sig-w",
      },
    },
  };

  it("selects by target-arch key", () => {
    expect(selectPlatform(manifest, "darwin", "aarch64")?.signature).toBe("sig-a");
    expect(selectPlatform(manifest, "linux", "x86_64")).toBeNull();
  });

  it("extracts the installer asset name", () => {
    expect(
      assetNameFromUrl("https://example.com/releases/download/v0.2.0/Open%20Media%20Backup.dmg?download=1"),
    ).toBe("Open Media Backup.dmg");
  });
});

describe("public release routes", () => {
  const releaseBase = "https://github.com/loic294/open-media-backup/releases/latest/download";
  const manifest = {
    version: "0.1.43",
    notes: "Release notes",
    pub_date: "2026-11-30T05:59:12Z",
    platforms: {
      "darwin-aarch64": {
        url: "https://github.com/loic294/open-media-backup/releases/download/v0.1.43/Open.Media.Backup_universal.app.tar.gz",
        signature: "signed-update",
      },
    },
  };
  const fetchMock = vi.fn<typeof fetch>();
  const cachePut = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.stubGlobal("caches", {
      open: vi.fn().mockResolvedValue({
        match: vi.fn().mockResolvedValue(undefined),
        put: cachePut,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://api.github.com/"))
        return new Response("API rate limit exceeded", { status: 403 });
      if (url === `${releaseBase}/latest.json`) return Response.json(manifest);
      if (url === `${releaseBase}/Open.Media.Backup_universal.app.tar.gz`)
        return new Response("installer", { headers: { "Content-Type": "application/gzip" } });
      return new Response("Not found", { status: 404 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("reports up to date even when the GitHub REST API is rate-limited", async () => {
    const response = await worker.fetch(new Request("https://updates.test/darwin/aarch64/0.1.43"), {});
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("serves signed update metadata without the REST API", async () => {
    const response = await worker.fetch(new Request("https://updates.test/darwin/aarch64/0.1.42"), {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: manifest.version,
      notes: manifest.notes,
      pub_date: manifest.pub_date,
      url: "https://updates.test/download/Open.Media.Backup_universal.app.tar.gz",
      signature: "signed-update",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const request = fetchMock.mock.calls[0][0];
    expect(request instanceof Request && request.url).toBe(`${releaseBase}/latest.json`);
    expect(cachePut).toHaveBeenCalledOnce();
  });

  it("streams installers without querying the REST API", async () => {
    const response = await worker.fetch(
      new Request("https://updates.test/download/Open.Media.Backup_universal.app.tar.gz"),
      {},
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/gzip");
    expect(await response.text()).toBe("installer");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not turn a missing release manifest into an up-to-date response", async () => {
    fetchMock.mockResolvedValue(new Response("Not found", { status: 404 }));
    const response = await worker.fetch(new Request("https://updates.test/darwin/aarch64/0.1.43"), {});
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("latest.json download failed: 404");
    expect(cachePut).not.toHaveBeenCalled();
  });
});
