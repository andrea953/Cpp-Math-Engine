import * as zod from "zod";

export * from "./generated/api";
export * from "./generated/types";

export const TransferScenariosBody = zod.object({
  scenarioIds: zod.array(zod.string().uuid()).min(1).max(200),
  targetAdvisorEmail: zod.string().trim().email(),
});
