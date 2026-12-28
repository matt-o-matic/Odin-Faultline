import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  currentLinuxOwner,
  faultlinePathsForLinuxUser,
} from "./linux-user-context.js";

describe("Linux owning-user context", () => {
  it("rejects running the owning-user installer as root", () => {
    expect(() => currentLinuxOwner("linux", () => ({
      uid: 0,
      homedir: "/root",
    }))).toThrow(/not with sudo/i);
  });

  it("derives elevated paths from the OS account and validates ownership", async () => {
    const runner = vi.fn(async () =>
      "alice:x:1001:1001:Alice:/srv/home/alice:/bin/bash\n");
    const inspect = vi.fn(async () => ({
      canonicalPath: "/srv/home/alice",
      ownerId: 1001,
      directory: true,
    }));

    const paths = await faultlinePathsForLinuxUser(1001, runner, inspect);

    expect(runner).toHaveBeenCalledWith(
      "/usr/bin/getent",
      ["passwd", "1001"],
    );
    expect(paths.user.config).toBe("/srv/home/alice/.config/faultline");
    expect(paths.machine.install).toBe("/opt/faultline");
  });

  it("rejects mismatched home ownership", async () => {
    await expect(faultlinePathsForLinuxUser(
      1001,
      async () => "alice:x:1001:1001:Alice:/home/alice:/bin/bash\n",
      async () => ({
        canonicalPath: "/home/alice",
        ownerId: 1002,
        directory: true,
      }),
    )).rejects.toThrow(/ownership/i);
  });
});
