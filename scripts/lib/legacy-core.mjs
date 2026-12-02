import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** The dependencies a base commit locked, installed once per lockfile: old code does not run on the SDK this branch pins. */
function installedDependencies(repo, base) {
  const lock = git(repo, "show", `${base}:package-lock.json`),
    target = join(realpathSync(tmpdir()), `pi-projects-legacy-deps-${createHash("sha256").update(lock).digest("hex").slice(0, 12)}`);
  if (existsSync(join(target, "node_modules", ".package-lock.json"))) return join(target, "node_modules");
  const staging = join(realpathSync(tmpdir()), `pi-projects-legacy-deps-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(join(staging, "package.json"), git(repo, "show", `${base}:package.json`));
  writeFileSync(join(staging, "package-lock.json"), lock);
  const home = join(staging, ".install-home");
  mkdirSync(home);
  // Its own HOME and cache, and only PATH from the caller: no Pi variables, npm settings or registry tokens reach the install.
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], {
    cwd: staging,
    stdio: "ignore",
    env: { PATH: process.env.PATH, HOME: home, npm_config_cache: join(home, "cache"), npm_config_userconfig: join(home, ".npmrc") },
  });
  rmSync(home, { recursive: true, force: true });
  try {
    renameSync(staging, target);
  } catch {
    rmSync(staging, { recursive: true, force: true });
  }
  return join(target, "node_modules");
}

/** A checkout of an older commit's host (`core`) on its own dependencies; `upgrade` moves it to this repository's code and dependencies. */
export function legacyCore(repo, base, label) {
  const core = join(realpathSync(tmpdir()), `${label}-core-${randomUUID()}`);
  mkdirSync(core, { mode: 0o700 });
  execFileSync("/bin/sh", [
    "-c",
    `git -C "${repo}" archive ${base} src web web-ui2 relay package.json tsconfig.json | tar -x -C "${core}"`,
  ]);
  symlinkSync(installedDependencies(repo, base), join(core, "node_modules"));
  return {
    core,
    upgrade(dirs) {
      unlinkSync(join(core, "node_modules"));
      symlinkSync(join(repo, "node_modules"), join(core, "node_modules"));
      for (const dir of dirs) {
        rmSync(join(core, dir), { recursive: true, force: true });
        cpSync(join(repo, dir), join(core, dir), { recursive: true });
      }
    },
    remove: () => rmSync(core, { recursive: true, force: true }),
  };
}
