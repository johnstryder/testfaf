/**
 * A vitest reporter that prints nothing. It makes a file named on the command line match only
 * itself. vitest matches such arguments as substrings, ignoring case, and turns absolute paths
 * into relative ones first, so the shard given `a.test.ts` also runs `src/a.test.ts`. No version
 * (1 to 5) has an option for this. A reporter is the one thing a command line can add that sees
 * vitest's projects before it looks for test files.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

const matchExactly = (project) => {
  const glob = project.globTestFiles.bind(project);
  project.globTestFiles = async (filters = []) => {
    const found = await glob(filters);
    const named = new Set(filters.filter(isFile).map((f) => resolve(f)));
    if (named.size === 0) return found;
    // A folder or a part of a name, which a caller may pass in `files` mode, keeps vitest's rule.
    const others = filters.filter((f) => !named.has(resolve(f)));
    const loose = others.length > 0 ? await glob(others) : {};
    const keep = (files, alsoKeep = []) => files.filter((f) => named.has(resolve(f)) || alsoKeep.includes(f));
    if (Array.isArray(found)) return keep(found, others.length > 0 ? loose : []); // vitest 1
    return {
      testFiles: keep(found.testFiles, loose.testFiles),
      typecheckTestFiles: keep(found.typecheckTestFiles, loose.typecheckTestFiles),
    };
  };
};

export default class MatchFilesExactly {
  onInit(vitest) {
    for (const project of vitest.projects) matchExactly(project);
  }
}
