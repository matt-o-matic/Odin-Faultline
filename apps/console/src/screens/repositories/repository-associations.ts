import type {
  MonitorSourceDefinition,
  RepositoryPolicy,
  RuntimeProcessBinding,
} from "@faultline/contracts";

export type RepositoryAssociationField =
  | "processes"
  | "logPaths"
  | "services";

export function associationOwner(
  policies: RepositoryPolicy[],
  field: RepositoryAssociationField,
  value: string,
  selectedSlug: string,
): string | undefined {
  return policies.find(
    (policy) =>
      policy.slug !== selectedSlug
      && policy.associations[field].includes(value),
  )?.slug;
}

export function processChoices(
  processes: RuntimeProcessBinding[],
  selected: string[],
): string[] {
  return unique([
    ...processes.map((process) => process.name),
    ...selected,
  ]);
}

export interface LogChoice {
  path: string;
  label: string;
  observed: boolean;
}

export function logChoices(
  processes: RuntimeProcessBinding[],
  selected: string[],
): LogChoice[] {
  const choices = new Map<string, LogChoice>();
  for (const process of processes) {
    for (const log of process.logs) {
      choices.set(log.path, {
        path: log.path,
        label: `${process.name} · ${log.kind}`,
        observed: true,
      });
    }
  }
  for (const path of selected) {
    if (!choices.has(path)) {
      choices.set(path, {
        path,
        label: "Configured log path",
        observed: false,
      });
    }
  }
  return [...choices.values()];
}

export function directSources(
  sources: MonitorSourceDefinition[],
  slug: string,
): MonitorSourceDefinition[] {
  return sources.filter((source) => source.repositorySlug === slug);
}

export function toggle(values: string[], value: string): string[] {
  return values.includes(value)
    ? values.filter((candidate) => candidate !== value)
    : [...values, value];
}

export function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export function splitLines(value: string): string[] {
  return unique(value.split(/\r?\n/));
}

export function formatCommands(commands: string[][]): string {
  return commands.map(formatCommand).join("\n");
}

export function parseCommandLines(value: string): string[][] {
  const lines = splitLines(value);
  if (lines.length > 50) {
    throw new Error("Verification configuration cannot contain more than 50 commands.");
  }
  return lines.map((line, index) => {
    if (line.startsWith("[")) return parseLegacyCommand(line, index);
    return parseCommand(line, index);
  });
}

export function commandValidationError(value: string): string | undefined {
  try {
    parseCommandLines(value);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid verification command.";
  }
}

export function appendCommand(value: string, command: string[]): string {
  const formatted = formatCommand(command);
  const lines = splitLines(value);
  return lines.includes(formatted) ? value : [...lines, formatted].join("\n");
}

function formatCommand(command: string[]): string {
  if (command.some((argument) => /[\r\n\0]/.test(argument))) {
    return JSON.stringify(command);
  }
  return command.map((argument) =>
    /^[A-Za-z0-9_./:@%+,=-]+$/.test(argument)
      ? argument
      : `"${argument.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`
  ).join(" ");
}

function parseLegacyCommand(line: string, index: number): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(
      `Verification command line ${index + 1} is not a valid command or JSON argument array.`,
    );
  }
  return validateCommand(parsed, index);
}

function parseCommand(line: string, index: number): string[] {
  const command: string[] = [];
  let argument = "";
  let quote: "'" | "\"" | undefined;
  let argumentStarted = false;
  for (let offset = 0; offset < line.length; offset += 1) {
    const character = line[offset]!;
    if (quote) {
      if (character === quote) {
        quote = undefined;
      } else if (character === "\\" && quote === "\"") {
        const escaped = line[offset + 1];
        if (!escaped) {
          throw new Error(`Verification command line ${index + 1} ends with an incomplete escape.`);
        }
        if (escaped === "\\" || escaped === "\"") {
          argument += escaped;
          offset += 1;
        } else {
          argument += character;
        }
      } else {
        argument += character;
      }
      argumentStarted = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (argumentStarted) {
        command.push(argument);
        argument = "";
        argumentStarted = false;
      }
      continue;
    }
    if (character === "'" || character === "\"") {
      quote = character;
      argumentStarted = true;
      continue;
    }
    if (character === "\\") {
      offset += 1;
      if (offset >= line.length) {
        throw new Error(`Verification command line ${index + 1} ends with an incomplete escape.`);
      }
      argument += line[offset];
      argumentStarted = true;
      continue;
    }
    if ("|&;<>`".includes(character)) {
      throw new Error(
        `Verification command line ${index + 1} contains shell syntax. Enter one executable and its arguments without pipes, redirects, or command chaining.`,
      );
    }
    argument += character;
    argumentStarted = true;
  }
  if (quote) {
    throw new Error(`Verification command line ${index + 1} has an unclosed quote.`);
  }
  if (argumentStarted) command.push(argument);
  return validateCommand(command, index);
}

function validateCommand(parsed: unknown, index: number): string[] {
  if (
    !Array.isArray(parsed)
    || parsed.length === 0
    || parsed.length > 50
    || parsed.some(
      (part) =>
        typeof part !== "string"
        || part.length > 4_096
        || part.includes("\0"),
    )
    || typeof parsed[0] !== "string"
    || !parsed[0].trim()
  ) {
    throw new Error(
      `Verification command line ${index + 1} must contain an executable and no more than 49 valid arguments.`,
    );
  }
  return parsed as string[];
}
