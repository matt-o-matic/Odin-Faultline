import {
  redactCredentials,
  type RepositoryPolicy,
} from "@faultline/contracts";

const MAX_PROMPT_ARGUMENT_CHARACTERS = 20_000;

export function dependencyPreparationPrompt(
  policy: RepositoryPolicy,
): string {
  const fullSuite = policy.verification.fullSuite.length
    ? policy.verification.fullSuite
    : policy.testCommands;
  const prefixes = uniqueNpmRuntimePrefixes([
    ...policy.verification.focused.flatMap((mapping) => mapping.commands),
    ...fullSuite,
  ]);
  const base = "Prepare this isolated worktree's dependencies before testing. For an npm-based project, use npm ci when a package lock exists and npm install otherwise. If the root test delegates to independently locked npm packages, prepare every required package directory before running that test.";
  if (!prefixes.length) {
    return `${base} Use the repository's explicitly required npm-compatible runtime and install command.`;
  }
  const commands = prefixes
    .map((prefix) => safePromptCommand([...prefix, "ci"]))
    .join(", ");
  return `${base} Use the exact configured npm runtime for installation; the lockfile-based root install command${prefixes.length === 1 ? " is" : "s are"} ${commands}. Preserve the same executable prefix for installs in delegated package directories. Do not substitute a shell-default Node or npm runtime.`;
}

export function verificationPolicyPrompt(policy: RepositoryPolicy): string {
  const fullSuite = policy.verification.fullSuite.length
    ? policy.verification.fullSuite
    : policy.testCommands;
  const focused = policy.verification.focused.length
    ? policy.verification.focused.flatMap((mapping) => [
        `- Changed paths matching ${JSON.stringify(mapping.paths)}:`,
        ...mapping.commands.map((command) =>
          `  - ${safePromptCommand(command)}`),
      ]).join("\n")
    : "- No focused mappings are configured.";
  const fallback = fullSuite.length
    ? fullSuite.map((command) =>
        `- ${safePromptCommand(command)}`).join("\n")
    : "- No fallback commands are configured; follow repository guidance and report the tests you ran.";
  return [
    "Faultline acceptance policy:",
    "- If any changed path matches a focused mapping, Faultline runs all commands from every matching mapping.",
    "- If no focused mapping matches, Faultline runs the fallback commands.",
    "Focused mappings:",
    focused,
    "Fallback commands:",
    fallback,
  ].join("\n");
}

function uniqueNpmRuntimePrefixes(commands: string[][]): string[][] {
  const prefixes = new Map<string, string[]>();
  for (const command of commands) {
    const prefix = npmRuntimePrefix(command);
    if (prefix) prefixes.set(JSON.stringify(prefix), prefix);
  }
  return [...prefixes.values()];
}

function npmRuntimePrefix(command: string[]): string[] | undefined {
  const executable = command[0];
  if (!executable) return undefined;
  const executableName = commandBasename(executable).toLowerCase();
  if (["npm", "npm.cmd", "npm.exe"].includes(executableName)) {
    return [executable];
  }
  const npmCli = command[1];
  if (!npmCli || !["node", "node.exe"].includes(executableName)) {
    return undefined;
  }
  const npmCliName = commandBasename(npmCli).toLowerCase();
  return ["npm-cli.js", "npm-prefix.js"].includes(npmCliName)
    ? [executable, npmCli]
    : undefined;
}

function commandBasename(value: string): string {
  return value.split(/[\\/]/).at(-1) ?? value;
}

function safePromptCommand(command: string[]): string {
  return JSON.stringify(command.map((argument) =>
    redactCredentials(argument).slice(0, MAX_PROMPT_ARGUMENT_CHARACTERS)));
}
