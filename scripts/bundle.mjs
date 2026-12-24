#!/usr/bin/env node
// Builds out/, the package that gets published. out/bundle/ also runs without npm install.
// Either way it needs node and nvim.
// Adapted from pi's scripts/build-coding-agent-bundle.mjs (v1.11.0).

import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modulesDir = join(repoRoot, "node_modules");
const codingAgentDir = join(modulesDir, "@earendil-works", "pi-coding-agent");
const codingAgentDistDir = join(codingAgentDir, "dist");
const aiDistDir = join(modulesDir, "@earendil-works", "pi-ai", "dist");
const tuiDir = join(modulesDir, "@earendil-works", "pi-tui");
const packageDir = join(repoRoot, "out");
const bundleDir = join(packageDir, "bundle");
// All code goes in one directory: pi finds its workers and lazy modules next to the importing file.
const outDir = join(bundleDir, "dist");

// Packages that load their own files at runtime. They are copied into out/bundle/node_modules,
// and are the only dependencies of the published package.
const shippedPackages = ["@silvia-odwyer/photon-node", "jiti", "quickjs-wasi"];
const allowedExternalPackages = new Set([
	"@silvia-odwyer/photon-node",
	"jiti",
	// Optional native accelerators. Their callers fall back to JavaScript when absent.
	"bufferutil",
	"utf-8-validate",
	// Optional native proxy authentication. Its caller reports an install hint when absent.
	"kerberos",
	// Optional debug output coloring.
	"supports-color",
]);

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

const httpsProxyAgentNamedExportPlugin = {
	name: "https-proxy-agent-named-export",
	setup(build) {
		build.onResolve({ filter: /^https-proxy-agent$/ }, (args) => {
			if (args.kind !== "dynamic-import") return undefined;
			return { namespace: "https-proxy-agent-named-export", path: args.path };
		});
		build.onLoad(
			{ filter: /^https-proxy-agent$/, namespace: "https-proxy-agent-named-export" },
			() => ({
				contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
				loader: "js",
				resolveDir: repoRoot,
			}),
		);
	},
};

function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner: {
			js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
		},
		bundle: true,
		define: { PI_BUNDLED_NODE: "true" },
		external: ["@silvia-odwyer/photon-node"],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		plugins: [lazyJitiPlugin, httpsProxyAgentNamedExportPlugin],
		sourcemap: false,
		target: "node22.19",
		tsconfigRaw: { compilerOptions: {} },
	};
}

function validateExternalImports(metafiles) {
	const unexpected = new Set();
	for (const metafile of metafiles) {
		// Outputs, not inputs: with TypeScript sources, inputs also list elided type-only imports.
		for (const output of Object.values(metafile.outputs)) {
			for (const imported of output.imports) {
				if (
					!imported.external ||
					isBuiltin(imported.path) ||
					allowedExternalPackages.has(imported.path)
				) {
					continue;
				}
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(
			`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`,
		);
	}
}

rmSync(packageDir, { force: true, recursive: true });
mkdirSync(outDir, { recursive: true });

const mainResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: { "main-runtime": join(repoRoot, "src", "main.ts") },
	outdir: outDir,
	chunkNames: "[name]-[hash]",
	splitting: true,
});

// These implementations are reached through variable-specifier imports or a
// worker URL, so the main bundle cannot follow them. Emit one self-contained
// file per implementation beside the code that resolves it.
const oauthFlows = [
	"anthropic",
	"github-copilot",
	"google-ai-ultra",
	"kimi-coding",
	"meta",
	"openai-chatgpt",
	"openai-codex",
	"openrouter",
	"radius",
	"xai",
];

// Every OAuth flow loaded through importOAuthModule() must have a lazy entry,
// otherwise the flow fails at runtime with a missing module error.
const oauthLoadSource = readFileSync(join(aiDistDir, "auth", "oauth", "load.js"), "utf8");
for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
	if (!oauthFlows.includes(match[1])) {
		throw new Error(`OAuth flow "${match[1]}" is lazily imported but has no lazy bundle entry`);
	}
}

const lazyResult = await build({
	...commonBuildOptions(),
	entryNames: "[name]",
	entryPoints: {
		...Object.fromEntries(
			oauthFlows.map((name) => [name, join(aiDistDir, "auth", "oauth", `${name}.js`)]),
		),
		"bedrock-converse-stream": join(aiDistDir, "api", "bedrock-converse-stream.js"),
		"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	},
	outdir: outDir,
	splitting: false,
});

// pi spawns the codemode worker from an in-memory data: URL, so it must not use
// the createRequire(import.meta.url) banner, require(), or non-builtin imports.
const codemodeWorkerResult = await build({
	...commonBuildOptions(),
	banner: undefined,
	entryNames: "[name]",
	entryPoints: {
		"codemode-worker": join(codingAgentDistDir, "extensions", "codemode", "worker.js"),
	},
	outdir: outDir,
	splitting: false,
});
for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
	const invalid = output.imports.filter(
		(imported) => imported.kind !== "import-statement" || !isBuiltin(imported.path),
	);
	if (invalid.length > 0) {
		throw new Error(
			`Codemode worker must only import Node builtins: ${invalid.map((imported) => imported.path).join(", ")}`,
		);
	}
	if (readFileSync(resolve(repoRoot, outputPath), "utf8").includes("import.meta")) {
		throw new Error("Codemode worker must not use import.meta");
	}
}

const metafiles = [mainResult.metafile, lazyResult.metafile, codemodeWorkerResult.metafile];
validateExternalImports(metafiles);

// Pi takes its name, version and config directory from the nearest package.json.
const { name, version, piConfig, engines } = JSON.parse(
	readFileSync(join(codingAgentDir, "package.json"), "utf8"),
);
writeFileSync(
	join(bundleDir, "package.json"),
	`${JSON.stringify({ name, version, type: "module", piConfig, engines }, null, "\t")}\n`,
);

function copy(from, to, filter = () => true) {
	if (!existsSync(from)) throw new Error(`Bundle asset is missing: ${relative(repoRoot, from)}`);
	cpSync(from, join(bundleDir, to), { recursive: true, filter });
}
const only = (extension) => (path) => !basename(path).includes(".") || path.endsWith(extension);

copy(join(repoRoot, "src", "nvim", "nvim.lua"), "dist/nvim.lua");
copy(
	join(codingAgentDistDir, "modes", "interactive", "theme"),
	"dist/modes/interactive/theme",
	only(".json"),
);
copy(join(codingAgentDistDir, "modes", "interactive", "assets"), "dist/modes/interactive/assets");
copy(
	join(codingAgentDistDir, "core", "export-html"),
	"dist/core/export-html",
	(path) => !/\.(ts|map)$/.test(path) && !/(index|tool-renderer|ansi-to-html)\.js$/.test(path),
);
copy(join(tuiDir, "native"), "dist/native");
for (const asset of ["README.md", "CHANGELOG.md", "docs", "examples"])
	copy(join(codingAgentDir, asset), asset);
for (const pkg of shippedPackages) copy(join(modulesDir, pkg), join("node_modules", pkg));

// The licenses of bundled code require their text to be shipped with it.
function thirdPartyLicenses() {
	const dirs = new Set();
	for (const output of metafiles.flatMap((metafile) => Object.values(metafile.outputs))) {
		for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
			// The innermost package, for nested node_modules.
			const dir = input.match(/^(?:.*:)?(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
			if (dir && bytesInOutput > 0) dirs.add(dir);
		}
	}
	const read = (path) => readFileSync(resolve(repoRoot, path), "utf8").trim();
	// For packages that publish no license file: the standard text of the license they declare.
	const standardTexts = {
		// Ours, without the title and copyright line.
		MIT: () => read("LICENSE.md").replace(/^[\s\S]*?(?=Permission is hereby)/, ""),
		"Apache-2.0": () => read(join(modulesDir, "@aws-sdk", "client-bedrock-runtime", "LICENSE")),
	};
	const entries = new Map();
	for (const dir of dirs) {
		const { name, version, license, author, repository } = JSON.parse(
			read(join(dir, "package.json")),
		);
		const files = readdirSync(resolve(repoRoot, dir))
			.filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
			.sort();
		let text = files.map((file) => read(join(dir, file))).join("\n\n");
		// A NOTICE file alone is not the license.
		if (!files.some((file) => !/^notice/i.test(file))) {
			if (!standardTexts[license]) throw new Error(`No license text for ${name} (${license})`);
			const holder = author?.name ?? author ?? repository?.url ?? repository;
			text = [`Copyright (c) ${holder}`, standardTexts[license](), text]
				.filter(Boolean)
				.join("\n\n");
		}
		entries.set(`${name}@${version}`, `${name}@${version} (${license})\n\n${text}\n`);
	}
	const separator = `\n${"-".repeat(80)}\n\n`;
	return Array.from(entries.keys())
		.sort()
		.map((key) => entries.get(key))
		.join(separator);
}
writeFileSync(join(bundleDir, "THIRD_PARTY_LICENSES.txt"), thirdPartyLicenses());

// The published package.json. The root one also lists everything that is bundled.
const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const installedVersion = (pkg) => JSON.parse(readFileSync(join(modulesDir, pkg, "package.json"), "utf8")).version;
const manifest = {
	name: root.name,
	version: root.version,
	license: root.license,
	repository: root.repository,
	type: "module",
	bin: { "pi-nvim-transcript": "bundle/dist/main.js" },
	// npm installs the dependencies, so the copies in bundle/node_modules are left out.
	files: ["bundle", "!bundle/node_modules"],
	publishConfig: { access: "public" },
	engines: root.engines,
	dependencies: Object.fromEntries(shippedPackages.map((pkg) => [pkg, installedVersion(pkg)])),
};
writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
for (const file of ["README.md", "LICENSE.md"]) cpSync(join(repoRoot, file), join(packageDir, file));

const launcher = join(outDir, "main.js");
writeFileSync(
	launcher,
	`#!/usr/bin/env node
import { createRequire, enableCompileCache } from "node:module";

enableCompileCache();
createRequire(import.meta.url)("./main-runtime.js");
`,
);
chmodSync(launcher, 0o755);

const bytes = metafiles
	.flatMap((metafile) => Object.values(metafile.outputs))
	.reduce((total, output) => total + output.bytes, 0);
console.log(
	`Built ${relative(repoRoot, launcher)} (${(bytes / (1024 * 1024)).toFixed(1)} MiB of code)`,
);
