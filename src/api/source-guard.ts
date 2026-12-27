/**
 * Which folders an API caller may name. `sourceDir` makes the server copy one of its own folders
 * into a workspace, where tests can read it. On this machine only, that is the caller's own
 * folder; a server other machines can reach copies nothing unless TESTFAF_SOURCE_ROOTS allows it.
 * A folder listed there is trusted as a whole, with whatever its links lead to.
 */
import * as Fs from "node:fs";
import * as Path from "node:path";
import * as Effect from "effect/Effect";
import { isLoopbackHost, type TestfafConfigData } from "../config.ts";
import { InvalidInputError } from "../errors.ts";

/** `https://…`, `ssh://…` or `git@host:path`; anything else git reads from this machine's disk. */
const isRemoteGitUrl = (url: string): boolean =>
  /^(https?|ssh|git):\/\//i.test(url) || /^(?!file:)[^/:-][^/:]*:(?!:|\/\/)/i.test(url);

const isInside = (dir: string, root: string): boolean => {
  const rel = Path.relative(root, dir);
  return rel !== ".." && !rel.startsWith(`..${Path.sep}`) && !Path.isAbsolute(rel);
};

const realpath = (path: string): string | null => {
  try {
    return Fs.realpathSync(path);
  } catch {
    return null;
  }
};

/** Whether callers may name any folder of this machine: only when they are on it. */
export const allowsAnyFolder = (cfg: Pick<TestfafConfigData, "host" | "sourceRoots">): boolean =>
  cfg.sourceRoots.length === 0 && isLoopbackHost(cfg.host);

export const checkSource = (
  cfg: Pick<TestfafConfigData, "host" | "sourceRoots">,
  source: { readonly sourceDir?: string | undefined; readonly gitUrl?: string | undefined },
): Effect.Effect<void, InvalidInputError> => {
  if (allowsAnyFolder(cfg)) return Effect.void;
  const refuse = (message: string) => Effect.fail(new InvalidInputError({ message }));
  if (source.gitUrl !== undefined && !isRemoteGitUrl(source.gitUrl)) {
    return refuse("gitUrl must be an https, http, ssh or git URL on this server");
  }
  if (source.sourceDir !== undefined) {
    const dir = realpath(source.sourceDir);
    const roots = cfg.sourceRoots.map(realpath);
    if (dir === null || !roots.some((root) => root !== null && isInside(dir, root))) {
      return refuse(
        "sourceDir is not allowed on this server: send `files` or `gitUrl`, or list its parent folder in TESTFAF_SOURCE_ROOTS",
      );
    }
  }
  return Effect.void;
};
