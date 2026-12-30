import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import type { Machine } from "../../shared/contract.ts";
import { bytes, duration, fill, NO_MACHINES, percent, PRESSURE_TEXT } from "../../shared/format.ts";
import type { Sampler } from "./sampler.ts";

/** A machine that takes longer is shown with its last numbers and their age. */
const WAIT_MS = 6_000;
const TOP_ROWS = 5;

const table = (rows: readonly (readonly string[])[]): string[] => {
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join("  ")
      .trimEnd(),
  );
};

function stateOf(machine: Machine, now: number): string {
  if (!machine.online)
    return machine.seenAt ? `offline for ${duration(now - machine.seenAt)}` : "offline";
  if (machine.problem) return `couldn't read: ${machine.problem}`;
  if (!machine.reading) return "no answer yet";
  return machine.pressure ? PRESSURE_TEXT[machine.pressure] : "ok";
}

const cpuOf = (cpu: number, cores: number | null) =>
  cores === null ? percent(cpu) : `${percent(cpu)} of ${cores} cores`;

function row(machine: Machine, now: number): string[] {
  const { reading } = machine;
  const room = (amount: { used: number; total: number } | null | undefined) =>
    amount ? `${percent(fill(amount))}, ${bytes(amount.total - amount.used)} free` : "-";
  return [
    machine.name,
    reading && reading.cpu !== null ? cpuOf(reading.cpu, reading.cores) : "-",
    room(reading?.memory),
    room(reading?.disk),
    reading && reading.gpu !== null
      ? [percent(reading.gpu), reading.gpuNote].filter(Boolean).join(" ")
      : "-",
    reading ? `${duration(now - reading.at)} ago` : "-",
    stateOf(machine, now),
  ];
}

/** Threads go by id. A title is for the person's screen, and an agent has no use for it. */
function topRows(machine: Machine): string[] {
  const problem = machine.topProblem && `  couldn't read the processes: ${machine.topProblem}`;
  if (!machine.top) return problem ? ["", machine.name, problem] : [];
  const threads = machine.top.threads.slice(0, TOP_ROWS).map((load) => ({
    name: load.threads.map((thread) => thread.id).join(" + ") || `an agent in ${load.folder?.name}`,
    cpu: load.cpu,
    memory: load.memory,
    processes: load.processes,
  }));
  const rows = [...threads, ...machine.top.others.slice(0, TOP_ROWS)].map((load) => [
    `  ${load.name}`,
    percent(load.cpu),
    bytes(load.memory),
    load.processes === 1 ? "1 process" : `${load.processes} processes`,
  ]);
  if (rows.length === 0 && !problem) return [];
  return ["", machine.name, ...(problem ? [problem] : []), ...(rows.length > 0 ? table(rows) : [])];
}

/** The same without titles. */
const forJson = (machine: Machine) => ({
  id: machine.id,
  name: machine.name,
  system: machine.system,
  online: machine.online,
  seenAt: machine.seenAt,
  reading: machine.reading,
  problem: machine.problem,
  pressure: machine.pressure,
  top: machine.top && {
    at: machine.top.at,
    threads: machine.top.threads.map(({ threads, folder, ...load }) => ({
      threadIds: threads.map((thread) => thread.id),
      folder: folder && folder.name,
      ...load,
    })),
    others: machine.top.others,
  },
  topProblem: machine.topProblem,
});

export function machinesCli(sampler: Sampler) {
  return defineCli({
    name: "machines",
    summary: "How busy each machine is: CPU, memory, disk and GPU",
    description:
      "CPU is a share of the whole machine. Memory counts what programs cannot have, so caches are free. Disk is the volume with bb's data and checkouts.",
    commands: {},
    root: cliCommand({
      summary: "Show every machine's numbers now",
      options: {
        machine: { type: "string", description: "Only this machine, by name or ID" },
        top: { type: "boolean", description: "Add the threads and processes that use the most" },
        json: {
          type: "boolean",
          description: "Print JSON: bytes, shares from 0 to 1, times in ms",
        },
      },
      async run({ options }, context) {
        const { signal } = context;
        if (!(await sampler.whenKnown(WAIT_MS, signal)))
          throw new PluginCliError("bb has not listed its machines yet", {
            code: "not_ready",
            hint: "Run it again in a moment.",
          });
        const wanted = options.machine?.toLowerCase();
        const isWanted = ({ id, name }: Machine) =>
          wanted === undefined || id === options.machine || name.toLowerCase() === wanted;
        const { machines } = sampler.overview(false);
        const found = machines.filter(isWanted);
        if (wanted !== undefined && found.length === 0) {
          throw new PluginCliError(`no machine "${options.machine}"`, {
            code: "machine_not_found",
            hint: `Machines: ${machines.map((machine) => machine.name).join(", ") || "none"}`,
          });
        }
        // One machine is asked for alone, so another that sleeps does not hold it up.
        const machineId = wanted !== undefined && found.length === 1 ? found[0]!.id : undefined;
        await sampler.refresh(WAIT_MS, { signal, machineId });
        const { now, machines: read } = sampler.overview(true);
        const shown = read.filter(isWanted);
        if (options.json) {
          const body = { now, machines: shown.map(forJson) };
          return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n` };
        }
        if (shown.length === 0) return { exitCode: 0, stdout: `${NO_MACHINES}\n` };
        const header = ["MACHINE", "CPU", "MEMORY", "DISK", "GPU", "READ", "STATE"];
        const lines = table([header, ...shown.map((machine) => row(machine, now))]);
        if (options.top) lines.push(...shown.flatMap(topRows));
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      },
    }),
  });
}
