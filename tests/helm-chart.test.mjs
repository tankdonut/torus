import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

// Static drift guards (always on) plus helm-gated renders of the torus Helm
// chart. The renders need only the helm binary (no cluster): they assert the
// chart's wiring, not a live install.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chartDir = path.join(root, "deploy", "helm/torus");

const chart = parse(readFileSync(path.join(chartDir, "Chart.yaml"), "utf8"))[0];
const values = parse(readFileSync(path.join(chartDir, "values.yaml"), "utf8"))[0];
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

function parse(text) {
	return parseAllDocuments(text)
		.map((document) => document.toJS())
		.filter((document) => document !== null && document !== undefined);
}

test("helm chart: version and appVersion track package.json (release-please bumps both)", () => {
	const text = readFileSync(path.join(chartDir, "Chart.yaml"), "utf8");
	assert.equal(chart.appVersion, pkg.version);
	// The published chart is versioned by the torus release, so both lines
	// carry the marker: release-please bumps only the lines that do.
	assert.equal(chart.version, pkg.version);
	assert.match(text, /^appVersion:[^\n]*# x-release-please-version$/m);
	assert.match(text, /^version:[^\n]*# x-release-please-version$/m);
});

test("helm chart: release-please reaches Chart.yaml through the generic updater only", () => {
	// A bare path in extra-files ends in .yaml, so release-please runs its
	// YAML updater first: that sets the chart's own `version` to the release,
	// leaves `appVersion` alone, and dumps the file without comments, taking
	// the x-release-please-version marker with it. The object form runs the
	// line-oriented generic updater alone.
	const config = JSON.parse(readFileSync(path.join(root, "release-please-config.json"), "utf8"));
	const entry = (config.packages?.["."]?.["extra-files"] ?? []).find(
		(file) =>
			typeof file === "object" && file !== null && file.path === "deploy/helm/torus/Chart.yaml",
	);
	assert.ok(entry, "extra-files must list Chart.yaml as an object, not as a bare path");
	assert.equal(entry.type, "generic");
});

test("helm chart: kagent registration is opt-in and the serve deployment is the default", () => {
	assert.equal(values.kagent.enabled, false);
	assert.equal(values.serve.enabled, true);
	assert.equal(values.serve.bind, "0.0.0.0");
	assert.equal(values.permissionMode, "auto");
});

const helmOnPath = spawnSync("helm", ["version", "--short"], { encoding: "utf8", timeout: 30_000 });
const skipHelm = helmOnPath.status === 0 ? false : "helm is not on PATH";

function helm(args) {
	const result = spawnSync("helm", args, { encoding: "utf8", timeout: 120_000 });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function render(valuesFile) {
	const args = ["template", "torus", chartDir, "--namespace", "torus-system"];
	if (valuesFile) args.push("--values", valuesFile);
	return parse(helm(args));
}

function withValues(valuesObject, fn) {
	const dir = mkdtempSync(path.join(tmpdir(), "torus-helm-"));
	try {
		const file = path.join(dir, "values.yaml");
		writeFileSync(file, JSON.stringify(valuesObject));
		return fn(file);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function only(documents, kind) {
	const hits = documents.filter((document) => document.kind === kind);
	assert.equal(hits.length, 1, `expected exactly one ${kind}, got ${hits.length}`);
	return hits[0];
}

const container = (deployment) => deployment.spec.template.spec.containers[0];
const envValue = (containerSpec, name) =>
	containerSpec.env.find((entry) => entry.name === name)?.value;

test("helm chart: lint is clean under --strict", { skip: skipHelm }, () => {
	helm(["lint", "--strict", "--quiet", chartDir]);
});

test("helm chart: default values render the serve deployment and nothing else", {
	skip: skipHelm,
}, () => {
	const documents = render();
	assert.deepEqual(
		documents.map((document) => `${document.kind}/${document.metadata.name}`).sort(),
		[
			"ConfigMap/torus",
			"Deployment/torus",
			"PersistentVolumeClaim/torus-home",
			"Service/torus",
			"ServiceAccount/torus",
		],
	);

	const deployment = only(documents, "Deployment");
	assert.equal(deployment.spec.strategy.type, "Recreate", "RWO home volume needs Recreate");
	const torus = container(deployment);
	assert.equal(
		torus.image,
		`ghcr.io/tankdonut/torus:${chart.appVersion}`,
		"tag defaults to appVersion",
	);
	assert.deepEqual(torus.args, ["serve"]);
	assert.equal(torus.ports[0].containerPort, values.serve.port);
	assert.equal(envValue(torus, "TORUS_HOME"), "/var/lib/torus");
	assert.equal(envValue(torus, "TORUS_PERMISSION_MODE"), values.permissionMode);
	for (const probe of ["startupProbe", "livenessProbe", "readinessProbe"]) {
		assert.equal(
			torus[probe].httpGet.path,
			"/health",
			`${probe} must hit the unauthenticated route`,
		);
	}
	assert.equal(torus.securityContext.allowPrivilegeEscalation, false);
	assert.equal(deployment.spec.template.spec.securityContext.runAsNonRoot, true);

	const configMap = only(documents, "ConfigMap");
	const config = JSON.parse(configMap.data["config.json"]);
	assert.deepEqual(config.serve, { bind: "0.0.0.0", port: values.serve.port });

	const service = only(documents, "Service");
	assert.deepEqual(service.spec.selector, {
		"app.kubernetes.io/name": "torus",
		"app.kubernetes.io/instance": "torus",
	});
	assert.equal(service.spec.ports[0].targetPort, "serve");
});

test("helm chart: a pinned digest wins over the tag", { skip: skipHelm }, () => {
	withValues({ image: { digest: `sha256:${"a".repeat(64)}` } }, (file) => {
		const torus = container(only(render(file), "Deployment"));
		assert.equal(torus.image, `ghcr.io/tankdonut/torus@sha256:${"a".repeat(64)}`);
	});
});

test("helm chart: an unpinned digest is refused at render time", { skip: skipHelm }, () => {
	withValues({ image: { digest: "sha256:nope" } }, (file) => {
		const result = spawnSync("helm", ["template", "torus", chartDir, "--values", file], {
			encoding: "utf8",
			timeout: 120_000,
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /digest/);
	});
});

test("helm chart: persistence toggles follow the values", { skip: skipHelm }, () => {
	withValues(
		{ persistence: { home: { enabled: false }, workspace: { enabled: true } } },
		(file) => {
			const documents = render(file);
			assert.equal(
				documents.some((document) => document.metadata.name === "torus-home"),
				false,
			);
			assert.equal(only(documents, "PersistentVolumeClaim").metadata.name, "torus-workspace");
			const deployment = only(documents, "Deployment");
			const spec = deployment.spec.template.spec;
			assert.deepEqual(spec.volumes.find((volume) => volume.name === "home").emptyDir, {});
			assert.equal(deployment.spec.strategy, undefined, "no RWO volume, no Recreate");
			assert.deepEqual(
				container(deployment).volumeMounts.find((mount) => mount.name === "workspace"),
				{ name: "workspace", mountPath: "/workspace" },
			);
		},
	);
});

test("helm chart: config cannot shadow the serve section", { skip: skipHelm }, () => {
	withValues({ config: { serve: { port: 1 } } }, (file) => {
		const result = spawnSync("helm", ["template", "torus", chartDir, "--values", file], {
			encoding: "utf8",
			timeout: 120_000,
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /serve/);
	});
});

test("helm chart: an enabled NetworkPolicy with no rules denies all ingress", {
	skip: skipHelm,
}, () => {
	withValues({ networkPolicy: { enabled: true } }, (file) => {
		const policy = only(render(file), "NetworkPolicy");
		assert.deepEqual(policy.spec.policyTypes, ["Ingress"]);
		assert.deepEqual(policy.spec.ingress, []);
	});
});

const HARNESS_IMAGE = `ghcr.io/example/torus-harness@sha256:${"a".repeat(64)}`;

function kagentValues(overrides = {}) {
	return {
		serve: { enabled: false },
		kagent: {
			enabled: true,
			harness: { image: HARNESS_IMAGE, command: ["torus-harness"] },
			...overrides,
		},
	};
}

function renderWith(valuesObject) {
	return withValues(valuesObject, (file) => render(file));
}

function harnessAndAgent(documents) {
	const harness = only(documents, "Harness");
	const agent = only(documents, "Agent");
	const template = only(documents, "AgentTemplate");
	for (const document of [harness, agent, template]) {
		assert.equal(document.apiVersion, "api.kagent.dev/v1alpha3");
		assert.equal(document.metadata.namespace, "torus-system");
	}
	return { harness, agent, template };
}

function renderFails(valuesObject, pattern) {
	withValues(valuesObject, (file) => {
		const result = spawnSync("helm", ["template", "torus", chartDir, "--values", file], {
			encoding: "utf8",
			timeout: 120_000,
		});
		assert.notEqual(result.status, 0, "render must fail");
		assert.match(result.stderr, pattern);
	});
}

test("helm chart: kagent opt-in registers a BYO Harness and an Agent that selects it", {
	skip: skipHelm,
}, () => {
	const documents = renderWith(kagentValues());
	assert.deepEqual(
		documents.map((document) => document.kind).sort(),
		["Agent", "AgentTemplate", "Harness"],
		"no serve deployment, no pool, no policy",
	);
	const { harness, agent, template } = harnessAndAgent(documents);
	assert.equal(harness.metadata.name, "torus");
	assert.deepEqual(harness.spec.byo, {});
	assert.equal(harness.spec.workload.image, HARNESS_IMAGE);
	assert.deepEqual(harness.spec.workload.command, ["torus-harness"]);
	assert.equal(harness.spec.workload.args, undefined);
	assert.equal(
		harness.spec.substrate.workerPoolRef.name,
		"kagent-default",
		"shared pool by default",
	);
	assert.equal(harness.spec.substrate.snapshotPolicy.location, "s3://ate-snapshots/torus/");
	const env = Object.fromEntries(harness.spec.env.map((entry) => [entry.name, entry.value]));
	assert.deepEqual(env, {
		TORUS_HOME: "/data/torus",
		TORUS_PERMISSION_MODE: "auto",
		TORUS_TRUST_DIALOG_TIMEOUT_MS: "86400000",
	});
	assert.equal(env.KAGENT_TORUS_CONFIG_JSON, undefined, "no config, no merge patch");

	assert.equal(agent.spec.harnessRef.name, harness.metadata.name);
	assert.equal(agent.spec.template.inline, undefined, "the Agent references a named template");
	assert.equal(agent.spec.template.ref.name, template.metadata.name);
	assert.equal(template.spec.description, values.kagent.agent.description);
	assert.equal(template.spec.modelConfig, undefined, "ModelConfig is optional for BYO");
	assert.equal(agent.spec.egressPolicyRefs, undefined);
});

test("helm chart: harness env entries override the defaults by name", { skip: skipHelm }, () => {
	withValues(
		kagentValues({
			harness: {
				image: HARNESS_IMAGE,
				command: ["torus-harness"],
				env: [
					{ name: "ZAI_API_KEY", value: "kagent-credential-injected" },
					{ name: "TORUS_PERMISSION_MODE", value: "default" },
					{ name: "TORUS_TRUST_DIALOG_TIMEOUT_MS", value: "120000" },
				],
			},
		}),
		(file) => {
			const { harness } = harnessAndAgent(render(file));
			const env = Object.fromEntries(harness.spec.env.map((entry) => [entry.name, entry.value]));
			assert.deepEqual(env, {
				TORUS_HOME: "/data/torus",
				TORUS_PERMISSION_MODE: "default",
				TORUS_TRUST_DIALOG_TIMEOUT_MS: "120000",
				ZAI_API_KEY: "kagent-credential-injected",
			});
		},
	);
});

test("helm chart: config sections reach the sandbox as a merge patch without `serve`", {
	skip: skipHelm,
}, () => {
	const automode = { ask: ["touch *"] };
	withValues({ ...kagentValues(), config: { automode, serve: { port: 1 } } }, (file) => {
		const { harness } = harnessAndAgent(render(file));
		const patch = envValue(harness.spec, "KAGENT_TORUS_CONFIG_JSON");
		assert.deepEqual(JSON.parse(patch), { automode }, "serve stays out of the patch");
	});
});

test("helm chart: an empty config renders no merge patch env", { skip: skipHelm }, () => {
	for (const config of [{}, { serve: { port: 1 } }]) {
		withValues({ ...kagentValues(), config }, (file) => {
			const { harness } = harnessAndAgent(render(file));
			assert.equal(envValue(harness.spec, "KAGENT_TORUS_CONFIG_JSON"), undefined);
			assert.equal(envValue(harness.spec, "TORUS_TRUST_DIALOG_TIMEOUT_MS"), "86400000");
		});
	}
});

const GIT_IDENTITY = { name: "Torus Bot", email: "torus@example.com" };

const IDENTITY_ENTRY_NAMES = [
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
];

function assertIdentity(env, subject) {
	for (const [name, expected] of [
		["GIT_AUTHOR_NAME", GIT_IDENTITY.name],
		["GIT_AUTHOR_EMAIL", GIT_IDENTITY.email],
		["GIT_COMMITTER_NAME", GIT_IDENTITY.name],
		["GIT_COMMITTER_EMAIL", GIT_IDENTITY.email],
	]) {
		assert.equal(envValue(env, name), expected, `${subject} must carry ${name}`);
	}
}

test("helm chart: gitIdentity renders the four entries on the Harness and the serve Deployment", {
	skip: skipHelm,
}, () => {
	const documents = renderWith({
		...kagentValues(),
		serve: { enabled: true },
		gitIdentity: GIT_IDENTITY,
	});
	assertIdentity(only(documents, "Harness").spec, "the Harness");
	assertIdentity(container(only(documents, "Deployment")), "the serve Deployment");
});

test("helm chart: an unset gitIdentity renders no identity entries", { skip: skipHelm }, () => {
	const documents = renderWith({
		...kagentValues(),
		serve: { enabled: true },
	});
	for (const spec of [only(documents, "Harness").spec, container(only(documents, "Deployment"))]) {
		for (const name of IDENTITY_ENTRY_NAMES) {
			assert.equal(envValue(spec, name), undefined, `${name} must be absent`);
		}
	}
});

test("helm chart: a half-set gitIdentity fails at render naming the missing half", {
	skip: skipHelm,
}, () => {
	renderFails(
		{ ...kagentValues(), gitIdentity: { name: GIT_IDENTITY.name, email: "" } },
		/gitIdentity needs both name and email; email is missing/,
	);
	renderFails(
		{ ...kagentValues(), gitIdentity: { name: "", email: GIT_IDENTITY.email } },
		/gitIdentity needs both name and email; name is missing/,
	);
});

test("helm chart: the workspace bootstrap renders KAGENT_TORUS_WORKSPACE_JSON with only the set keys", {
	skip: skipHelm,
}, () => {
	const workspace = { url: "https://github.com/tankdonut/torus", ref: "main", install: "npm" };
	const { harness } = harnessAndAgent(
		renderWith(
			kagentValues({ harness: { image: HARNESS_IMAGE, command: ["torus-harness"], workspace } }),
		),
	);
	assert.deepEqual(JSON.parse(envValue(harness.spec, "KAGENT_TORUS_WORKSPACE_JSON")), workspace);

	const bare = harnessAndAgent(
		renderWith(
			kagentValues({
				harness: {
					image: HARNESS_IMAGE,
					command: ["torus-harness"],
					workspace: { url: workspace.url },
				},
			}),
		),
	).harness;
	assert.deepEqual(JSON.parse(envValue(bare.spec, "KAGENT_TORUS_WORKSPACE_JSON")), {
		url: workspace.url,
	});
});

test("helm chart: a malformed workspace bootstrap fails at render naming the key", {
	skip: skipHelm,
}, () => {
	const harness = (workspace) =>
		kagentValues({ harness: { image: HARNESS_IMAGE, command: ["torus-harness"], workspace } });
	renderFails(harness({ ref: "main" }), /kagent\.harness\.workspace\.ref requires url/);
	renderFails(harness({ install: "npm" }), /kagent\.harness\.workspace\.install requires url/);
	renderFails(
		harness({ url: "https://github.com/tankdonut/torus", install: "pip" }),
		/kagent\.harness\.workspace\.install must be npm, got pip/,
	);
});

test("helm chart: harness resources render per key or not at all", { skip: skipHelm }, () => {
	const resources = { cpu: "500m", memory: "1Gi" };
	const { harness } = harnessAndAgent(
		renderWith(
			kagentValues({ harness: { image: HARNESS_IMAGE, command: ["torus-harness"], resources } }),
		),
	);
	assert.deepEqual(harness.spec.resources, resources);

	const cpuOnly = harnessAndAgent(
		renderWith(
			kagentValues({
				harness: { image: HARNESS_IMAGE, command: ["torus-harness"], resources: { cpu: "500m" } },
			}),
		),
	).harness;
	assert.deepEqual(cpuOnly.spec.resources, { cpu: "500m" });

	const bare = harnessAndAgent(renderWith(kagentValues())).harness;
	assert.equal(bare.spec.resources, undefined, "no resources values, no resources block");
});

test("helm chart: a dedicated WorkerPool carries kagent's placement labels and the Harness follows it", {
	skip: skipHelm,
}, () => {
	withValues(
		kagentValues({
			workerPool: {
				create: true,
				workerImage: "ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0",
				labels: { "kagent.dev/worker-pool-namespace": "not-this-namespace" },
			},
		}),
		(file) => {
			const documents = render(file);
			const pool = only(documents, "WorkerPool");
			assert.equal(pool.apiVersion, "ate.dev/v1");
			assert.equal(pool.metadata.namespace, "torus-system");
			assert.equal(pool.spec.replicas, 1);
			assert.equal(pool.spec.workerImage, "ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0");
			assert.deepEqual(pool.spec.sandboxClasses, [
				{ name: "gvisor", configRef: { name: "gvisor-default" } },
			]);
			assert.equal(pool.spec.template.serviceAccountName, "torus-worker");
			assert.equal(
				pool.metadata.labels["kagent.dev/worker-pool-name"],
				pool.metadata.name,
				"placement label must name the pool",
			);
			assert.equal(
				pool.metadata.labels["kagent.dev/worker-pool-namespace"],
				"torus-system",
				"placement label must name the namespace, whatever the user set",
			);
			assert.equal(only(documents, "ServiceAccount").metadata.name, "torus-worker");
			assert.equal(
				harnessAndAgent(documents).harness.spec.substrate.workerPoolRef.name,
				pool.metadata.name,
			);
		},
	);
});

test("helm chart: the microvm class resolves the microvm SandboxConfig", { skip: skipHelm }, () => {
	withValues(
		kagentValues({
			workerPool: {
				create: true,
				workerImage: "ghcr.io/kagent-dev/substrate/ateworker-microvm:v1.0.0",
				sandboxClass: "microvm",
			},
		}),
		(file) => {
			assert.deepEqual(only(render(file), "WorkerPool").spec.sandboxClasses, [
				{ name: "microvm", configRef: { name: "microvm" } },
			]);
		},
	);
});

test("helm chart: egress destinations render an EgressPolicy the Agent selects", {
	skip: skipHelm,
}, () => {
	const destination = {
		origin: "https://litellm.litellm.svc:4000",
		authentication: {
			header: "Authorization",
			prefix: "Bearer ",
			secretKeyRef: { name: "keys", key: "token" },
		},
	};
	withValues(
		kagentValues({
			egress: { destinations: [destination] },
			agent: { egressPolicyRefs: ["other"] },
		}),
		(file) => {
			const { agent } = harnessAndAgent(render(file));
			const policy = only(render(file), "EgressPolicy");
			assert.equal(policy.metadata.namespace, "torus-system");
			assert.deepEqual(policy.spec.destinations, [destination]);
			assert.deepEqual(agent.spec.egressPolicyRefs, [
				{ name: "other" },
				{ name: policy.metadata.name },
			]);
		},
	);
});

test("helm chart: an Agent modelConfig and template overlay land in the referenced AgentTemplate", {
	skip: skipHelm,
}, () => {
	withValues(
		kagentValues({ agent: { modelConfig: "default", template: { systemPrompt: "Be terse." } } }),
		(file) => {
			const { agent, template } = harnessAndAgent(render(file));
			assert.deepEqual(template.spec.modelConfig, { name: "default" });
			assert.equal(template.spec.systemPrompt, "Be terse.");
			assert.equal(template.spec.description, values.kagent.agent.description);
			assert.equal(agent.spec.template.ref.name, template.metadata.name);
			assert.equal(agent.spec.template.inline, undefined);
			assert.ok(
				template.metadata.name.endsWith("-template"),
				"the template is a named object the UI lists instead of inline",
			);
		},
	);
});

test("helm chart: kagent without a harness image or command fails by name", {
	skip: skipHelm,
}, () => {
	renderFails(
		kagentValues({ harness: { command: ["torus-harness"] } }),
		/kagent\.harness\.image is required/,
	);
	renderFails(
		kagentValues({ harness: { image: HARNESS_IMAGE } }),
		/kagent\.harness\.command is required/,
	);
	renderFails(
		kagentValues({ harness: { image: "ghcr.io/example/torus-harness:latest", command: ["x"] } }),
		/image/,
	);
});

test("helm chart: a dedicated pool without a worker image fails by name", {
	skip: skipHelm,
}, () => {
	renderFails(
		kagentValues({ workerPool: { create: true } }),
		/kagent\.workerPool\.workerImage is required/,
	);
});

test("helm chart: env names kagent injects itself are refused", { skip: skipHelm }, () => {
	for (const name of ["KAGENT_BOOTSTRAP_JSON", "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO"]) {
		renderFails(
			kagentValues({
				harness: { image: HARNESS_IMAGE, command: ["x"], env: [{ name, value: "x" }] },
			}),
			new RegExp(`must not set ${name}`),
		);
	}
});

const TOKEN = { github: { token: { secretName: "github-token" } } };

const GITHUB_RULE_DESTINATIONS = [
	{
		origin: "https://api.github.com",
		rules: [
			{
				header: "Authorization",
				prefix: "token ",
				secretKeyRef: { name: "github-token", key: "token" },
			},
		],
	},
	{
		origin: "https://github.com",
		rules: [
			{
				header: "Authorization",
				prefix: "Basic ",
				secretKeyRef: { name: "github-token", key: "git" },
			},
		],
	},
];

const PRESET_ORIGINS = {
	github: ["https://github.com", "https://api.github.com"],
	npm: ["https://registry.npmjs.org"],
	golang: ["https://dl.google.com", "https://proxy.golang.org", "https://sum.golang.org"],
	toolchains: [
		"https://nodejs.org",
		"https://objects.githubusercontent.com",
		"https://get.helm.sh",
	],
};

test("helm chart: github.token renders the Harness placeholder and the serve Deployment's Secret reference", {
	skip: skipHelm,
}, () => {
	const documents = renderWith({ ...kagentValues(), serve: { enabled: true }, ...TOKEN });
	const { harness } = harnessAndAgent(documents);
	assert.equal(
		envValue(harness.spec, "GH_TOKEN"),
		"gateway",
		"the placeholder the gateway replaces",
	);
	const entry = container(only(documents, "Deployment")).env.find((env) => env.name === "GH_TOKEN");
	assert.deepEqual(entry, {
		name: "GH_TOKEN",
		valueFrom: { secretKeyRef: { name: "github-token", key: "token" } },
	});
});

test("helm chart: github.token renders both GitHub origins with their gateway rules", {
	skip: skipHelm,
}, () => {
	const policy = only(renderWith({ ...kagentValues(), ...TOKEN }), "EgressPolicy");
	assert.deepEqual(policy.spec.destinations, GITHUB_RULE_DESTINATIONS);
});

test("helm chart: the Agent selects the policy the token renders", { skip: skipHelm }, () => {
	const documents = renderWith({ ...kagentValues(), ...TOKEN });
	const { agent } = harnessAndAgent(documents);
	assert.deepEqual(agent.spec.egressPolicyRefs, [
		{ name: only(documents, "EgressPolicy").metadata.name },
	]);
});

test("helm chart: a literal GH_TOKEN beside github.token fails naming the entry", {
	skip: skipHelm,
}, () => {
	renderFails(
		{
			...kagentValues({
				harness: {
					image: HARNESS_IMAGE,
					command: ["torus-harness"],
					env: [{ name: "GH_TOKEN", value: "x" }],
				},
			}),
			...TOKEN,
		},
		/kagent\.harness\.env must not carry GH_TOKEN when github\.token is set/,
	);
});

test("helm chart: each preset renders its origins access-only and two presets render both sets", {
	skip: skipHelm,
}, () => {
	for (const [name, origins] of Object.entries(PRESET_ORIGINS)) {
		const policy = only(renderWith(kagentValues({ egress: { presets: [name] } })), "EgressPolicy");
		assert.deepEqual(
			policy.spec.destinations,
			origins.map((origin) => ({ origin })),
		);
	}
	const both = only(
		renderWith(kagentValues({ egress: { presets: ["npm", "golang"] } })),
		"EgressPolicy",
	);
	assert.deepEqual(
		both.spec.destinations,
		[...PRESET_ORIGINS.npm, ...PRESET_ORIGINS.golang].map((origin) => ({ origin })),
	);
});

test("helm chart: an unknown preset name fails at render naming the value", {
	skip: skipHelm,
}, () => {
	renderFails(kagentValues({ egress: { presets: ["pypi"] } }), /kagent\/egress\/presets/);
});

test("helm chart: a preset beside the token carries the rules on GitHub and nothing on the rest", {
	skip: skipHelm,
}, () => {
	const policy = only(
		renderWith({ ...kagentValues({ egress: { presets: ["github", "npm"] } }), ...TOKEN }),
		"EgressPolicy",
	);
	assert.deepEqual(policy.spec.destinations, [
		...GITHUB_RULE_DESTINATIONS,
		{ origin: "https://registry.npmjs.org" },
	]);
});

test("helm chart: a preset alone renders the policy and the Agent selects it", {
	skip: skipHelm,
}, () => {
	const documents = renderWith(kagentValues({ egress: { presets: ["toolchains"] } }));
	const { agent } = harnessAndAgent(documents);
	const policy = only(documents, "EgressPolicy");
	assert.deepEqual(
		policy.spec.destinations,
		PRESET_ORIGINS.toolchains.map((origin) => ({ origin })),
	);
	assert.deepEqual(agent.spec.egressPolicyRefs, [{ name: policy.metadata.name }]);
});

test("helm chart: a destination whose origin a preset also names fails naming the origin", {
	skip: skipHelm,
}, () => {
	renderFails(
		kagentValues({
			egress: { presets: ["npm"], destinations: [{ origin: "https://registry.npmjs.org" }] },
		}),
		/https:\/\/registry\.npmjs\.org/,
	);
});

test("helm chart: the token beside the github preset carries the rule destinations only", {
	skip: skipHelm,
}, () => {
	const policy = only(
		renderWith({ ...kagentValues(), egress: { presets: ["github"] }, ...TOKEN }),
		"EgressPolicy",
	);
	assert.deepEqual(
		policy.spec.destinations,
		GITHUB_RULE_DESTINATIONS,
		"no plain github-preset origins: the token's two rule destinations cover them",
	);
});
