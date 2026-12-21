import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TempWorkspace {
  readonly dir: string;
  readonly cleanup: () => void;
}

export const createTempWorkspace = (
  prefix = "pulsegram-test-"
): TempWorkspace => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
};
