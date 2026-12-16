// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- spawns ct-meta's merge policy CLI and resolves its pinned root from the process environment.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const POLICY_RELATIVE_PATH = "tools/merge-precheck.mjs";
const POLICY_TIMEOUT_MS = 5_000;

export interface MergePolicyCheckInput {
  readonly fileSystem: FileSystem.FileSystem;
  readonly repo: string;
  readonly number: number;
  readonly head: string;
}

export type MergePolicyCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

interface SpawnResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
  readonly spawnError?: Error & { readonly code?: string };
}

const recordPath = () => {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const dataHome =
    xdgDataHome !== undefined && xdgDataHome.length > 0
      ? xdgDataHome
      : NodePath.join(NodeOS.homedir(), ".local", "share");
  return NodePath.join(dataHome, "calltelemetry", "ct-meta-root");
};

const spawnPolicy = (scriptPath: string, args: ReadonlyArray<string>): Effect.Effect<SpawnResult> =>
  Effect.callback<SpawnResult>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn("node", [scriptPath, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: POLICY_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    } catch (error) {
      resume(
        Effect.succeed({
          code: null,
          signal: null,
          output: "",
          spawnError: error instanceof Error ? error : new Error(String(error)),
        }),
      );
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result: SpawnResult) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(result));
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) =>
      finish({
        code: null,
        signal: null,
        output: `${stdout}${stderr}`,
        spawnError: error,
      }),
    );
    child.once("close", (code, signal) => finish({ code, signal, output: `${stdout}${stderr}` }));
    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    });
  });

const resolveRoot = Effect.fn("MergePolicy.resolveRoot")(function* (
  fs: FileSystem.FileSystem,
  input: {
    readonly repo: string;
    readonly number: number;
  },
) {
  const record = recordPath();
  const envRoot = process.env.CT_META_ROOT?.trim();
  if (envRoot !== undefined && envRoot.length > 0) {
    return {
      ok: true as const,
      root: envRoot,
      origin: "CT_META_ROOT" as const,
      envRoot,
      record,
    };
  }
  const contents = yield* fs.readFileString(record).pipe(Effect.orElseSucceed(() => ""));
  const root = contents.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (root.length === 0) {
    return {
      ok: false as const,
      detail: `[merge-policy-unavailable] Cannot check the merge policy for ${input.repo}#${input.number}: ${POLICY_RELATIVE_PATH} is not locatable. Checked CT_META_ROOT (unset) and ${record} (missing, unreadable, or empty). Merging unevaluated is not allowed.`,
      envRoot,
      record,
    };
  }
  return {
    ok: true as const,
    root,
    origin: "record" as const,
    envRoot,
    record,
  };
});

export const checkMergePolicy = Effect.fn("MergePolicy.check")(function* (
  input: MergePolicyCheckInput,
) {
  const fs = input.fileSystem;
  const resolved = yield* resolveRoot(fs, input);
  if (!resolved.ok) return resolved;
  const scriptPath = NodePath.join(resolved.root, POLICY_RELATIVE_PATH);
  const exists = yield* fs.exists(scriptPath).pipe(Effect.orElseSucceed(() => false));
  const readable = exists
    ? yield* fs.access(scriptPath, { readable: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
    : false;
  if (!exists || !readable) {
    const source = resolved.origin === "CT_META_ROOT" ? "CT_META_ROOT" : resolved.record;
    return {
      ok: false as const,
      detail: `[merge-policy-unavailable] Cannot check the merge policy for ${input.repo}#${input.number}: ${POLICY_RELATIVE_PATH} is ${exists ? "unreadable" : "missing"} at ${scriptPath} (root from ${source}). Checked CT_META_ROOT (${resolved.envRoot ?? "unset"}) and ${resolved.record}. Merging unevaluated is not allowed.`,
    };
  }
  const run = yield* spawnPolicy(scriptPath, [
    "--repo",
    input.repo,
    "--number",
    String(input.number),
    "--head",
    input.head,
  ]);
  if (run.spawnError !== undefined && run.spawnError.code !== "ETIMEDOUT") {
    return {
      ok: false as const,
      detail: `[merge-policy-unavailable] Cannot check the merge policy for ${input.repo}#${input.number}: could not start node for ${scriptPath}: ${run.spawnError.message}. Merging unevaluated is not allowed.`,
    };
  }
  if (run.code === 0) return { ok: true as const };
  if (run.spawnError?.code === "ETIMEDOUT" || run.signal !== null) {
    return {
      ok: false as const,
      detail: `Refusing merge [merge-policy] for ${input.repo}#${input.number} at head ${input.head}: the merge policy timed out after ${POLICY_TIMEOUT_MS}ms or was killed (${run.signal ?? run.spawnError?.code ?? "timeout"}). Merging unevaluated is not allowed.`,
    };
  }
  const output = run.output.trim();
  const status = `exit ${run.code ?? "unknown"}`;
  return {
    ok: false as const,
    detail: `Refusing merge [merge-policy] for ${input.repo}#${input.number} at head ${input.head} (${status}): ${output.length > 0 ? output : "the policy reported no message"}`,
  };
});
