import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gateExtension, type PlatformSupport } from "../platform.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

export { connectedServerCount, mcpStatusText } from "../mcp-status.ts";

export function registerMcp(pi: ExtensionAPI): void {
	pi.registerMcpServer("context7", { url: "https://mcp.context7.com/mcp", exposure: "direct" });
	pi.registerMcpServer("grep_app", { url: "https://mcp.grep.app", exposure: "direct" });
	// the connected count is rendered by the ui statusline (torus key);
	// polling on session_start + turn_start lives there too
}

export default function mcpExtension(pi: ExtensionAPI): void {
	if (!gateExtension("mcp", PLATFORM_SUPPORT)) return;
	registerMcp(pi);
}
