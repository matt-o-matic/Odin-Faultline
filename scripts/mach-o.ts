import { readFile } from "node:fs/promises";

export type MacosArchitecture = "x64" | "arm64";

const cpuTypeByArchitecture: Record<MacosArchitecture, number> = {
  x64: 0x01000007,
  arm64: 0x0100000c,
};

const machO32 = 0xfeedface;
const machO64 = 0xfeedfacf;
const fat32 = 0xcafebabe;
const fat64 = 0xcafebabf;

export async function assertMachOArchitecture(
  path: string,
  expected: MacosArchitecture,
): Promise<void> {
  const architectures = machOArchitectures(await readFile(path));
  if (architectures.length !== 1 || architectures[0] !== expected) {
    throw new Error(
      `macOS release input has ${architectures.join("+") || "an unsupported"} architecture; expected ${expected}.`,
    );
  }
}

export function machOArchitectures(content: Uint8Array): MacosArchitecture[] {
  if (content.byteLength < 8) return [];
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const bigMagic = view.getUint32(0, false);
  const littleMagic = view.getUint32(0, true);
  if ([machO32, machO64].includes(bigMagic)) {
    return architectureForCpu(view.getUint32(4, false));
  }
  if ([machO32, machO64].includes(littleMagic)) {
    return architectureForCpu(view.getUint32(4, true));
  }
  if ([fat32, fat64].includes(bigMagic)) {
    return fatArchitectures(view, false, bigMagic === fat64);
  }
  if ([fat32, fat64].includes(littleMagic)) {
    return fatArchitectures(view, true, littleMagic === fat64);
  }
  return [];
}

export function machOCpuType(architecture: MacosArchitecture): number {
  return cpuTypeByArchitecture[architecture];
}

function fatArchitectures(
  view: DataView,
  littleEndian: boolean,
  is64Bit: boolean,
): MacosArchitecture[] {
  const count = view.getUint32(4, littleEndian);
  const entrySize = is64Bit ? 32 : 20;
  if (count < 1 || count > 16 || 8 + count * entrySize > view.byteLength) {
    return [];
  }
  const architectures = new Set<MacosArchitecture>();
  for (let index = 0; index < count; index += 1) {
    for (const architecture of architectureForCpu(
      view.getUint32(8 + index * entrySize, littleEndian),
    )) {
      architectures.add(architecture);
    }
  }
  return [...architectures].sort();
}

function architectureForCpu(cpuType: number): MacosArchitecture[] {
  return (Object.entries(cpuTypeByArchitecture) as Array<
    [MacosArchitecture, number]
  >).filter(([, value]) => value === cpuType).map(([architecture]) => architecture);
}
