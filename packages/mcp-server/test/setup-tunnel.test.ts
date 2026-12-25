import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// deploy/setup-tunnel.sh on a pretend Mac: the programs it calls are stand-ins that note how they were called.
const script = fileURLToPath(new URL("../../../deploy/setup-tunnel.sh", import.meta.url));
const TUNNEL = "11111111-1111-1111-1111-111111111111";

async function pretendMac(programs: Record<string, string> = {}) {
  const home = await mkdtemp(join(tmpdir(), "gesso-setup-"));
  const bin = join(home, "bin");
  const calls = join(home, "calls.log");
  await mkdir(bin);
  await mkdir(join(home, ".cloudflared"));
  await writeFile(join(home, ".cloudflared/cert.pem"), "");
  await writeFile(join(home, `.cloudflared/${TUNNEL}.json`), "{}");
  await mkdir(join(home, ".gesso/server/logs"), { recursive: true });
  const all: Record<string, string> = {
    uname: `[ "$1" = -s ] && echo Darwin || echo arm64`,
    brew: "",
    curl: "echo ok",
    launchctl: `[ "$1" = print ] && exit 1 || exit 0`,
    cloudflared: `case "$*" in *"tunnel list"*) echo '[{"id":"${TUNNEL}","deleted_at":"0001-01-01T00:00:00Z"}]';; *) echo ok;; esac`,
    npx: "",
    // The real Node, except that Gesso itself isn't built.
    node: `case "$1" in *build.mjs) exit 0;; esac; exec "${process.execPath}" "$@"`,
    ...programs,
  };
  for (const [name, body] of Object.entries(all)) {
    await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  }
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) =>
      execFile("/bin/bash", [script, ...args], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } }, (error, stdout, stderr) =>
        done({ code: error ? Number(error.code) : 0, out: stdout + stderr }),
      ),
    );
  return { home, run, calls: () => readFile(calls, "utf8") };
}

describe.skipIf(process.platform === "win32")("deploy/setup-tunnel.sh", () => {
  it("installs with the repo's own pnpm version when Node comes without corepack, as from Node 25", { timeout: 30_000 }, async () => {
    const mac = await pretendMac();
    const { code, out } = await mac.run();
    expect(out).not.toMatch(/not found/);
    expect(code).toBe(0);
    const { packageManager } = JSON.parse(await readFile(join(dirname(script), "../package.json"), "utf8")) as { packageManager: string };
    expect(await mac.calls()).toContain(`npx -y ${packageManager} install --frozen-lockfile`);
    expect(await mac.calls()).toMatch(/launchctl bootstrap .*run\.gesso\.server\.plist/);
  });

  it("says that nothing was updated when it stops before the restart", { timeout: 30_000 }, async () => {
    const mac = await pretendMac({ npx: "echo 'no network' >&2; exit 1" });
    const { code, out } = await mac.run();
    expect(code).not.toBe(0);
    expect(out).toMatch(/The update stopped/);
    expect(out).not.toMatch(/is live/);
    expect(await mac.calls()).not.toMatch(/launchctl bootstrap/);
  });

  it("hides private links in --status, which people share", async () => {
    const mac = await pretendMac();
    await writeFile(join(mac.home, ".gesso/server/server.env"), "PORT=3333\n");
    await writeFile(join(mac.home, ".gesso/server/logs/tunnel.log"), "ERR dest=https://mcp.gesso.run/dl/gdl_AbC-123_x/main.png type=http\nERR dest=https://mcp.gesso.run/u/gul_Zz9-8_y type=http\nERR dest=https://mcp.gesso.run/mcp/s3cretKey type=http\n");
    const { out } = await mac.run("--status");
    expect(out).toContain("last lines of tunnel.log");
    expect(out).not.toMatch(/AbC-123|Zz9-8|s3cretKey/);
  });
});
