/**
 * torus tracker — the one error type the tracker modules throw.
 *
 * Nothing under extensions/tracker/ exits the process or writes to the stdio
 * streams. A module that hits a problem throws TrackerError, and the CLI that
 * owns the process maps the fields onto its own sinks: `exitCode` becomes the
 * process exit status, `argv` names the command that failed, and `stderr` is
 * that command's captured output to replay.
 */

export class TrackerError extends Error {
	/**
	 * Process exit status: 1 for a command that failed (`argv` and `stderr`
	 * carry which), 2 for a setting torus refuses to guess at, 3 for a config
	 * that contradicts the repository.
	 */
	readonly exitCode: 1 | 2 | 3;
	/** Command that failed, when a spawned tracker command is the cause. */
	readonly argv?: string[];
	/** Captured stderr of that command, for the CLI to replay verbatim. */
	readonly stderr?: string;

	constructor(message: string, exitCode: 1 | 2 | 3, argv?: string[], stderr?: string) {
		super(message);
		this.name = "TrackerError";
		this.exitCode = exitCode;
		this.argv = argv;
		this.stderr = stderr;
	}
}
