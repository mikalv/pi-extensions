import { describe, expect, test } from "bun:test";
import {
  parsePsOutput,
  isPiProcess,
  parseLsofCwdOutput,
  formatInstancesTable,
  listPiInstances,
} from "../src/inspect.ts";

describe("pi-instances", () => {
  test("parsePsOutput parses standard ps output lines correctly", () => {
    const raw = `
  PID TTY           TIME UCOMM            COMM ARGS
 6023 ttys005    5:12.34 node             pi   pi --mode json
 9149 ttys008    1:00.00 node             pi   pi
 1234 ttys001    0:01.00 grep             grep grep pi
`;
    const procs = parsePsOutput(raw);
    expect(procs).toHaveLength(3);

    expect(procs[0].pid).toBe(6023);
    expect(procs[0].tty).toBe("ttys005");
    expect(procs[0].ucomm).toBe("node");
    expect(procs[0].comm).toBe("pi");
    expect(procs[0].args).toBe("pi --mode json");

    expect(procs[1].pid).toBe(9149);
    expect(procs[1].args).toBe("pi");
  });

  test("isPiProcess correctly identifies Pi instances and excludes search/inspect tools", () => {
    expect(
      isPiProcess({
        pid: 1,
        tty: "ttys001",
        elapsed: "10:00",
        ucomm: "node",
        comm: "pi",
        args: "pi",
      }),
    ).toBe(true);

    expect(
      isPiProcess({
        pid: 2,
        tty: "ttys002",
        elapsed: "10:00",
        ucomm: "node",
        comm: "pi",
        args: "pi --mode json",
      }),
    ).toBe(true);

    expect(
      isPiProcess({
        pid: 3,
        tty: "ttys003",
        elapsed: "10:00",
        ucomm: "pi",
        comm: "node",
        args: "/opt/homebrew/bin/pi",
      }),
    ).toBe(true);

    // Should ignore grep/lsof inspection commands
    expect(
      isPiProcess({
        pid: 4,
        tty: "ttys004",
        elapsed: "00:01",
        ucomm: "grep",
        comm: "grep",
        args: "grep -E (pi)",
      }),
    ).toBe(false);

    expect(
      isPiProcess({
        pid: 5,
        tty: "ttys005",
        elapsed: "00:01",
        ucomm: "lsof",
        comm: "lsof",
        args: "lsof -a -c pi -d cwd",
      }),
    ).toBe(false);
  });

  test("parseLsofCwdOutput correctly maps PID to cwd directory", () => {
    const lsofOutput = `p6023
fcwd
n/Users/mikalv/Repos/eyr-phoenix
p91494
fcwd
n/Users/mikalv/Repos/MeehProjects/pi-extensions
`;
    const map = parseLsofCwdOutput(lsofOutput);
    expect(map.size).toBe(2);
    expect(map.get(6023)).toBe("/Users/mikalv/Repos/eyr-phoenix");
    expect(map.get(91494)).toBe("/Users/mikalv/Repos/MeehProjects/pi-extensions");
  });

  test("formatInstancesTable renders header, separator, and active instance mark", () => {
    const instances = [
      {
        pid: 6023,
        tty: "ttys005",
        elapsed: "01:23:45",
        cwd: "/Users/mikalv/Repos/eyr-phoenix",
        isCurrent: false,
        args: "pi",
      },
      {
        pid: 91494,
        tty: "ttys008",
        elapsed: "10:00:00",
        cwd: "/Users/mikalv/Repos/MeehProjects/pi-extensions",
        isCurrent: true,
        args: "pi",
      },
    ];

    const table = formatInstancesTable(instances);
    expect(table).toContain("PID     TTY       ELAPSED      CWD");
    expect(table).toContain("6023    ttys005   01:23:45     /Users/mikalv/Repos/eyr-phoenix");
    expect(table).toContain("91494   ttys008   10:00:00     /Users/mikalv/Repos/MeehProjects/pi-extensions * (denne)");
  });

  test("listPiInstances finds running instances on current machine", async () => {
    const list = await listPiInstances();
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThan(0);
    // Should find current session or at least valid records
    const valid = list.every((item) => item.pid > 0 && typeof item.cwd === "string");
    expect(valid).toBe(true);
  });
});
