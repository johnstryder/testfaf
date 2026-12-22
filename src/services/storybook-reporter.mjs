/**
 * A vitest reporter that prints nothing. testfaf links a revision's `node_modules` to the uploaded
 * folder, and Vite's browser server refuses files outside the project. Modules it has seen imported
 * are exempt, but the Storybook addon's setup files are loaded first, so every story would fail.
 * This allows the `node_modules` those files come from.
 */
const allow = (server, project) => {
  const linked = project.config.setupFiles.map((f) => /^.*?\/node_modules(?=\/)/.exec(f)?.[0]).filter(Boolean);
  server?.config.server.fs.allow.push(...linked);
};

export default class AllowLinkedSetupFiles {
  onInit(vitest) {
    this.vitest = vitest;
  }
  /** vitest 5 serves the browser from the project's own server. */
  onTestRunStart() {
    for (const project of this.vitest.projects) allow(project.vite, project);
  }
  /** vitest 4 starts a second server for it, later. */
  onBrowserInit(project) {
    allow(project.browser?.vite, project);
  }
}
