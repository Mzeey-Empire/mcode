import * as NodePath from "node:path";

/** Discover production sources using the server's inherited build configuration. */
export function discoverSources(ts, root) {
  const diagnostics = [];
  const configPath = NodePath.join(root, "apps/server/tsconfig.build.json");
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  diagnostics.push(...(config?.errors ?? []));
  const files = (config?.fileNames ?? [])
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
    .sort((left, right) => relativeFile(root, left).localeCompare(relativeFile(root, right), "en"));
  const messages = diagnostics.map((diagnostic) => ({
    category: "inspection",
    file: "apps/server/tsconfig.build.json",
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
  if (files.length === 0) messages.push({ category: "inspection", message: "Source discovery is empty" });
  return { files, options: config?.options ?? {}, diagnostics: messages };
}

/** Normalize source identities to repository-relative forward-slash paths. */
export function relativeFile(root, file) {
  return NodePath.relative(root, file).split(NodePath.sep).join("/");
}
