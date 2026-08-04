import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const disabledTools = new Set(["grep", "find"]);

export default function (pi: ExtensionAPI) {
  pi.on("session_start", () => {
    pi.setActiveTools(
      pi.getActiveTools().filter((name) => !disabledTools.has(name)),
    );
  });
}
