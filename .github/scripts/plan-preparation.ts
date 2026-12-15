import { readCommand, required } from "../../scripts/process.ts";
import { validateCommit, writeOutputs } from "./actions.ts";
import {
  artifactHistory,
  type ArtifactJob,
  type ArtifactRun,
  getDownloads,
  getReleases,
  getRequest,
  isReleaseRequest,
  type ReleaseArtifact,
  selectReleaseArtifacts,
} from "./artifact-runs.ts";

if (import.meta.main) {
  const repository = required(Deno.env.get("GITHUB_REPOSITORY"), "repository");
  const runId = Number(required(Deno.env.get("GITHUB_RUN_ID"), "run ID"));
  if (Deno.args[0] === "publish") {
    const sourceRunId = Number(required(Deno.args[1], "source run ID"));
    await writeOutputs(
      await publicationFiles(repository, { runId, sourceRunId }),
    );
  } else {
    await prepareWorkflow(repository, runId);
  }
}

type Trigger = "release" | "push" | "manual";

type Preparation =
  | { action: "skip" }
  | { action: "reuse" | "test"; runId: number }
  | { action: "export"; runId: number; version?: string };

export async function prepareWorkflow(repository: string, runId: number) {
  const plan = await planPreparation(repository, {
    commit: required(Deno.env.get("SOURCE_COMMIT"), "source commit"),
    runId,
    trigger: preparationTrigger(),
  });
  switch (plan.action) {
    case "skip":
      return writeOutputs({ action: plan.action });
    case "test":
    case "reuse":
      return writeOutputs({ action: plan.action, "run-id": plan.runId });
    case "export":
      return writeOutputs({
        action: plan.action,
        "run-id": plan.runId,
        version: plan.version ?? "",
      });
    default: {
      const _exhaustive: never = plan;
      return _exhaustive;
    }
  }
}

export async function planPreparation(
  repository: string,
  { commit, runId, trigger }: {
    commit: string;
    runId: number;
    trigger: Trigger;
  },
): Promise<Preparation> {
  validateCommit(commit);
  if (trigger === "release") {
    const request = await releaseRequest(repository, runId);
    if (await alreadyPublished(repository, commit)) return { action: "skip" };
    checkDeadline(request);
  }
  const history = await Array.fromAsync(
    artifactHistory(repository, { commit, runId }),
  );
  let rebuild: ReturnType<typeof planRebuild> | undefined;
  for (const { run, jobs, test } of latestTests(history)) {
    if (test.conclusion !== "success") {
      if (rebuild) return rebuild;
      if (
        trigger === "release" || trigger === "push" && isReleaseRequest(run)
      ) {
        throw new Error("No successful test result exists for this commit.");
      }
      return { action: "test", runId };
    }
    const downloads = await getDownloads(repository, run.id);
    if (uploadFinished(run, jobs) && selectReleaseArtifacts(downloads)) {
      return { action: "reuse", runId: run.id };
    }
    rebuild ??= planRebuild({ trigger, runId }, { run, jobs, downloads });
  }
  return rebuild ?? { action: "test", runId };
}

export async function publicationFiles(
  repository: string,
  { runId, sourceRunId }: { runId: number; sourceRunId: number },
) {
  checkDeadline(await releaseRequest(repository, runId));
  const files = selectReleaseArtifacts(
    await getDownloads(repository, sourceRunId),
  );
  if (!files) {
    throw new Error(`Missing release artifacts from run ${sourceRunId}.`);
  }
  return {
    "artifact-ids": files.artifactIds.join(","),
    "skip-decompress": String(files.skipDecompress),
  };
}

function preparationTrigger() {
  if (Deno.env.get("RELEASE") === "true") return "release";
  if (
    Deno.env.get("GITHUB_EVENT_NAME") === "push" &&
    Deno.env.get("GITHUB_RUN_ATTEMPT") === "1"
  ) return "push";
  return "manual";
}

function planRebuild(
  { trigger, runId }: { trigger: Trigger; runId: number },
  { run, jobs, downloads }: {
    run: ArtifactRun;
    jobs: ArtifactJob[];
    downloads: ReleaseArtifact[];
  },
): Extract<Preparation, { action: "export" }> {
  const retry = lastJob(jobs, ["Prepare / Retry upload"])?.conclusion;
  if (
    retry && (run.id === runId || trigger === "push" && retry !== "success")
  ) throw new Error("This release already retried artifact preparation.");
  return { action: "export", runId, version: preparedVersion(jobs, downloads) };
}

function latestTests(history: { run: ArtifactRun; jobs: ArtifactJob[] }[]) {
  return history.flatMap(({ run, jobs }) => {
    const test = lastJob(jobs, ["Test", "gdUnit4", "Prepare / Test"]);
    return test ? [{ run, jobs, test }] : [];
  }).sort((a, b) => lastCompletedFirst(a.test, b.test));
}

function uploadFinished(run: ArtifactRun, jobs: ArtifactJob[]) {
  if (!isReleaseRequest(run)) {
    return run.status === "completed" && run.conclusion === "success";
  }
  return lastJob(jobs, [
    "Prepare / Upload",
    "Prepare / Retry upload",
  ])?.conclusion === "success";
}

function lastJob(jobs: ArtifactJob[], names: string[]) {
  return jobs.toSorted(lastCompletedFirst).find((job) =>
    names.includes(job.name) && job.conclusion !== null &&
    job.conclusion !== "skipped"
  );
}

function lastCompletedFirst(a: ArtifactJob, b: ArtifactJob) {
  if (a.completed_at && b.completed_at) {
    return Date.parse(b.completed_at) - Date.parse(a.completed_at) ||
      b.id - a.id;
  }
  return b.id - a.id;
}

function preparedVersion(jobs: ArtifactJob[], downloads: ReleaseArtifact[]) {
  const applied = jobs.toSorted(lastCompletedFirst).flatMap((job) =>
    job.steps ?? []
  ).map((step) => step.name.match(/^Apply build version (\S+)$/)?.[1]).find(
    Boolean,
  );
  return applied ??
    downloads.toSorted((a, b) => b.id - a.id).map((file) =>
      file.name.match(/^Tempora-v(\S+)-(Windows|macOS|Linux)\.zip$/)?.[1]
    ).find(Boolean);
}

async function releaseRequest(repository: string, runId: number) {
  const request = await getRequest(repository, runId);
  if (
    request.head_repository?.full_name !== repository ||
    !isReleaseRequest(request)
  ) throw new Error("Invalid release request.");
  return request;
}

function checkDeadline(request: ArtifactRun) {
  if (Date.now() - Date.parse(request.created_at) >= 2 * 60 * 60 * 1000) {
    throw new Error("Timed out waiting for release artifacts.");
  }
}

async function alreadyPublished(
  repository: string,
  commit: string,
): Promise<boolean> {
  const releases = await getReleases(repository);
  for (
    const release of releases.filter((release) =>
      !release.draft && release.target_commitish === commit
    )
  ) {
    if (await tagCommit(release.tag_name) === commit) return true;
  }
  return false;
}

async function tagCommit(name: string): Promise<string | undefined> {
  const tag = `refs/tags/${name}`;
  const remote = await readCommand("git", [
    "ls-remote",
    "--tags",
    "origin",
    tag,
    `${tag}^{}`,
  ]);
  const refs = new Map(
    remote.split(/\r?\n/).map((line) => {
      const [sha, ref] = line.split(/\s+/);
      return [ref, sha];
    }),
  );
  return refs.get(`${tag}^{}`) ?? refs.get(tag);
}
