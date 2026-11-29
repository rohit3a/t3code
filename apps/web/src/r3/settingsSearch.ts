import { IS_R3_CODE } from "~/branding";

/** R3 never installs a `t3` command, so its About row never shows and search must not lead there. */
export const r3HidesSetting = (id: string) => IS_R3_CODE && id === "cli-command";
