import { assert, assertEquals, assertRejects } from "@std/assert";
import { stubProperty } from "@std/testing/unstable-stub-property";
import {
  planPreparation,
  prepareWorkflow,
  publicationFiles,
} from "../.github/scripts/plan-preparation.ts";
import {
  type Boundary,
  otherSha,
  outputs,
  releaseArtifacts,
  repository,
  run,
  scenario,
  sourceSha,
} from "./release-boundary.ts";

const release = { commit: sourceSha, runId: 50, trigger: "release" } as const;
const push = { commit: sourceSha, runId: 20, trigger: "push" } as const;

scenario(
  "A release uses the exact downloads from a finished main push",
  async (boundary) => {
    request(boundary);
    boundary.runs([run(10)]);
    boundary.jobs(10);
    boundary.artifacts(10);
    await runPreparation();
    const sourceRunId = Number((await outputs()).match(/^run-id=(\d+)$/m)?.[1]);
    assertEquals(
      await publicationFiles(repository, {
        runId: release.runId,
        sourceRunId,
      }),
      { "artifact-ids": "201,202,203,204", "skip-decompress": "true" },
    );
  },
);

scenario(
  "An earlier manual build can supply a bundled download after main moves",
  async (boundary) => {
    request(boundary);
    boundary.runs([], {
      manual: [
        run(10, { event: "workflow_dispatch", head_sha: otherSha }),
      ],
    });
    boundary.jobs(10, [{
      id: 101,
      name: "Test",
      conclusion: "success",
      steps: [{ name: `Checkout source ${sourceSha}` }],
    }]);
    boundary.artifacts(10, [{
      id: 201,
      name: "release-artifacts",
      expired: false,
    }]);
    const plan = await planPreparation(repository, release);
    assert(plan.action === "reuse");
    assertEquals(
      await publicationFiles(repository, {
        runId: release.runId,
        sourceRunId: plan.runId,
      }),
      { "artifact-ids": "201", "skip-decompress": "false" },
    );
  },
);

scenario(
  "A queued push leaves the release free to prepare its own downloads",
  async (boundary) => {
    request(boundary);
    boundary.runs([run(10, { status: "pending", conclusion: null })]);
    boundary.jobs(10, []);
    const plan = await planPreparation(repository, release);
    assert(plan.action === "test");
    boundary.artifacts(release.runId);
    assertEquals(
      await publicationFiles(repository, {
        runId: release.runId,
        sourceRunId: plan.runId,
      }),
      { "artifact-ids": "201,202,203,204", "skip-decompress": "true" },
    );
  },
);

scenario(
  "Failed tests block a release without repeating the tests",
  async (boundary) => {
    request(boundary);
    boundary.runs([run(10, { conclusion: "failure" })]);
    boundary.jobs(10, [{ id: 101, name: "Test", conclusion: "failure" }]);
    await assertRejects(
      () => planPreparation(repository, release),
      Error,
      "No successful test",
    );
  },
);

scenario(
  "Expired files are rebuilt at their original version without retesting",
  async (boundary) => {
    request(boundary);
    boundary.runs([run(10)]);
    boundary.jobs(10);
    boundary.artifacts(
      10,
      releaseArtifacts().map((a, i) => ({ ...a, expired: i === 2 })),
    );
    assertEquals(await planPreparation(repository, release), {
      action: "export",
      runId: 50,
      version: "1.5.4",
    });
  },
);

scenario(
  "A release can recover a failed upload once per request",
  async (boundary) => {
    request(boundary);
    const previous = run(40, {
      head_branch: "release",
      path: ".github/workflows/release.yml",
      conclusion: "failure",
    });
    boundary.runs([], { releases: [previous] });
    boundary.jobs(40, [
      { id: 1, name: "Prepare / Test", conclusion: "success" },
      {
        id: 2,
        name: "Prepare / Retry upload",
        conclusion: "failure",
        steps: [{ name: "Apply build version 1.2.3" }],
      },
    ]);
    await assertRejects(
      () => planPreparation(repository, push),
      Error,
      "already retried",
    );
    await runPreparation();
    assertEquals(await outputs(), "action=export\nrun-id=50\nversion=1.2.3\n");
    boundary.runs([], {
      releases: [{
        ...previous,
        id: 50,
        run_attempt: 2,
        status: "in_progress",
        conclusion: null,
      }],
    });
    boundary.jobs(50, [
      { id: 1, name: "Prepare / Test", conclusion: "success" },
      { id: 2, name: "Prepare / Retry upload", conclusion: "failure" },
    ]);
    await assertRejects(
      () => planPreparation(repository, release),
      Error,
      "already retried",
    );
  },
);

scenario(
  "Only the requested source on a trusted branch supplies downloads",
  async (boundary) => {
    request(boundary);
    boundary.runs(
      [
        run(11, { event: "pull_request" }),
        run(12, { head_repository: { full_name: "fork/Tempora" } }),
        run(13, { path: "other.yml" }),
      ],
      {
        releases: [run(14, {
          head_branch: "other",
          path: ".github/workflows/release.yml",
        })],
      },
    );
    const plan = await planPreparation(repository, release);
    assertEquals(plan, { action: "test", runId: 50 });
  },
);

scenario(
  "A repeated release skips only a matching published tag",
  async (boundary) => {
    request(boundary, { published: true, createdAt: "2020-01-01T00:00:00Z" });
    assertEquals(await planPreparation(repository, release), {
      action: "skip",
    });
    request(boundary, { published: true, tag: otherSha });
    boundary.runs([]);
    const plan = await planPreparation(repository, release);
    assertEquals(plan, { action: "test", runId: 50 });
  },
);

scenario(
  "Time spent waiting and preparing counts toward the release deadline",
  async (boundary) => {
    request(boundary, { createdAt: "2020-01-01T00:00:00Z" });
    await assertRejects(
      () => planPreparation(repository, release),
      Error,
      "Timed out",
    );
    await assertRejects(
      () => publicationFiles(repository, { runId: 50, sourceRunId: 50 }),
      Error,
      "Timed out",
    );
  },
);

scenario(
  "Missing downloads stop publication after preparation",
  async (boundary) => {
    request(boundary);
    boundary.artifacts(50, []);
    await assertRejects(
      () => publicationFiles(repository, { runId: 50, sourceRunId: 50 }),
      Error,
      "Missing",
    );
  },
);

scenario("A failed lookup cannot start a fresh build", async (boundary) => {
  boundary.ghExitCode = 1;
  await assertRejects(
    () => planPreparation(repository, push),
    Error,
    "exit code 1",
  );
});

scenario(
  "A main push reuses tests while the same commit is being published",
  async (boundary) => {
    boundary.runs([], {
      releases: [run(30, {
        head_branch: "release",
        path: ".github/workflows/release.yml",
        status: "in_progress",
        conclusion: null,
      })],
    });
    boundary.jobs(30, [
      { id: 101, name: "Prepare / Test", conclusion: "success" },
      { id: 102, name: "Prepare / Upload", conclusion: "failure" },
      { id: 103, name: "Prepare / Retry upload", conclusion: "success" },
    ]);
    boundary.artifacts(30);
    assertEquals(await planPreparation(repository, push), {
      action: "reuse",
      runId: 30,
    });
  },
);

scenario(
  "Repeated preparation reuses successful tests from a previous run",
  async (boundary) => {
    boundary.runs([], {
      manual: [run(10, {
        event: "workflow_dispatch",
        conclusion: "failure",
        head_sha: otherSha,
        display_title: `Test ${sourceSha}`,
      })],
    });
    boundary.jobs(10, [{ id: 101, name: "gdUnit4", conclusion: "success" }]);
    assertEquals(await planPreparation(repository, push), {
      action: "export",
      runId: 20,
      version: undefined,
    });
  },
);

scenario(
  "Packaging retries retain successful tests from an earlier attempt",
  async (boundary) => {
    boundary.runs([run(10, { conclusion: "failure", run_attempt: 2 })]);
    boundary.jobs(10, [
      { id: 101, name: "Test", conclusion: "success" },
      { id: 102, name: "Export Game", conclusion: "failure" },
      { id: 103, name: "Export Game", conclusion: "cancelled" },
    ]);
    assertEquals(await planPreparation(repository, push), {
      action: "export",
      runId: 20,
      version: undefined,
    });
  },
);

scenario(
  "Workflow reruns retain tests passed in an earlier attempt of the same run",
  async (boundary) => {
    boundary.runs([
      run(10, { status: "in_progress", conclusion: null, run_attempt: 2 }),
    ]);
    boundary.jobs(10, [
      { id: 101, name: "Test", conclusion: "success" },
      { id: 104, name: "Test", conclusion: null },
    ]);
    assertEquals(await planPreparation(repository, { ...push, runId: 10 }), {
      action: "export",
      runId: 10,
      version: undefined,
    });
  },
);

scenario(
  "The current first attempt and runs for other commits are not reused",
  async (boundary) => {
    boundary.runs([
      run(10),
      run(11, { head_sha: otherSha }),
      run(12, { head_branch: "feature" }),
    ], {
      manual: [
        run(13, {
          event: "workflow_dispatch",
        }),
      ],
    });
    boundary.jobs(13, [{
      id: 101,
      name: "Test",
      conclusion: "success",
      steps: [{ name: `Checkout source ${otherSha}` }],
    }]);
    assertEquals(await planPreparation(repository, { ...push, runId: 10 }), {
      action: "test",
      runId: 10,
    });
  },
);

scenario(
  "An invalid run list stops preparation before any build starts",
  async (boundary) => {
    boundary.runs([]);
    boundary.api(
      "actions/workflows/test.yml/runs?event=workflow_dispatch&per_page=100",
      [{}],
    );
    request(boundary);
    await assertRejects(runPreparation, Deno.errors.InvalidData);
    await assertRejects(outputs, Deno.errors.NotFound);
  },
);

scenario(
  "A newer failed test prevents publishing an older build of the same commit",
  async (boundary) => {
    request(boundary);
    const failed = run(20, { conclusion: "failure" });
    boundary.runs([run(10), failed]);
    boundary.jobs(10);
    boundary.artifacts(10);
    boundary.jobs(20, [{
      id: 201,
      name: "Test",
      conclusion: "failure",
      completed_at: "2026-01-01T01:00:00Z",
    }]);
    await assertRejects(
      () => planPreparation(repository, release),
      Error,
      "No successful test",
    );
    assertEquals(
      await planPreparation(repository, {
        ...push,
        runId: 30,
        trigger: "manual",
      }),
      { action: "test", runId: 30 },
    );
    boundary.runs([run(10), failed, run(30)]);
    boundary.jobs(30, [{
      id: 301,
      name: "Test",
      conclusion: "success",
      completed_at: "2026-01-01T02:00:00Z",
    }]);
    boundary.artifacts(30);
    assertEquals(await planPreparation(repository, release), {
      action: "reuse",
      runId: 30,
    });
    boundary.runs([
      run(10, { run_attempt: 2, conclusion: "failure" }),
      failed,
      run(30),
    ]);
    boundary.jobs(10, [
      {
        id: 101,
        name: "Test",
        conclusion: "success",
        completed_at: "2026-01-01T00:00:00Z",
      },
      {
        id: 250,
        name: "Test",
        conclusion: "failure",
        completed_at: "2026-01-01T03:00:00Z",
      },
    ]);
    await assertRejects(
      () => planPreparation(repository, release),
      Error,
      "No successful test",
    );
  },
);

scenario(
  "An interrupted test or a failed retest stops publication",
  async (boundary) => {
    request(boundary);
    for (const conclusion of ["timed_out", "cancelled", "failure"]) {
      boundary.runs([run(10, { conclusion, run_attempt: 2 })]);
      boundary.jobs(10, [
        { id: 1, name: "Test", conclusion: "success" },
        { id: 2, name: "Test", conclusion },
      ]);
      await assertRejects(
        () => planPreparation(repository, release),
        Error,
        "No successful test",
      );
    }
  },
);

scenario(
  "A partial upload recovers its version from the remaining archive",
  async (boundary) => {
    request(boundary);
    boundary.runs([run(10, { conclusion: "failure" })]);
    boundary.jobs(10, [
      { id: 1, name: "Test", conclusion: "success" },
      { id: 2, name: "Upload", conclusion: "failure" },
    ]);
    boundary.artifacts(10, releaseArtifacts().slice(0, 1));
    assertEquals(await planPreparation(repository, release), {
      action: "export",
      runId: 50,
      version: "1.5.4",
    });
  },
);

scenario(
  "A queued push reports a failed release test without repeating it",
  async (boundary) => {
    boundary.runs([], {
      releases: [run(30, {
        path: ".github/workflows/release.yml",
        head_branch: "release",
        conclusion: "failure",
      })],
    });
    boundary.jobs(30, [{
      id: 1,
      name: "Prepare / Test",
      conclusion: "failure",
    }]);
    await assertRejects(
      () => runPreparation(push),
      Error,
      "No successful test",
    );
    await runPreparation(push, 2);
    assertEquals(await outputs(), "action=test\nrun-id=20\n");
  },
);

function request(
  boundary: Boundary,
  options: { createdAt?: string; published?: boolean; tag?: string } = {},
) {
  boundary.api(
    "actions/runs/50",
    run(50, {
      head_branch: "release",
      path: ".github/workflows/release.yml",
      created_at: options.createdAt ?? new Date().toISOString(),
      status: "in_progress",
      conclusion: null,
    }),
  );
  boundary.api("releases?per_page=100", [
    options.published
      ? [{ tag_name: "v1.5.4", target_commitish: sourceSha, draft: false }]
      : [],
  ]);
  boundary.publishedTagCommit = options.tag ?? sourceSha;
}

async function runPreparation(
  request: typeof release | typeof push = release,
  attempt = 1,
) {
  const get = Deno.env.get.bind(Deno.env);
  const env: Record<string, string> = {
    RELEASE: String(request.trigger === "release"),
    SOURCE_COMMIT: sourceSha,
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ATTEMPT: String(attempt),
  };
  using _env = stubProperty(
    Deno.env,
    "get",
    (key: string) => env[key] ?? get(key),
  );
  await prepareWorkflow(repository, request.runId);
}
