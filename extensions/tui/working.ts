import type { ExtensionUIContext, WorkingIndicatorOptions } from "@earendil-works/pi-coding-agent";
import { readConfig } from "../../lib/config.ts";

export interface WorkingConfig {
  /** Hide the spinner glyph during turns (row and message remain). */
  indicatorHidden?: boolean;
  /** Hide the entire working status row (spinner + message) during turns. */
  rowHidden?: boolean;
}

export function readWorkingConfig(path: string): WorkingConfig {
  const value = readConfig(path, {});
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object with working indicator settings.");
  }
  for (const [key, option] of Object.entries(value)) {
    if ((key !== "indicatorHidden" && key !== "rowHidden") || typeof option !== "boolean") {
      throw new Error(`Invalid working setting "${key}": expected a boolean for indicatorHidden or rowHidden.`);
    }
  }
  return value as WorkingConfig;
}

export function installWorking(ui: ExtensionUIContext, config: WorkingConfig | undefined) {
  if (config?.rowHidden) ui.setWorkingVisible(false);
  if (config?.indicatorHidden) {
    ui.setWorkingIndicator({ frames: [] } satisfies WorkingIndicatorOptions);
  }
}
