#!/usr/bin/env node
import { createProgram } from "./cli.js";

try {
  await createProgram().parseAsync();
} catch (error) {
  // SDK-ошибки с request/headers сюда не передаются.
  console.error(error instanceof Error ? error.message : "Неизвестная ошибка CLI.");
  process.exitCode = 1;
}
