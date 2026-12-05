import { copyFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProtectedSecrets } from "./protected";
import { SecretRequests, validInjection } from "./requests";

it("recognizes a fully qualified drive folder even when the request owner runs elsewhere", () => {
  const input = {
    id: "check",
    reason: "Check a folder",
    env: { EXAMPLE: "example" },
    argv: ["node"],
  };
  for (const cwd of ["C:\\task folder", "d:/task folder", "/task folder"]) {
    expect(validInjection({ ...input, cwd })).toBe(true);
  }
  for (const cwd of ["C:task", "\\task", "\\\\server\\share", "C:\\bad\0folder"]) {
    expect(validInjection({ ...input, cwd })).toBe(false);
  }
});

it("checks the exact program from a native task folder and waits before use", async () => {
  const cwd = realpathSync(scratchDir("secret-task-"));
  // Recipient preparation hashes the executable on every check. The system shell
  // exercises native path resolution without repeatedly hashing the test runner.
  const windows = process.platform === "win32";
  // Its private name must resolve through the supplied PATH, never the host's PATH.
  const program = join(
    realpathSync(scratchDir("secret-bin-")),
    windows ? "task-shell.exe" : "task-shell",
  );
  copyFileSync(
    windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh",
    program,
  );
  const args = windows ? ["/c", "exit 0"] : ["-c", "exit 0"];
  const backend = await ProtectedSecrets.open({
    dir: scratchDir("secret-owner-"),
    custody: disposableCustody(),
    initialize: true,
    environment: () => ({ PATH: dirname(program) }),
    // A computer that can confirm the person, so an asked use waits for its card.
    authentication: { available: async () => true, confirm: async () => false },
  });
  await backend.putSecret("example", "Example", Buffer.from("invented"), { discoverable: true });
  const requests = new SecretRequests(backend);
  const input = { cwd, argv: [program, ...args], env: { EXAMPLE: "example" } };
  for (const executable of [basename(program), program]) {
    expect(await requests.check({ ...input, argv: [executable, ...args] })).toMatchObject({
      decision: "ask",
      folder: cwd,
      program,
    });
  }
  for (const folder of ["relative", "C:relative", "C:\\bad\0folder"]) {
    await expect(requests.check({ ...input, cwd: folder })).rejects.toThrow(
      "Invalid check request",
    );
  }
  expect(await requests.check({ ...input, cwd: join(cwd, "missing") })).toEqual({
    problem: "folder",
  });
  expect(await requests.check({ ...input, argv: [join(cwd, "missing")] })).toEqual({
    problem: "program",
  });
  expect(await requests.check({ ...input, env: { EXAMPLE: "absent" } })).toEqual({
    problem: "secret",
  });
  expect(await requests.check({ ...input, env: { LANG: "example" } })).toEqual({
    problem: "variable",
  });
  expect(requests.receipts()).toEqual([]);
  const receipt = await requests.inject({
    ...input,
    id: "example",
    reason: "Check the task folder",
  });
  expect(receipt.state).toBe("waiting");
  await requests.cancel(receipt.request);
});
