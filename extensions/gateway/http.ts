/**
 * The gateway's HTTP listener surface: one unauthenticated health route and
 * nothing else. `listenGateway` binds the server and resolves once it is
 * listening; the returned handle carries the bound port (which differs from
 * the requested one on an ephemeral bind) and closes the server. The route
 * mirrors serve's `/health`: GET or HEAD answers `{ok, version}` with the
 * payload's package version, another method on the route is a 405, and every
 * other path is a 404.
 */

import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Payload version reported by `/health`, read from the package manifest. */
const VERSION = (() => {
	try {
		const manifest = path.resolve(fileURLToPath(new URL("../../package.json", import.meta.url)));
		const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { version?: string };
		return parsed.version ?? "unknown";
	} catch {
		return "unknown";
	}
})();

export interface ListenGatewayOptions {
	/** Port to bind; 0 binds an ephemeral port. */
	port: number;
	/** Address to bind. */
	bind: string;
}

export interface GatewayHttpHandle {
	/** The bound port (differs from the requested one on an ephemeral bind). */
	port: number;
	/** The bound address. */
	bind: string;
	/** Stop listening; resolves once the server has closed. */
	close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload).toString(),
	});
	res.end(payload);
}

/**
 * Bind the gateway's HTTP surface: GET/HEAD `/health` answers
 * `{ok: true, version}`, everything else 404s (405 on `/health` with another
 * method). Resolves once the socket is listening; bind failures reject, with
 * an in-use port named rather than surfacing as a bare EADDRINUSE.
 */
export async function listenGateway(options: ListenGatewayOptions): Promise<GatewayHttpHandle> {
	const { port, bind } = options;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname === "/health") {
			if (req.method !== "GET" && req.method !== "HEAD") {
				sendJson(res, 405, { ok: false, error: "method not allowed" });
				return;
			}
			sendJson(res, 200, { ok: true, version: VERSION });
			return;
		}
		sendJson(res, 404, { ok: false, error: "not found" });
	});
	await new Promise<void>((resolve, reject) => {
		const fail = (err: NodeJS.ErrnoException): void => {
			reject(
				err.code === "EADDRINUSE"
					? new Error(`gateway bind failed: port ${port} is already in use (bind ${bind})`)
					: err,
			);
		};
		server.once("error", fail);
		server.listen(port, bind, () => {
			server.off("error", fail);
			resolve();
		});
	});
	const address = server.address();
	const boundPort = typeof address === "object" && address !== null ? address.port : port;
	return {
		port: boundPort,
		bind,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((err) => (err === undefined ? resolve() : reject(err)));
			}),
	};
}
