import { registerAdminCommands } from "./admin";
import { registerAskCommands } from "./ask";
import { registerCrossModuleCommands } from "./crossModule";
import { registerFinanceCommands } from "./finance";

let registered = false;

export function ensureLaunchCommandsRegistered(): void {
  if (registered) return;
  registerFinanceCommands();
  registerAskCommands();
  registerAdminCommands();
  registerCrossModuleCommands();
  registered = true;
}

export * from "./finance";
export * from "./ask";
export * from "./admin";

