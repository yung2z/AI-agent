#!/usr/bin/env node
import { createProgram } from "./cli.js";

try {
  await createProgram().parseAsync();
} catch (error) {
  // SDK-ошибки с request/headers сюда не передаются.
  console.error(error instanceof Error ? error.message : "Неизвестная ошибка CLI.");
  process.exitCode = 1;
} finally {
  // Prompt libraries may leave a Windows TTY referenced after q/cancel.
  // Release input only after the command and all awaited cleanup have completed.
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}
