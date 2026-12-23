import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cloudFunds, parseAvailableRub } from "../src/ui/cloud-funds.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("compares whole kopecks, including the exact balance", async () => {
  const check = await cloudFunds("1 000,05 ₽");
  await expect(check(100005, 720)).resolves.toBeUndefined();
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  await check(100006, 720);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("не хватает 0,01"));
  for (const value of ["", "-10", "0.001", "1e5", "1 5", "100 на месяц"]) {
    expect(parseAvailableRub(value)).toBeUndefined();
  }
});

it("warns on missing funds and rechecks the project and snapshot before approval", async () => {
  vi.stubEnv("CLOUDRU_FUNDS_FILE", "");
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  const remind = await cloudFunds();
  await remind(500, 720);
  expect(output).toHaveBeenCalledWith(expect.stringContaining("30 дней"));
  const folder = await mkdtemp(path.join(tmpdir(), "funds-"));
  try {
    const file = path.join(folder, "funds.json");
    const projectId = crypto.randomUUID();
    vi.stubEnv("CLOUDRU_PROJECT_ID", projectId);
    vi.stubEnv("CLOUDRU_FUNDS_FILE", file);
    const save = (availableKopecks: number, age = 0) => writeFile(file,
      JSON.stringify({ projectId, availableKopecks, checkedAt: new Date(Date.now() - age).toISOString() }));
    await save(1000);
    const check = await cloudFunds();
    await save(0);
    await expect(check(101, 720)).rejects.toThrow("Пополните");
    await save(1000, 16 * 60000);
    await expect(check(101, 720)).rejects.toThrow("15 минут");
    await save(1000);
    vi.stubEnv("CLOUDRU_PROJECT_ID", crypto.randomUUID());
    await expect(check(101, 720)).rejects.toThrow("текущего проекта");
  } finally { await rm(folder, { recursive: true, force: true }); }
});
