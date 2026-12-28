import { readFile } from "node:fs/promises";

export type WindowsArchitecture = "x64" | "arm64";

const machineByArchitecture: Record<WindowsArchitecture, number> = {
  x64: 0x8664,
  arm64: 0xaa64,
};

export async function assertPortableExecutableArchitecture(
  path: string,
  expected: WindowsArchitecture,
): Promise<void> {
  const architecture = portableExecutableArchitecture(await readFile(path));
  if (architecture !== expected) {
    throw new Error(
      `Windows release input has ${architecture ?? "an unsupported"} architecture; expected ${expected}.`,
    );
  }
}

export function portableExecutableArchitecture(
  content: Uint8Array,
): WindowsArchitecture | undefined {
  if (content.byteLength < 64 || content[0] !== 0x4d || content[1] !== 0x5a) {
    return undefined;
  }
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const headerOffset = view.getUint32(0x3c, true);
  if (headerOffset > content.byteLength - 6
    || content[headerOffset] !== 0x50
    || content[headerOffset + 1] !== 0x45
    || content[headerOffset + 2] !== 0
    || content[headerOffset + 3] !== 0) {
    return undefined;
  }
  const machine = view.getUint16(headerOffset + 4, true);
  return (Object.entries(machineByArchitecture) as Array<[WindowsArchitecture, number]>)
    .find(([, value]) => value === machine)?.[0];
}

export function portableExecutableMachine(
  architecture: WindowsArchitecture,
): number {
  return machineByArchitecture[architecture];
}
