import { registerAdminCommands } from "./admin";
import { registerAskCommands } from "./ask";
import { registerFinanceCommands } from "./finance";

let registered = false;

export function ensureLaunchCommandsRegistered(): void {
  if (registered) return;
  registerFinanceCommands();
  registerAskCommands();
  registerAdminCommands();
  registered = true;
}

export * from "./finance";
export * from "./ask";
export * from "./admin";

