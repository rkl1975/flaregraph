import type { CliStorage } from "../../scripts/migrate-from-orbstack";

export function createMemoryStorage(initialFiles: Record<string, string> = {}): {
  storage: CliStorage;
  files: Map<string, string>;
} {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const storage: CliStorage = {
    async exists(filePath: string): Promise<boolean> {
      return files.has(filePath);
    },
    async readText(filePath: string): Promise<string> {
      const val = files.get(filePath);
      if (val === undefined) {
        throw new Error(`ENOENT: ${filePath}`);
      }
      return val;
    },
    async writeText(filePath: string, content: string): Promise<void> {
      files.set(filePath, content);
    },
  };
  return { storage, files };
}
