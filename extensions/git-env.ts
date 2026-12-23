/**
 * Spawn env for git: ambient GIT_* variables must not leak into worktree
 * operations — e.g. GIT_INDEX_FILE is set when running under a git hook
 * (husky pre-commit) and would redirect index ops to the parent repo.
 */
export function gitEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_")) delete env[key];
	}
	return env;
}
