/**
 * crew — background command jobs with a delegation guard.
 *
 * Four tools (spawn, status, result, cancel) plus /crew. The old tool_call
 * veto is now a before_tool hook: when the `crew` config names blocked tools,
 * direct calls to them are vetoed with a reason so they route through crew
 * instead. History is local JSON under <cwd>/.arness, never the session log.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ArnessHost } from "../../src/ext/types.ts";

interface Job {
  id: string;
  command: string;
  status: "running" | "done" | "failed" | "cancelled";
  exitCode: number | null;
  output: string;
  startedAt: number;
}

const MAX_OUTPUT = 200_000;

function jobsFile(cwd: string): string {
  return join(cwd, ".arness", "crew-jobs.json");
}

async function persist(cwd: string, jobs: Map<string, Job>): Promise<void> {
  try {
    await mkdir(join(cwd, ".arness"), { recursive: true });
    await writeFile(jobsFile(cwd), JSON.stringify([...jobs.values()], null, 2));
  } catch {
    // local history is best-effort; the tool result already carries the truth
  }
}

async function restore(cwd: string): Promise<Map<string, Job>> {
  const jobs = new Map<string, Job>();
  try {
    const raw: unknown = JSON.parse(await readFile(jobsFile(cwd), "utf8"));
    if (Array.isArray(raw)) {
      for (const j of raw) {
        const job = j as Job;
        if (typeof job.id === "string") {
          jobs.set(job.id, { ...job, status: "cancelled", exitCode: null });
        }
      }
    }
  } catch {
    // no history yet; start empty
  }
  return jobs;
}

let seq = 0;

export default async function setup(host: ArnessHost): Promise<void> {
  const cwd = host.cwd;
  const jobs = await restore(cwd);
  const procs = new Map<string, ChildProcess>();

  function blockList(): string[] {
    const cfg = host.config.get("crew");
    if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg))
      return [];
    const list = (cfg as Record<string, unknown>).blockTools;
    return Array.isArray(list)
      ? list.filter((t): t is string => typeof t === "string")
      : [];
  }

  host.on("before_tool", (p) => {
    const blocked = blockList();
    if (typeof p.name === "string" && blocked.includes(p.name)) {
      return {
        veto: true,
        reason: `crew guard: ${p.name} is delegated (use crew_spawn or /crew)`,
      };
    }
  });

  host.registerTool({
    name: "crew_spawn",
    description: "Run a shell command as a background job; returns the job id.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
    run: async (args) => {
      const command = String(args.command ?? "");
      const id = `job-${Date.now().toString(36)}-${(seq += 1)}`;
      const job: Job = {
        id,
        command,
        status: "running",
        exitCode: null,
        output: "",
        startedAt: Date.now(),
      };
      jobs.set(id, job);
      const child = spawn("sh", ["-c", command], { cwd });
      procs.set(id, child);
      child.stdout?.on("data", (c: unknown) => {
        job.output = `${job.output}${String(c)}`.slice(-MAX_OUTPUT);
      });
      child.stderr?.on("data", (c: unknown) => {
        job.output = `${job.output}${String(c)}`.slice(-MAX_OUTPUT);
      });
      child.on("close", (code: number | null) => {
        job.status = code === 0 ? "done" : "failed";
        job.exitCode = code;
        procs.delete(id);
        void persist(cwd, jobs);
      });
      child.on("error", (err: Error) => {
        job.status = "failed";
        job.output = `${job.output}\nspawn failed: ${err.message}`.slice(
          -MAX_OUTPUT,
        );
        procs.delete(id);
        void persist(cwd, jobs);
      });
      await persist(cwd, jobs);
      return { ok: true, output: id };
    },
  });

  host.registerTool({
    name: "crew_status",
    description: "Show one job's status line.",
    parameters: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
    run: async (args) => {
      const job = jobs.get(String(args.jobId ?? ""));
      if (!job)
        return {
          ok: false,
          output: `unknown job: ${String(args.jobId ?? "")}`,
        };
      return {
        ok: true,
        output: `${job.id} ${job.status} exit=${String(job.exitCode)} :: ${job.command}`,
      };
    },
  });

  host.registerTool({
    name: "crew_result",
    description: "Show one job's captured output.",
    parameters: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
    run: async (args) => {
      const job = jobs.get(String(args.jobId ?? ""));
      if (!job)
        return {
          ok: false,
          output: `unknown job: ${String(args.jobId ?? "")}`,
        };
      return {
        ok: job.status === "done",
        output: job.output === "" ? "(no output yet)" : job.output,
      };
    },
  });

  host.registerTool({
    name: "crew_cancel",
    description: "Stop a running job.",
    parameters: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
    run: async (args) => {
      const id = String(args.jobId ?? "");
      const job = jobs.get(id);
      if (!job) return { ok: false, output: `unknown job: ${id}` };
      procs.get(id)?.kill("SIGTERM");
      procs.delete(id);
      job.status = "cancelled";
      await persist(cwd, jobs);
      return { ok: true, output: `${id} cancelled` };
    },
  });

  host.registerCommand({
    name: "crew",
    description:
      "list jobs, show or cancel one: /crew [list|show ID|cancel ID]",
    handler: async (argv) => {
      const [verb = "list", id = ""] = argv;
      if (verb === "list") {
        const lines = [...jobs.values()].map(
          (j) => `${j.id} ${j.status} :: ${j.command}`,
        );
        return {
          ok: true,
          text: lines.length === 0 ? "no jobs" : lines.join("\n"),
        };
      }
      const job = jobs.get(id);
      if (!job) return { ok: false, text: `unknown job: ${id}` };
      if (verb === "show") {
        return {
          ok: true,
          text: `${job.id} ${job.status}\n${job.output === "" ? "(no output yet)" : job.output}`,
        };
      }
      if (verb === "cancel") {
        procs.get(id)?.kill("SIGTERM");
        procs.delete(id);
        job.status = "cancelled";
        await persist(cwd, jobs);
        return { ok: true, text: `${id} cancelled` };
      }
      return { ok: false, text: "usage: /crew [list|show ID|cancel ID]" };
    },
  });
}
