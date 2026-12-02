import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const manifest = (await Bun.file(resolve(root, "package.json")).json()) as {
  dependencies: Record<string, string>;
};
const npm = (await Bun.file(resolve(root, "package-lock.json")).json()) as {
  packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
};
const bun = Bun.JSONC.parse(await Bun.file(resolve(root, "bun.lock")).text()) as {
  packages: Record<string, [string, ...unknown[]]>;
  workspaces: Record<string, { dependencies: Record<string, string> }>;
};

const mismatches: string[] = [];
for (const [name, declared] of Object.entries(manifest.dependencies)) {
  const npmVersion = npm.packages[`node_modules/${name}`]?.version;
  const bunPackage = bun.packages[name]?.[0];
  if (!npmVersion || bunPackage !== `${name}@${npmVersion}`) {
    mismatches.push(`${name}: Bun ${bunPackage ?? "missing"}, npm ${npmVersion ?? "missing"}`);
  }
  if (
    npm.packages[""]?.dependencies?.[name] !== declared ||
    bun.workspaces[""]?.dependencies[name] !== declared
  ) {
    mismatches.push(`${name}: locked manifest is out of sync with ${declared}`);
  }
}
if (mismatches.length) {
  console.error(`Direct runtime dependency drift:\n${mismatches.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(
    `Direct runtime locks agree for ${Object.keys(manifest.dependencies).length} dependencies.`,
  );
}
