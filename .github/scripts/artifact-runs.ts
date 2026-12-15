import { readCommand } from "../../scripts/process.ts";

export interface ArtifactRun {
  id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  display_title: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  path: string;
  created_at: string;
  head_repository: { full_name: string } | null;
}

export interface ArtifactJob {
  id: number;
  name: string;
  conclusion: string | null;
  completed_at?: string | null;
  steps?: { name: string }[];
}

export interface ReleaseArtifact {
  id: number;
  name: string;
  expired: boolean;
}

interface ReleaseArtifacts {
  artifactIds: number[];
  skipDecompress: boolean;
}

export async function getRequest(repository: string, runId: number) {
  const run = await artifactApi(`repos/${repository}/actions/runs/${runId}`);
  if (!isRun(run)) throw new Error(`Invalid workflow run ${runId}.`);
  return run;
}

export async function getReleases(repository: string) {
  return await records(`repos/${repository}/releases?per_page=100`, {
    valid: isRelease,
  });
}

export async function* artifactHistory(
  repository: string,
  { commit, runId }: { commit: string; runId: number },
) {
  const workflows = `repos/${repository}/actions/workflows`;
  async function list(query: string) {
    const runs = await records(`${workflows}/${query}&per_page=100`, {
      key: "workflow_runs",
      valid: isRun,
    });
    return runs.filter((run) => run.head_repository?.full_name === repository);
  }
  const pushes = await list(`test.yml/runs?event=push&head_sha=${commit}`);
  const manual = await list("test.yml/runs?event=workflow_dispatch");
  const releases = await list(`release.yml/runs?head_sha=${commit}`);
  const runs = [...pushes, ...manual, ...releases];
  for (const run of runs) {
    if (run.id === runId && run.run_attempt === 1) continue;
    if (isReleaseRequest(run) && run.head_sha === commit) {
      yield { run, jobs: await getArtifactJobs(repository, run.id) };
      continue;
    }
    if (run.path.split("@")[0] !== ".github/workflows/test.yml") continue;
    if (
      run.event === "push" && ["main", "master"].includes(run.head_branch) &&
      run.head_sha === commit
    ) {
      yield { run, jobs: await getArtifactJobs(repository, run.id) };
    }
    if (run.event === "workflow_dispatch" && run.head_branch === "main") {
      const jobs = await getArtifactJobs(repository, run.id);
      if (dispatchedCommit(run, jobs) === commit) yield { run, jobs };
    }
  }
}

export function isReleaseRequest(run: ArtifactRun): boolean {
  return run.path.split("@")[0] === ".github/workflows/release.yml" &&
    run.head_branch === "release" &&
    ["push", "workflow_dispatch"].includes(run.event);
}

export async function getDownloads(
  repository: string,
  runId: number,
): Promise<ReleaseArtifact[]> {
  return await records(
    `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`,
    { key: "artifacts", valid: isArtifact },
  );
}

export function selectReleaseArtifacts(
  artifacts: ReleaseArtifact[],
): ReleaseArtifacts | undefined {
  const available = artifacts.filter((artifact) => !artifact.expired)
    .sort((a, b) => b.id - a.id);
  const split = selectSplitReleaseArtifacts(available);
  if (split) return split;
  const bundle = available.find((artifact) =>
    artifact.name === "release-artifacts"
  );
  return bundle && { artifactIds: [bundle.id], skipDecompress: false };
}

function selectSplitReleaseArtifacts(
  available: ReleaseArtifact[],
): ReleaseArtifacts | undefined {
  const metadata = available.find((artifact) =>
    artifact.name === "build-info.json"
  );
  const windows = available.find((artifact) =>
    /^Tempora-v.+-Windows\.zip$/.test(artifact.name)
  );
  if (metadata && windows) {
    const prefix = windows.name.slice(0, -"Windows.zip".length);
    const archives = ["Windows", "Linux", "macOS"].map((platform) =>
      available.find((artifact) => artifact.name === `${prefix}${platform}.zip`)
    );
    if (archives.every((artifact) => artifact !== undefined)) {
      return {
        artifactIds: [...archives, metadata].map((artifact) => artifact.id),
        skipDecompress: true,
      };
    }
  }
}

function dispatchedCommit(
  run: ArtifactRun,
  jobs: ArtifactJob[],
): string | undefined {
  const source = jobs.flatMap((job) => job.steps ?? [])
    .map((step) => step.name.match(/^Checkout source ([0-9a-f]{40})$/)?.[1])
    .find((commit) => commit !== undefined);
  if (source) return source;
  if (jobs.some((job) => job.name === "gdUnit4")) {
    return run.display_title.match(/^Test ([0-9a-f]{40})$/)?.[1];
  }
}

async function getArtifactJobs(repository: string, runId: number) {
  return await records(
    `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`,
    { key: "jobs", valid: isJob },
  );
}

async function records<T>(
  path: string,
  { key, valid }: { key?: string; valid: (value: unknown) => value is T },
) {
  const pages = await artifactApi(path, { paged: true });
  if (!Array.isArray(pages)) throw new Error(`Invalid response for ${path}.`);
  return pages.flatMap((page: unknown) => {
    const rows: unknown = key && isObject(page) ? page[key] : page;
    if (!Array.isArray(rows) || !rows.every(valid)) {
      throw new Deno.errors.InvalidData(
        `Invalid ${key ?? "releases"} in ${path}.`,
      );
    }
    return rows;
  });
}

async function artifactApi(
  path: string,
  options: { paged?: boolean } = {},
): Promise<unknown> {
  const args = [
    "api",
    path,
    "--method",
    "GET",
    "-H",
    "X-GitHub-Api-Version: 2026-03-10",
  ];
  if (options.paged) args.push("--paginate", "--slurp");
  return JSON.parse(await readCommand("gh", args));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRun(run: unknown): run is ArtifactRun {
  return isObject(run) && typeof run.id === "number" &&
    typeof run.run_attempt === "number" &&
    typeof run.head_sha === "string" && typeof run.head_branch === "string" &&
    typeof run.event === "string" && typeof run.path === "string" &&
    typeof run.display_title === "string" &&
    typeof run.status === "string" &&
    (run.conclusion === null || typeof run.conclusion === "string") &&
    typeof run.created_at === "string" &&
    Number.isFinite(Date.parse(run.created_at)) &&
    (run.head_repository === null ||
      isObject(run.head_repository) &&
        typeof run.head_repository.full_name === "string");
}

function isJob(job: unknown): job is ArtifactJob {
  return isObject(job) && typeof job.id === "number" &&
    typeof job.name === "string" &&
    (job.conclusion === null || typeof job.conclusion === "string") &&
    (job.completed_at == null ||
      typeof job.completed_at === "string" &&
        Number.isFinite(Date.parse(job.completed_at))) &&
    (job.steps === undefined ||
      Array.isArray(job.steps) &&
        job.steps.every((step) =>
          isObject(step) && typeof step.name === "string"
        ));
}

function isArtifact(file: unknown): file is ReleaseArtifact {
  return isObject(file) && typeof file.id === "number" &&
    typeof file.name === "string" && typeof file.expired === "boolean";
}

function isRelease(
  value: unknown,
): value is { tag_name: string; target_commitish: string; draft: boolean } {
  return isObject(value) && typeof value.tag_name === "string" &&
    typeof value.target_commitish === "string" &&
    typeof value.draft === "boolean";
}
