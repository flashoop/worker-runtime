import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");
export { FAKE_TOOLS } from "../src/testing/index";
export {
  PAI_COMMIT,
  PAI_MARKERS,
  PAI_USABLE,
  packSkillTree,
  skillTree,
} from "../src/testing/skillTree";
