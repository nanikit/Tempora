import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path/join";
import { readCommand } from "../scripts/process.ts";

Deno.test("Source snapshots build without Git history for isolated testing", async () => {
  const copy = await Deno.makeTempDir({ prefix: "tempora-version-" });
  const project = join(copy, "Tempora.csproj");
  const buildVersion = (...options: string[]) =>
    readCommand("dotnet", [
      "msbuild",
      project,
      "-restore",
      "-t:Build",
      "-getProperty:Version",
      "-p:VersionPrefix=2.3.4",
      ...options,
    ]);

  try {
    await Deno.copyFile(new URL("../Tempora.csproj", import.meta.url), project);
    assertEquals(await buildVersion(), "2.3.4");

    await readCommand("git", ["init", "--quiet", copy]);
    assertEquals(await buildVersion(), "2.3.4");
    assertEquals(await buildVersion("-p:GitVersion=false"), "2.3.4");
    assertEquals(
      await buildVersion(),
      "2.3.4",
      "A build with GitVersion=false must not cache a failed Git lookup for the next build",
    );

    const repo = join(copy, "source");
    const commit = await createSourceCommit(repo);
    const version = await buildVersion(`-p:GitInfoBaseDir=${repo}`);
    assert(version.endsWith(`.${commit}`), `Expected ${commit} in ${version}`);
  } finally {
    await Deno.remove(copy, { recursive: true });
  }
});

async function createSourceCommit(repo: string) {
  await readCommand("git", ["init", "--quiet", repo]);
  const git = (...args: string[]) => readCommand("git", ["-C", repo, ...args]);
  await git(
    "-c",
    "user.name=Tempora",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-m",
    "Initial commit",
  );
  return git("rev-parse", "--short", "HEAD");
}
